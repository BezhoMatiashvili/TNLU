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
  isActive: boolean;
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
  isActive: true,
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
  isActive: boolean;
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
 * Active AND inactive products — used only to validate what the bot actually said, never
 * to decide what it may offer. `listActiveProducts` (and everything downstream of it: the
 * prompt catalog, check_stock) must stay restricted to isActive, but a reply-text safety
 * net built from that same restricted list can never catch the model quoting a price for a
 * product that was just deactivated — it isn't in the list to check against. See
 * mentionsOutOfStockPrice in lib/bot/reply.ts.
 */
export async function listAllProducts(): Promise<CatalogProduct[]> {
  const rows = await prisma.product.findMany({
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
 * Availability is rendered as two separate sections (IN STOCK, priced; OUT OF STOCK,
 * name only) rather than a per-line word, so a model can't latch onto a price sitting
 * next to an unavailable item and offer it anyway. Two reasons the count itself never
 * appears: the bot has no business telling a stranger the business is down to its last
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
  // <= 0, not === 0: an oversold product (see lib/sales/orders.ts backordered handling)
  // can carry a negative stockQty, and it must land in OUT OF STOCK, not vanish from
  // the prompt entirely.
  const inStock = products.filter((p) => p.stockQty > 0);
  const outOfStock = products.filter((p) => p.stockQty <= 0);

  const inStockLines = inStock.map((p) => {
    const parts = [
      `- sku=${p.sku}`,
      `${p.name}${p.nameKa ? ` (${p.nameKa})` : ""}`,
      `${p.salePriceGel} GEL`,
    ];
    if (p.description) parts.push(p.description);
    if (photoSkus.has(p.sku.toLowerCase())) parts.push("photos: yes");
    return parts.join(" — ");
  });

  const outOfStockLines = outOfStock.map(
    (p) => `- sku=${p.sku} — ${p.name}${p.nameKa ? ` (${p.nameKa})` : ""}`,
  );

  const sections = [
    "Product catalog (the ONLY products this business sells — never invent a product, a",
    "price, or a discount that is not on this list):",
    "",
    "IN STOCK — these are the only products you may offer, recommend, or quote a price for:",
    ...(inStockLines.length > 0 ? inStockLines : ["(none currently in stock)"]),
  ];

  // The description on each line is the WHOLE truth about that product, and has to be
  // said so explicitly. Observed live the moment stock was entered: asked for a camera
  // with a battery, the bot offered the 4G UPS camera (correct) and then added that the
  // indoor WiFi camera "also has a battery" — it does not, its own description says it
  // plugs into mains power. The model invented the one feature that would make a second
  // product fit the request. Quoting a price for something unavailable is caught after
  // the fact by mentionsOutOfStockPrice; an invented specification cannot be pattern
  // matched, so the prompt has to close it, and a customer who buys on a fabricated spec
  // finds out at the door.
  if (inStockLines.length > 0) {
    sections.push(
      "",
      "The text after each product is everything that is known about it. Never add a feature it",
      "does not list — no battery, solar panel, night vision, zoom, waterproofing or resolution",
      "unless it is written above. If the customer asks for a feature that no IN STOCK product",
      "has, say plainly that none of the available models have it rather than stretching one to fit.",
    );
  }

  if (outOfStockLines.length > 0) {
    sections.push(
      "",
      "OUT OF STOCK — do NOT quote a price for these and do NOT present them as available",
      "options. Only mention one if the customer asks about it by name specifically, then say",
      "it is out of stock right now and suggest the closest IN STOCK alternative above:",
      ...outOfStockLines,
    );
  }

  // Two different closings, because telling a model to "offer the closest IN STOCK
  // alternative" when the IN STOCK section is empty is an instruction it cannot follow.
  // Observed live on 06 Sep, with every product at zero: the bot worked its way down the
  // catalog offering one unavailable camera after another, contradicting itself each time,
  // because the only instruction it had was to keep offering alternatives.
  if (inStockLines.length > 0) {
    sections.push(
      "",
      "Quote prices exactly as listed, in GEL, and only from the IN STOCK section. If the customer",
      "asks for something in the OUT OF STOCK section or not on this list at all, say honestly that",
      "it is not available right now and offer the closest IN STOCK alternative — never promise a",
      "delivery date for it.",
    );
  } else {
    sections.push(
      "",
      "NOTHING is in stock at the moment, so there is no alternative to offer and no price to quote.",
      "Do not offer, recommend or promise any product from the list above, and do not take an order.",
      "Say honestly that the item is not in stock right now and that new stock is expected soon, then",
      "ask for the customer's phone number so a colleague can call them the moment it arrives. Be warm",
      "and brief about it — one apology is enough, and never invent a delivery date.",
      "Once the customer HAS given a phone number, do not ask for it again and do not repeat the same",
      "apology: thank them, confirm a colleague will call them as soon as it is back, and answer",
      "whatever they ask next. Never send the same message twice — read what they just wrote and",
      "respond to that.",
    );
  }

  return sections.join("\n");
}
