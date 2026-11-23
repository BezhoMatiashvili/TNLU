import { prisma } from "@/lib/db";
import {
  bundleAvailability,
  contentsForLines,
  expandToItems,
  isBundleKind,
  loadBundleContents,
  type ProductKind,
} from "@/lib/sales/bundles";

/** One item inside an offer, as the catalog shows it. */
export type CatalogBundlePart = {
  sku: string;
  name: string;
  nameKa: string | null;
  aliases: string[];
  quantity: number;
};

export type CatalogProduct = {
  id: string;
  sku: string;
  name: string;
  nameKa: string | null;
  aliases: string[];
  category: string | null;
  description: string | null;
  salePriceGel: number;
  /**
   * Units that can be sold right now. For an item, its shelf count. For an offer, how many
   * complete sets its contents make (lib/sales/bundles.ts) — an offer row's own stockQty is
   * always 0, so every reader downstream (the prompt, check_stock, the price backstop, the
   * safety net) must get this computed number, never the raw column.
   */
  stockQty: number;
  isActive: boolean;
  kind: ProductKind;
  /** Offers only: delivery is included free. */
  freeDelivery: boolean;
  /** Offers only: what one unit contains, in contents order. Empty for an item. */
  contents: CatalogBundlePart[];
  /**
   * Set only when the catalog was loaded FOR a conversation (CatalogOptions.conversationId):
   * how many units of this exact line that conversation's own pending order already holds.
   * They are already counted in stockQty above — reserved for this customer, not for others.
   */
  reservedQty?: number;
  /** The pending order holding reservedQty. */
  reservedOrderNumber?: number;
};

export type CatalogOptions = {
  /**
   * Load availability as THIS conversation sees it: units its own pending order already holds
   * count as available to it, exactly as recordOrder counts them (it only stock-checks an
   * increase over what the order already holds). Without this, booking the last unit made
   * every later turn read "out of stock" for the very customer who had just bought it.
   * Observed live 1–3 Nov on the 1-unit 4G mains camera: all three buyers (#156, #157, #159)
   * were told it was no longer available minutes after their order was confirmed; one gave
   * up, one had the order cancelled by the bot, one was moved to another camera. Other
   * conversations are unaffected — the held units stay off their shelf.
   */
  conversationId?: string | null;
};

/**
 * One conversation's pending order: its lines, and for each line the physical units it holds.
 * Only the order's OWN lines are credited with those units. Crediting every row that shares a
 * part (the loose camera inside a booked kit) made an extra unit look available to the buyer —
 * one that record_order then refuses, which is the same contradiction this exists to remove.
 */
type Reservation = { orderNumber: number; lines: Map<string, number>; heldByLine: Map<string, Map<string, number>> };

async function reservationFor(conversationId: string | null | undefined): Promise<Reservation | null> {
  if (!conversationId) return null;
  // The same order recordOrder would update: the newest pending one in this conversation.
  const order = await prisma.order.findFirst({
    where: { conversationId, status: "pending" },
    orderBy: { createdAt: "desc" },
    select: {
      orderNumber: true,
      items: { select: { productId: true, quantity: true, bundleContents: true, product: { select: { kind: true } } } },
    },
  });
  if (!order || order.items.length === 0) return null;
  const kindById = new Map(order.items.map((item) => [item.productId, item.product.kind]));
  const isBundle = (productId: string) => isBundleKind(kindById.get(productId));
  // An offer line holds what it was booked with (its snapshot), not the offer's current contents.
  const contents = contentsForLines(
    await loadBundleContents(prisma, order.items.filter((item) => isBundle(item.productId)).map((item) => item.productId)),
    order.items,
  );
  const lines = new Map(order.items.map((item) => [item.productId, item.quantity]));
  const heldByLine = new Map(
    order.items.map((item) => [item.productId, expandToItems(new Map([[item.productId, item.quantity]]), contents, isBundle)]),
  );
  return { orderNumber: order.orderNumber, lines, heldByLine };
}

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
  kind: true,
  freeDelivery: true,
  bundleComponents: {
    // Most valuable part first — the camera, not the card — so an offer reads as "camera
    // + card" and a photo fallback picks the hero item.
    orderBy: { product: { salePriceGel: "desc" } },
    select: {
      quantity: true,
      product: { select: { id: true, sku: true, name: true, nameKa: true, aliases: true, stockQty: true } },
    },
  },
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
  kind: string;
  freeDelivery: boolean;
  bundleComponents: {
    quantity: number;
    product: { id: string; sku: string; name: string; nameKa: string | null; aliases: string[]; stockQty: number };
  }[];
};

