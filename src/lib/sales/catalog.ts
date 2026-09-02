import { prisma } from "@/lib/db";

export type CatalogProduct = {
  id: string;
  sku: string;
  name: string;
  nameKa: string | null;
  aliases: string[];
  category: string | null;
  description: string | null;
  salePriceGel: number;
  stockQty: number;
};

const CATALOG_SELECT = {
  id: true,
  sku: true,
  name: true,
  nameKa: true,
  aliases: true,
  category: true,
  description: true,
  salePriceGel: true,
  stockQty: true,
} as const;

type CatalogRow = {
  id: string;
  sku: string;
  name: string;
  nameKa: string | null;
  aliases: string[];
  category: string | null;
  description: string | null;
  salePriceGel: unknown;
  stockQty: number;
};

/** Prisma Decimal -> number once, at the edge, so nothing downstream does Decimal math by accident. */
function toCatalogProduct(row: CatalogRow): CatalogProduct {
  return { ...row, salePriceGel: Number(row.salePriceGel) };
}

export async function listActiveProducts(): Promise<CatalogProduct[]> {
  const rows = await prisma.product.findMany({
    where: { isActive: true },
    orderBy: [{ stockQty: "desc" }, { name: "asc" }],
    select: CATALOG_SELECT,
  });
  return rows.map(toCatalogProduct);
}

/**
 * Matching happens in JS over the whole active catalog rather than in SQL, on purpose:
 * the decisive signal is `aliases`, and what a customer types ("mainteresebs mzis
 * panelian kamera") has to be matched token-by-token against every alias of every
 * product. A LIKE query cannot do that, and this catalog is tens of rows, not
 * millions — a real ranked search here would be machinery with nothing to rank.
 */
export async function searchProducts(query: string, limit = 5): Promise<CatalogProduct[]> {
  const products = await listActiveProducts();
  const needle = query.trim().toLowerCase();
  if (!needle) return products.slice(0, limit);

  const tokens = needle.split(/\s+/).filter((t) => t.length >= 2);

  const scored = products
    .map((product) => {
      const haystacks = [
        product.sku,
        product.name,
        product.nameKa ?? "",
        product.category ?? "",
        ...product.aliases,
      ].map((h) => h.toLowerCase());

      let score = 0;
      if (haystacks.some((h) => h === needle)) score += 100;
      if (haystacks.some((h) => h.includes(needle))) score += 50;
      for (const token of tokens) {
        if (haystacks.some((h) => h.includes(token))) score += 10;
      }
      return { product, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || b.product.stockQty - a.product.stockQty);

  return scored.slice(0, limit).map((entry) => entry.product);
}

/**
 * The catalog block injected into the bot's system prompt.
 *
 * Only name, price and availability go in — never unit cost or margin. This text
 * reaches an external LLM provider, and lib/bot/context.ts draws the same line for
 * the same reason.
 *
 * Availability is rendered as a word ("in stock" / "OUT OF STOCK"), not a count. Two
 * reasons: the bot has no business telling a stranger the business is down to its last
 * two units, and an exact number invites the model to negotiate around it ("I can do
 * 3 of the 2 left"). The exact count is available to the model through the check_stock
 * tool when it genuinely needs it.
 */
export function formatCatalogForPrompt(
  products: CatalogProduct[],
  opts: { skusWithPhotos?: string[] } = {},
): string {
  if (products.length === 0) {
    return (
      "Product catalog: EMPTY — no products have been entered yet. Do not quote any price " +
      "or promise any product. Answer general questions and tell the customer a colleague " +
      "will confirm exact models and prices."
    );
  }

  const photoSkus = new Set((opts.skusWithPhotos ?? []).map((s) => s.toLowerCase()));

  const lines = products.map((p) => {
    const parts = [
      `- sku=${p.sku}`,
      `${p.name}${p.nameKa ? ` (${p.nameKa})` : ""}`,
      `${p.salePriceGel} GEL`,
      p.stockQty > 0 ? "in stock" : "OUT OF STOCK",
    ];
    if (p.description) parts.push(p.description);
    if (photoSkus.has(p.sku.toLowerCase())) parts.push("photos: yes");
    return parts.join(" — ");
  });

  return [
    "Product catalog (the ONLY products this business sells — never invent a product, a",
    "price, or a discount that is not on this list):",
    ...lines,
    "",
    'Quote prices exactly as listed, in GEL. Only offer products marked "in stock". If the',
    'customer asks for something marked OUT OF STOCK or not on this list, say honestly that',
    "it is not available right now and offer the closest listed in-stock alternative — never",
    "promise a delivery date for it.",
  ].join("\n");
}
