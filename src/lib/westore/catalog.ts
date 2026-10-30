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
import { readProductLink, type ProductLink } from "@/lib/westore/core/payload";

/**
 * How each TNLU item reaches the courier. Either it "ships as" a Westore product number — a
 * Westore order names its goods by those numbers, not by our SKUs — or it ships INSIDE another
 * item's box (the 64 GB card travels in the solar camera's box), so it is never a cart line of
 * its own. Kept in app_setting rather than as a Product column: the schema keeps
 * workstream-specific data off the shared Product model.
 *
 * Only items are linked. An offer (bundle) is never a Westore product; it is sent as its
 * contents (core/payload.ts).
 *
 * `weightKg` is optional and informational: the cabinet's order form has no weight field.
 */
export const WESTORE_PRODUCT_LINKS_KEY = "westore_product_links";

export type { ProductLink };
/** A product-mode link as the Settings card reads it: the Westore number and per-unit weight. */
export type WestoreProductLink = { number: string; weightKg: number | null };
/** productId -> link */
export type WestoreProductLinks = Record<string, ProductLink>;

/** Every stored link, read leniently: links saved before modes existed ({number, weightKg}) are product links. */
export async function readProductLinks(): Promise<WestoreProductLinks> {
  const row = await prisma.appSetting.findUnique({ where: { key: WESTORE_PRODUCT_LINKS_KEY } });
  const raw = row?.value;
  const links: WestoreProductLinks = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return links;
  for (const [productId, value] of Object.entries(raw as Record<string, unknown>)) {
    const link = readProductLink(value);
    if (link) links[productId] = link;
  }
  return links;
}

/**
 * One item's link as a client sends it. `mode` left out is the shape the Settings card sent
 * before inside-links existed ({productId, number, weightKg}) and still means "ships as `number`".
 */
export type LinkInput = {
  productId: string;
  mode?: "product" | "inside" | null;
  number?: string | null;
  weightKg?: number | null;
  /** For mode "inside": the item whose box this one travels in. */
  hostProductId?: string | null;
};

/**
 * Replaces the whole link map. Every number is checked against Westore's live product list, and
 * one Westore product may back only one TNLU item — two items on one number would make both
 * read the same Westore stock. An inside link's host must be a sellable item that doesn't itself
 * ride inside another box (sending blocks an order whose host isn't linked, core/payload.ts).
 */
export async function saveProductLinks(input: LinkInput[]): Promise<WestoreProductLinks> {
  const existing = await readProductLinks();
  const keptHost = (productId: string) => {
    const link = existing[productId];
    return link?.mode === "inside" ? link.hostProductId : "";
  };
  const ids = [...new Set(input.flatMap((l) => [l.productId, l.hostProductId ?? "", keptHost(l.productId)]).filter(Boolean))];
  const items = await prisma.product.findMany({
    where: { id: { in: ids }, kind: "item", archivedAt: null },
    select: { id: true, name: true },
  });
  const itemNames = new Map(items.map((p) => [p.id, p.name]));
  const needsNumbers = input.some((l) => l.mode !== "inside" && (l.number?.trim() ?? "") !== "");
  const westoreNumbers = needsNumbers ? new Set((await withWestoreSession(fetchProducts)).map((p) => p.number)) : new Set<string>();

  const links: WestoreProductLinks = {};
  const usedBy = new Map<string, string>();
  for (const { productId, mode, number, weightKg, hostProductId } of input) {
    const name = itemNames.get(productId);
    if (!name) throw new WestoreAccountError("One of the products is no longer a sellable item — reload the page.");
    if (mode === "inside") {
      const host = hostProductId?.trim() ?? "";
      if (!host || !itemNames.has(host)) throw new WestoreAccountError(`Choose the item whose box ${name} ships in.`);
      if (host === productId) throw new WestoreAccountError(`${name} can't ship inside its own box.`);
      links[productId] = { mode: "inside", hostProductId: host };
      continue;
    }
    const trimmed = number?.trim() ?? "";
    if (!trimmed) {
      // A client that predates inside links can't show one, so its empty number for such an item
      // means "untouched", not "unlink": otherwise saving the old card would silently drop it.
      const kept = existing[productId];
      if ((mode === undefined || mode === null) && kept?.mode === "inside" && itemNames.has(kept.hostProductId)) {
        links[productId] = kept;
      }
      continue;
    }
    if (!westoreNumbers.has(trimmed)) {
      throw new WestoreAccountError(`Westore has no product number ${trimmed} (linked to ${name}).`);
    }
    const other = usedBy.get(trimmed);
    if (other) throw new WestoreAccountError(`${name} and ${other} can't both be Westore product ${trimmed}.`);
    usedBy.set(trimmed, name);
    if (weightKg != null && !(Number.isFinite(weightKg) && weightKg > 0 && weightKg <= 100)) {
      throw new WestoreAccountError(`The weight for ${name} must be between 0 and 100 kg.`);
    }
    links[productId] = { mode: "product", number: trimmed, weightKg: weightKg ?? null };
  }

  for (const [productId, link] of Object.entries(links)) {
    if (link.mode !== "inside") continue;
    const name = itemNames.get(productId) ?? productId;
    const hostName = itemNames.get(link.hostProductId) ?? link.hostProductId;
    if (links[link.hostProductId]?.mode === "inside") {
      throw new WestoreAccountError(`${hostName} itself ships inside another box, so ${name} can't ship inside it.`);
    }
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
    /** The product-mode link; null when unlinked or when the item ships inside another box. */
    link: WestoreProductLink | null;
    linkMode: "product" | "inside" | null;
    /** For linkMode "inside": the item whose box this one travels in. */
    insideHostProductId: string | null;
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
  const linkedBy = new Map(
    Object.entries(links).flatMap(([productId, link]) => (link.mode === "product" ? [[link.number, productId] as const] : [])),
  );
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
      const stored = links[p.id] ?? null;
      const link = stored?.mode === "product" ? { number: stored.number, weightKg: stored.weightKg } : null;
      const product = link ? remoteByNumber.get(link.number) : undefined;
      return {
        productId: p.id,
        sku: p.sku,
        name: p.name,
        isActive: p.isActive,
        stockQty: p.stockQty,
        link,
        linkMode: stored?.mode ?? null,
        insideHostProductId: stored?.mode === "inside" ? stored.hostProductId : null,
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