/**
 * Prisma Decimal -> number once, at the edge, so nothing downstream does Decimal math by
 * accident — and an offer's availability computed once, here, from the part rows loaded
 * with it, so no caller can forget to.
 */
function toCatalogProduct(row: CatalogRow, reservation: Reservation | null = null): CatalogProduct {
  const { bundleComponents, ...rest } = row;
  const bundle = isBundleKind(row.kind);
  // A line of this conversation's own order is available to it on top of the shelf (see
  // CatalogOptions); every other row shows the real shelf. A held line never shows less than
  // what was booked on it — not with a negative shelf, not after its offer was edited — because
  // recordOrder lets an order keep every unit it already holds.
  const reservedQty = reservation?.lines.get(row.id) ?? 0;
  const held = reservedQty > 0 ? reservation!.heldByLine.get(row.id)! : null;
  const shelfStock = bundle
    ? bundleAvailability(
        bundleComponents.map((c) => ({ productId: c.product.id, quantity: c.quantity })),
        new Map(bundleComponents.map((c) => [c.product.id, c.product.stockQty])),
      )
    : row.stockQty;
  const stockQty = !held
    ? shelfStock
    : Math.max(
        reservedQty,
        bundle
          ? bundleAvailability(
              bundleComponents.map((c) => ({ productId: c.product.id, quantity: c.quantity })),
              new Map(bundleComponents.map((c) => [c.product.id, Math.max(0, c.product.stockQty) + (held.get(c.product.id) ?? 0)])),
            )
          : Math.max(0, row.stockQty) + reservedQty,
      );
  return {
    ...rest,
    salePriceGel: Number(row.salePriceGel),
    stockQty,
    kind: bundle ? "bundle" : "item",
    contents: bundle
      ? bundleComponents.map((c) => ({
          sku: c.product.sku,
          name: c.product.name,
          nameKa: c.product.nameKa,
          aliases: c.product.aliases,
          quantity: c.quantity,
        }))
      : [],
    ...(reservedQty > 0 ? { reservedQty, reservedOrderNumber: reservation!.orderNumber } : {}),
  };
}

/** Sorted after mapping: an offer's database stockQty is 0, its real one is computed. */
function byAvailability(a: CatalogProduct, b: CatalogProduct): number {
  return b.stockQty - a.stockQty || a.name.localeCompare(b.name);
}

export async function listActiveProducts(opts: CatalogOptions = {}): Promise<CatalogProduct[]> {
  const [rows, reservation] = await Promise.all([
    prisma.product.findMany({ where: { isActive: true }, select: CATALOG_SELECT }),
    reservationFor(opts.conversationId),
  ]);
  return rows.map((row) => toCatalogProduct(row, reservation)).sort(byAvailability);
}

/**
 * Active AND inactive products — used only to validate what the bot actually said, never
 * to decide what it may offer. `listActiveProducts` (and everything downstream of it: the
 * prompt catalog, check_stock) must stay restricted to isActive, but a reply-text safety
 * net built from that same restricted list can never catch the model quoting a price for a
 * product that was just deactivated — it isn't in the list to check against. See
 * mentionsOutOfStockPrice in lib/bot/reply.ts.
 */
export async function listAllProducts(opts: CatalogOptions = {}): Promise<CatalogProduct[]> {
  const [rows, reservation] = await Promise.all([
    prisma.product.findMany({ select: CATALOG_SELECT }),
    reservationFor(opts.conversationId),
  ]);
  return rows.map((row) => toCatalogProduct(row, reservation)).sort(byAvailability);
}

/**
 * Matching happens in JS over the whole active catalog rather than in SQL, on purpose:
 * the decisive signal is `aliases`, and what a customer types ("mainteresebs mzis
 * panelian kamera") has to be matched token-by-token against every alias of every
 * product. A LIKE query cannot do that, and this catalog is tens of rows, not
 * millions — a real ranked search here would be machinery with nothing to rank.
 */
