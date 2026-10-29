import { prisma } from "@/lib/db";
import {
  WestoreAccountError,
  readWestoreAccount,
  withWestoreSession,
} from "@/lib/westore/account";
import {
  WestoreError,
  fetchCities,
  fetchProducts,
  fetchQuantities,
  fetchShippingTypes,
  type WestoreShippingType,
} from "@/lib/westore/client";

/**
 * Which Westore product number each TNLU item ships as — a Westore order names its goods by
 * those numbers, not by our SKUs. Kept in app_setting rather than as a Product column: the
 * schema keeps workstream-specific data off the shared Product model.
 *
 * Only items are linked. An offer (bundle) is never a Westore product; when orders start being
 * sent it will be sent as its components.
 *
 * `weightKg` is per unit, for the order's required `weight` field; nothing else records it.
 */
export const WESTORE_PRODUCT_LINKS_KEY = "westore_product_links";

export type WestoreProductLink = { number: string; weightKg: number | null };
/** productId -> link */
export type WestoreProductLinks = Record<string, WestoreProductLink>;

export async function readProductLinks(): Promise<WestoreProductLinks> {
  const row = await prisma.appSetting.findUnique({ where: { key: WESTORE_PRODUCT_LINKS_KEY } });
  return (row?.value as WestoreProductLinks | undefined) ?? {};
}

export type LinkInput = { productId: string; number: string | null; weightKg: number | null };

/**
 * Replaces the whole link map. Every number is checked against Westore's live product list, and
 * one Westore product may back only one TNLU item — two items on one number would make both
 * read the same Westore stock.
 */
export async function saveProductLinks(input: LinkInput[]): Promise<WestoreProductLinks> {
  const items = await prisma.product.findMany({
    where: { id: { in: input.map((l) => l.productId) }, kind: "item", archivedAt: null },
    select: { id: true, name: true },
  });
  const itemNames = new Map(items.map((p) => [p.id, p.name]));
  const westoreNumbers = new Set((await withWestoreSession(fetchProducts)).map((p) => p.number));

  const links: WestoreProductLinks = {};
  const usedBy = new Map<string, string>();
  for (const { productId, number, weightKg } of input) {
    const name = itemNames.get(productId);
    if (!name) throw new WestoreAccountError("One of the products is no longer a sellable item — reload the page.");
    const trimmed = number?.trim() ?? "";
    if (!trimmed) continue;
    if (!westoreNumbers.has(trimmed)) {
      throw new WestoreAccountError(`Westore has no product number ${trimmed} (linked to ${name}).`);
    }
    const other = usedBy.get(trimmed);
    if (other) throw new WestoreAccountError(`${name} and ${other} can't both be Westore product ${trimmed}.`);
    usedBy.set(trimmed, name);
    if (weightKg != null && !(Number.isFinite(weightKg) && weightKg > 0 && weightKg <= 100)) {
      throw new WestoreAccountError(`The weight for ${name} must be between 0 and 100 kg.`);
    }
    links[productId] = { number: trimmed, weightKg: weightKg ?? null };
  }

  await prisma.appSetting.upsert({
    where: { key: WESTORE_PRODUCT_LINKS_KEY },
    create: { key: WESTORE_PRODUCT_LINKS_KEY, value: links },
    update: { value: links },
  });
  return links;
}

export type WestoreOverview = {
  /** The public reference endpoints, which work before any login. */
  reference:
    | { reachable: true; cityCount: number; shippingTypes: WestoreShippingType[] }
    | { reachable: false; problem: string };
  account:
    | { connected: false }
    | {
        connected: true;
        idnumber: string;
        westoreId: string;
        connectedAt: string;
        /** false when Westore refused the stored login or couldn't be read just now. */
        valid: boolean;
        problem: string | null;
      };
  /** TNLU items with their link and Westore's count; empty until connected. */
  items: {
    productId: string;
    sku: string;
    name: string;
    isActive: boolean;
    stockQty: number;
    link: WestoreProductLink | null;
    /** null when unlinked, or linked to a number Westore no longer lists. */
    westore: { name: string; qty: number | null } | null;
  }[];
  westoreProducts: { number: string; name: string; qty: number | null; linkedProductId: string | null }[];
};

function describe(err: unknown): string {
  if (err instanceof WestoreError || err instanceof WestoreAccountError) return err.message;
  console.error("[westore] unexpected error:", err instanceof Error ? err.message : err);
  return "Unexpected error reading Westore — see the server log.";
}

/** Everything the Settings card shows, read live from Westore. Never throws for Westore problems. */
export async function getWestoreOverview(): Promise<WestoreOverview> {
  const [reference, stored, links] = await Promise.all([
    Promise.all([fetchCities(), fetchShippingTypes()]).then(
      ([cities, shippingTypes]) => ({ reachable: true as const, cityCount: cities.length, shippingTypes }),
      (err: unknown) => ({ reachable: false as const, problem: describe(err) }),
    ),
    readWestoreAccount(),
    readProductLinks(),
  ]);

  if (!stored) return { reference, account: { connected: false }, items: [], westoreProducts: [] };

  let problem: string | null = null;
  let remote: { products: { number: string; name: string }[]; qty: Map<string, number> } | null = null;
  try {
    remote = await withWestoreSession(async (session) => {
      const [products, quantities] = await Promise.all([fetchProducts(session), fetchQuantities(session)]);
      return { products, qty: new Map(quantities.map((q) => [q.number, q.qty])) };
    });
  } catch (err) {
    problem = describe(err);
  }

  const items = await prisma.product.findMany({
    where: { kind: "item", archivedAt: null },
    orderBy: [{ isActive: "desc" }, { name: "asc" }],
    select: { id: true, sku: true, name: true, isActive: true, stockQty: true },
  });
  const linkedBy = new Map(Object.entries(links).map(([productId, link]) => [link.number, productId]));
  const remoteByNumber = new Map(remote?.products.map((p) => [p.number, p]) ?? []);

  return {
    reference,
    account: {
      connected: true,
      idnumber: stored.idnumber,
      westoreId: stored.westoreId,
      connectedAt: stored.connectedAt,
      valid: problem === null,
      problem,
    },
    items: items.map((p) => {
      const link = links[p.id] ?? null;
      const product = link ? remoteByNumber.get(link.number) : undefined;
      return {
        productId: p.id,
        sku: p.sku,
        name: p.name,
        isActive: p.isActive,
        stockQty: p.stockQty,
        link,
        westore: product ? { name: product.name, qty: remote?.qty.get(product.number) ?? null } : null,
      };
    }),
    westoreProducts: (remote?.products ?? []).map((p) => ({
      number: p.number,
      name: p.name,
      qty: remote?.qty.get(p.number) ?? null,
      linkedProductId: linkedBy.get(p.number) ?? null,
    })),
  };
}