export async function searchProducts(query: string, limit = 5, opts: CatalogOptions = {}): Promise<CatalogProduct[]> {
  const products = await listActiveProducts(opts);
  const needle = query.trim().toLowerCase();
  if (!needle) return products.slice(0, limit);

  const tokens = needle.split(/\s+/).filter((t) => t.length >= 2);

  const scored = products
    .map((product) => {
      // An offer also answers to the names of what is inside it, so "mzis kamera" finds
      // the camera AND the camera + card kit — which is how the model learns the offer
      // exists at the moment it matters — and "ბარათი" finds the kit a card only comes in.
      const haystacks = [
        product.sku,
        product.name,
        product.nameKa ?? "",
        product.category ?? "",
        ...product.aliases,
        ...product.contents.flatMap((part) => [part.name, part.nameKa ?? "", ...part.aliases]),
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
    .sort(
      (a, b) =>
        b.score - a.score ||
        // On a tie, a sellable offer comes before the loose item it contains: it is the
        // better deal for the customer, and the one the bot is told to lead with.
        Number(b.product.stockQty > 0 && b.product.kind === "bundle") -
          Number(a.product.stockQty > 0 && a.product.kind === "bundle") ||
        b.product.stockQty - a.product.stockQty,
    );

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
  opts: {
    skusWithPhotos?: string[];
    /**
     * What the owner answered customers about one product, by sku, each entry one "Q: … A: …" line
     * (lib/botLearning/core/format.ts lessonLinesBySku). They are printed under that product's
     * facts and nowhere else: the paragraph below tells the bot that what stands under a product is
     * the whole truth about it, so a product answer listed in a section of its own would be exactly
     * the "feature they do not list" it is told never to add.
     */
    lessonsBySku?: ReadonlyMap<string, readonly string[]>;
    /**
     * The conversation carries an <owner> block (lib/bot/history.ts). The paragraph that calls the
     * facts "the whole truth" then says what the OWNER MESSAGES section says: not when the owner told
     * this customer otherwise. Left out, the paragraph is word for word the one it always was.
     */
    ownerInThread?: boolean;
  } = {},
): string {
  if (products.length === 0) {
    return (
      "Product catalog: EMPTY — no products have been entered yet. Do not quote any price " +
      "or promise any product. Answer general questions and tell the customer a colleague " +
      "will confirm exact models and prices."
    );
  }

  const photoSkus = new Set((opts.skusWithPhotos ?? []).map((s) => s.toLowerCase()));
  // A lesson names its product by sku as the catalog spells it; compared without case, like the
  // photo flags above, so "Solar-4G" on an old card still lands under solar-4g.
  const lessonLines = new Map<string, readonly string[]>();
  for (const [sku, lines] of opts.lessonsBySku ?? []) {
    const key = sku.trim().toLowerCase();
    if (key && lines.length > 0) lessonLines.set(key, [...(lessonLines.get(key) ?? []), ...lines]);
  }
  /** Set once an answer is really printed: only then does the "whole truth" paragraph mention them. */
  let lessonsShown = false;
  // <= 0, not === 0: an oversold product (see lib/sales/orders.ts backordered handling)
  // can carry a negative stockQty, and it must land in OUT OF STOCK, not vanish from
  // the prompt entirely.
  const inStock = products.filter((p) => p.stockQty > 0);
  const outOfStock = products.filter((p) => p.stockQty <= 0);

  // Customer-facing name first and the sku last, in braces, with the facts on a line of
  // their own. The old one-line shape — "sku=wifi — WiFi camera (WiFi კამერა) — 150 GEL —
  // <whole paragraph>" — read like a finished product listing, and on 27 Sep the bot sent
  // exactly that to a customer: both lines transcribed, "(sku=wifi)" and all, 1,166
  // characters that nobody reads on a phone. The sku still has to be here (record_order,
  // send_product_images and the "photos: yes" flag all key off it), but not where it looks
  // like part of the product's name.
  const describe = (p: CatalogProduct, headline: string[]) => {
    if (photoSkus.has(p.sku.toLowerCase())) headline.push("photos: yes");
    if (p.reservedQty) {
      headline.push(`RESERVED for this customer: ${p.reservedQty} already in their order #${p.reservedOrderNumber}`);
    }
    const line = `${headline.join(" — ")} {sku: ${p.sku}}`;
    const described = p.description ? `${line}\n  facts: ${p.description}` : line;
    // Only an IN STOCK product is described at all (an out-of-stock one is a bare name), so a
    // lesson about something that sold out leaves the prompt with it and comes back with the stock.
    const answers = lessonLines.get(p.sku.toLowerCase());
    if (!answers) return described;
    lessonsShown = true;
    return `${described}\n  the owner's answers about it:\n${answers.map((answer) => `    ${answer}`).join("\n")}`;
  };
  const inStockLines = inStock
    .filter((p) => p.kind !== "bundle")
    .map((p) => describe(p, [`- ${customerName(p)}`, `${p.salePriceGel} ₾`]));
  // An offer's contents and its free delivery are on its own line, as facts, because the
  // style rules forbid inventing "a gift" — and the whole point of an offer is one. What is
  // listed here is real; anything beyond it is still invented.
  const offerLines = inStock
    .filter((p) => p.kind === "bundle")
    .map((p) =>
      describe(p, [
        `- ${customerName(p)}`,
        `${p.salePriceGel} ₾`,
        `includes: ${p.contents
          .map((part) => `${part.quantity > 1 ? `${part.quantity} × ` : ""}${part.nameKa ?? part.name}`)
          .join(" + ")}`,
        ...(p.freeDelivery ? ["free delivery"] : []),
      ]),
    );

  const outOfStockLines = outOfStock.map((p) => `- ${customerName(p)} {sku: ${p.sku}}`);

  const sections = [
    "Product catalog (the ONLY products this business sells — never invent a product, a",
    "price, or a discount that is not on this list). The {sku: …} after each product is an",
    "internal code for your tools only — never write it, or any other code, to the customer:",
    "",
    "IN STOCK — these are the only products you may offer, recommend, or quote a price for:",
    ...(inStockLines.length > 0 ? inStockLines : offerLines.length > 0 ? [] : ["(none currently in stock)"]),
  ];

  // The customer's own booked units. Without saying so, a line that only exists because this
  // customer's order holds it reads to the model like any other — and the moment the shelf is
  // otherwise empty, every other signal it has says "sold out" (see CatalogOptions).
  if (inStock.some((p) => p.reservedQty)) {
    sections.push(
      "",
      "A line marked RESERVED is already in THIS customer's own order: those units are held for them",
      "and count as IN STOCK for them even if nothing else is left. Never tell this customer that",
      "anything in their own order is out of stock, sold out or no longer available.",
    );
  }

  // Offers are listed as their own block, after the loose items, and the bot is told to
  // lead with them. The price is the offer's own — never the sum of its parts — and it is
  // booked under its own sku, which is what makes stock move for every part at once.
  if (offerLines.length > 0) {
    sections.push(
      "",
      "OFFERS (also IN STOCK) — ready-made sets sold as ONE item at ONE price. Book an offer with",
      "record_order under its OWN {sku}, never as its separate parts. What an offer includes and",
      "its free delivery are real — you may say them; never add anything else to them:",
      ...offerLines,
      "When the customer wants a product that an offer includes, lead with the offer in one line —",
      "its name, its price and what comes with it — because it is the better deal. Sell the product",
      "on its own only if the customer explicitly asks for it without the rest. An offer and the",
      "product it is built around count as ONE choice when listing what is available: show the offer",
      "line with its price, not both, and never ask whether they would like to hear about it.",
      ...noCheaperAlone(inStock),
    );
  }

  // The description on each line is the WHOLE truth about that product, and has to be
  // said so explicitly. Observed live the moment stock was entered: asked for a camera
  // with a battery, the bot offered the 4G UPS camera (correct) and then added that the
  // indoor WiFi camera "also has a battery" — it does not, its own description says it
  // plugs into mains power. The model invented the one feature that would make a second
  // product fit the request. Quoting a price for something unavailable is caught after
  // the fact by mentionsOutOfStockPrice; an invented specification cannot be pattern
  // matched, so the prompt has to close it, and a customer who buys on a fabricated spec
  // finds out at the door.
  //
  // "Everything that is known" used to be the whole instruction, and the model read it as
  // "say everything that is known": it pasted both paragraphs into one reply. The facts
  // bound what is TRUE; what gets SAID is only the part the customer asked about.
  //
  // With an owner's answer printed under a product, "the facts are the whole truth" would tell the
  // bot to disbelieve that answer, so the paragraph names both. But the answer ranks below the facts:
  // the owner edits the facts whenever the product changes and nothing re-checks an answer approved
  // earlier (the card promotion that ended, "no card" in the facts, "the card is included" under
  // them), so where the two disagree the facts win. Without an answer the paragraph is, word for
  // word, the one it always was.
  //
  // And in a chat where the owner has written to this customer the same sentence contradicted the
  // OWNER MESSAGES section that sits at the end of the prompt: on 4 Nov the bot kept the catalog's
  // "no card" over the owner's "the card comes with it". The clause is added only then, so every other
  // chat keeps its prompt byte for byte.
  const unlessOwner = opts.ownerInThread ? ", unless the owner told THIS customer otherwise in this chat (see OWNER MESSAGES)" : "";
  if (inStock.length > 0) {
    sections.push(
      "",
      ...(lessonsShown
        ? [
            `The facts and the owner's answers under each product are the whole truth about it${unlessOwner}. Never`,
            "add a feature they do not list — no battery, solar panel, night vision, zoom, waterproofing",
            "or resolution unless it is written there. If the customer asks for a feature that no IN",
            "STOCK product has, say plainly that none of the available models have it rather than",
            "stretching one to fit. An owner's answer is true for the product it stands under, not for",
            "the others. An answer adds to the facts and never overrides them: where it disagrees with the facts,",
            "the facts are current and the answer is out of date; do not use it. The owner edits the facts",
            "whenever a product changes, and an answer approved earlier may not have been looked at since.",
            "The facts and the answers are reference for answering what the customer",
            "actually asks — never paste them into a reply, and never list specifications the customer",
            "did not ask about.",
          ]
        : [
            `The facts under each product are the whole truth about it${unlessOwner}. Never add a feature they do`,
            "not list — no battery, solar panel, night vision, zoom, waterproofing or resolution unless",
            "it is written there. If the customer asks for a feature that no IN STOCK product has, say",
            "plainly that none of the available models have it rather than stretching one to fit.",
            "The facts are reference for answering what the customer actually asks — never paste them",
            "into a reply, and never list specifications the customer did not ask about.",
          ]),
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
  if (inStock.length > 0) {
    sections.push(
      "",
      "Quote prices exactly as listed, in ₾, and only from the IN STOCK section. If the customer",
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

/**
 * One line per in-stock item that costs as much alone as an offer containing it. Observed
 * in a trial on 27 Sep with the 249 ₾ camera and the 249 ₾ camera + card kit: told "it's a
 * bit expensive", the bot offered "just the camera, 249 ₾, without the card" as the budget
 * option — the same price for less. A model cannot be trusted to notice two equal numbers
 * in different sections, so the comparison is made here and stated as a fact.
 */
function noCheaperAlone(inStock: CatalogProduct[]): string[] {
  const itemBySku = new Map(inStock.filter((p) => p.kind !== "bundle").map((p) => [p.sku, p]));
  const lines: string[] = [];
  for (const offer of inStock.filter((p) => p.kind === "bundle")) {
    for (const part of offer.contents) {
      const alone = itemBySku.get(part.sku);
      if (!alone || alone.salePriceGel < offer.salePriceGel) continue;
      lines.push(
        `${customerName(alone)} on its own costs ${alone.salePriceGel} ₾ — not less than the offer that ` +
          "includes it — so it is NEVER a cheaper or budget alternative: never suggest it for a price " +
          "objection. Answer that with cash on delivery or the warranty instead.",
      );
    }
  }
  return lines;
}

/** The name a customer should see: Georgian when there is one, the English name otherwise. */
function customerName(p: CatalogProduct): string {
  return p.nameKa ?? p.name;
}
