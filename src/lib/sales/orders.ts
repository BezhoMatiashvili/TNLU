import { prisma } from "@/lib/db";
import type { Prisma } from "@prisma/client";
import { applyStockDelta } from "@/lib/sales/stock";
import {
  bundleAvailability,
  contentsForLines,
  expandToItems,
  isBundleKind,
  loadBundleContents,
} from "@/lib/sales/bundles";
import { ORDER_CHANNELS, type OrderDto, type OrderProductPick } from "@/lib/sales/orderDto";
import { specialOffersFor } from "@/lib/sales/specialOffers";
import { lockingWestoreShipment, westoreLockMessage } from "@/lib/westore/guard";

export { ORDER_CHANNELS, type OrderChannel, type OrderDto, type OrderItemDto, type OrderProductPick } from "@/lib/sales/orderDto";

/**
 * A failure the *caller* can fix by trying again differently — an unknown sku, a
 * nonsense quantity. These messages are handed straight back to the LLM as a tool
 * result, so each one has to say what was wrong AND what a valid input looks like;
 * "invalid product" just makes the model guess again.
 */
export class SalesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SalesError";
  }
}

export type OrderLineInput = { sku: string; quantity: number; unitPriceGel?: number };

export type RecordOrderInput = {
  items: OrderLineInput[];
  /**
   * Dashboard edit of a specific pending order. When set, the complete basket is
   * applied to that row (same delta-stock semantics as a bot re-call). Without
   * orderId, an existing pending order is found by conversationId, or a new row
   * is created.
   */
  orderId?: string | null;
  conversationId?: string | null;
  channel?: string;
  source?: string;
  customerName?: string | null;
  customerPhone?: string | null;
  deliveryAddress?: string | null;
  evidenceQuote?: string | null;
  notes?: string | null;
  rawToolCall?: unknown;
  actor?: string;
  /**
   * Let this order take more units than are on the shelf. Off by default, which is the
   * business's chosen policy: the bot must REFUSE what it cannot deliver rather than
   * book it. This flag is the single switch that policy lives behind — a human who
   * deliberately wants to take a backorder from the dashboard can pass it; the bot
   * never does. See the availability check below for what it costs to get this wrong.
   */
  allowBackorder?: boolean;
  /**
   * When true, empty customer fields wipe what was stored. The bot never sets this —
   * it re-states the basket, not the whole customer record. The dashboard form sends
   * the full customer block and must be able to clear a wrong phone number.
   */
  replaceCustomerDetails?: boolean;
};

export type RecordedOrderLine = {
  sku: string;
  name: string;
  quantity: number;
  unitPriceGel: number;
  stockAfter: number;
  backordered: boolean;
};

export type RecordOrderResult = {
  orderId: string;
  orderNumber: number;
  status: string;
  updatedExisting: boolean;
  totalGel: number;
  lines: RecordedOrderLine[];
  customerName: string | null;
  customerPhone: string | null;
  deliveryAddress: string | null;
  /** Which of name / phone / address are still missing — what the bot must ask for next. */
  missingDetails: string[];
};

/** Statuses in which the units are considered gone from the shelf. */
const STOCK_COMMITTED = new Set(["pending", "delivered"]);

/**
 * Lost sales carry their own source values so the three ways a row can stop being lost
 * stay distinguishable forever: still open, dismissed by a human, or recovered and booked.
 * Matching on the safety net's general source instead would conflate them with the real
 * orders that same fallback books.
 */
const LOST_SOURCE = "bot-safety-net-lost";
const LOST_SUPERSEDED_SOURCE = "bot-safety-net-booked";
/**
 * "lost" is a sale the customer really committed to that the shop could not fulfil — see
 * recordLostSale. It is deliberately NOT in STOCK_COMMITTED, which makes every transition
 * come out right for free: marking a pending order lost hands its units back, and
 * reviving a lost sale once the goods land takes them out again.
 *
 * Every reader that sums money or units must use STOCK_COMMITTED as an ALLOWLIST rather
 * than excluding "cancelled", or a lost sale silently becomes revenue.
 */
const VALID_STATUSES = ["pending", "delivered", "cancelled", "lost"] as const;
export type OrderStatus = (typeof VALID_STATUSES)[number];

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Empty string and whitespace mean "the bot didn't learn this", not "erase what we knew". */
function cleaned(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function pickDetail(
  incoming: string | null | undefined,
  previous: string | null | undefined,
  replace: boolean,
): string | null {
  if (incoming === undefined) return previous ?? null;
  const next = cleaned(incoming);
  if (replace) return next;
  return next ?? previous ?? null;
}

type NormalizedBasket = {
  wanted: Map<string, number>;
  priceBySku: Map<string, number>;
};

/**
 * Fold a caller's item list into one quantity per sku ("2 of X" + "1 of X" = 3) and reject
 * what no order may contain, before anything touches the database — so the same product
 * can never appear twice in one basket.
 *
 * Shared by every write path, which means a lost sale is validated exactly as strictly as
 * a booked one. Demand data that was never checked is not worth recording.
 */
function normalizeBasket(items: OrderLineInput[]): NormalizedBasket {
  if (!Array.isArray(items) || items.length === 0) {
    throw new SalesError("An order needs at least one item: [{ sku, quantity }].");
  }

  const wanted = new Map<string, number>();
  const priceBySku = new Map<string, number>();
  for (const item of items) {
    const sku = typeof item?.sku === "string" ? item.sku.trim().toLowerCase() : "";
    if (!sku) throw new SalesError("Every item needs a sku from the product catalog.");
    const quantity = Number(item?.quantity);
    if (!Number.isFinite(quantity) || !Number.isInteger(quantity) || quantity <= 0) {
      throw new SalesError(`Quantity for "${sku}" must be a whole number of 1 or more.`);
    }
    if (quantity > 100) {
      throw new SalesError(
        `Quantity ${quantity} for "${sku}" looks wrong for a retail order. If this is a genuine ` +
          "bulk request, a human colleague has to handle it.",
      );
    }
    wanted.set(sku, (wanted.get(sku) ?? 0) + quantity);
    if (item.unitPriceGel !== undefined && item.unitPriceGel !== null) {
      const price = typeof item.unitPriceGel === "string" ? Number(item.unitPriceGel) : Number(item.unitPriceGel);
      if (!Number.isFinite(price) || price < 0) {
        throw new SalesError(`unitPriceGel for "${sku}" must be a number of 0 or more.`);
      }
      const rounded = round2(price);
      const previousPrice = priceBySku.get(sku);
      if (previousPrice !== undefined && previousPrice !== rounded) {
        throw new SalesError(`sku "${sku}" appears twice with different prices.`);
      }
      priceBySku.set(sku, rounded);
    }
  }
  return { wanted, priceBySku };
}

function unitPriceForLine(
  productId: string,
  sku: string,
  previous: Map<string, { quantity: number; unitPriceGel: number }>,
  catalogPrice: number,
  priceBySku: Map<string, number>,
): number {
  const override = priceBySku.get(sku);
  if (override !== undefined) return override;
  return previous.get(productId)?.unitPriceGel ?? catalogPrice;
}

/**
 * Book (or amend) one customer order and move the stock it consumes, atomically.
 *
 * SEMANTICS THAT MATTER: `items` is the COMPLETE basket for this conversation's open
 * order, not a delta to add. Calling it again with the same camera does not book a
 * second one — it re-states the same order, and stock moves only by the difference.
 * This is the whole reason the function exists in this shape: a customer who says
 * "yes" and then "yes, I confirm" two messages later, or a bot that re-reads its own
 * context after a retry, would otherwise book and decrement the same camera twice.
 * BotReplyAttempt does not protect against this — it dedupes replies, not orders.
 *
 * Everything happens in one transaction: order, lines, stock totals and the stock
 * ledger either all move or none do. A half-applied sale is the one outcome that
 * would leave the business unable to trust either number.
 */
export async function recordOrder(input: RecordOrderInput): Promise<RecordOrderResult> {
  const { wanted, priceBySku } = normalizeBasket(input.items);
  const actor = input.actor ?? "bot";

  return prisma.$transaction(async (tx) => {
    if (input.conversationId && !input.orderId) {
      // Serialize concurrent recordOrder calls for the same conversation. The race this
      // closes can't be fixed with a row lock on the order itself: the dangerous case is
      // exactly the one where no pending order exists yet, so there is nothing to lock —
      // two concurrent calls would both see "no existing order" and both insert one,
      // double-decrementing stock for a single customer message. This advisory lock is
      // keyed by conversationId, held for the transaction, and released automatically at
      // commit or rollback.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${input.conversationId}))`;
    }

    // A personal price this conversation was offered (lib/sales/specialOffers.ts), unless the
    // caller set a price itself. Applied here rather than in the bot's tool so the safety net
    // books the same price the bot quoted.
    if (input.conversationId) {
      for (const offer of await specialOffersFor(input.conversationId, tx)) {
        const sku = offer.sku.toLowerCase();
        if (wanted.has(sku) && !priceBySku.has(sku)) priceBySku.set(sku, offer.priceGel);
      }
    }

    const catalog = await tx.product.findMany({
      select: { id: true, sku: true, name: true, salePriceGel: true, stockQty: true, isActive: true, kind: true },
    });
    const bySku = new Map(catalog.map((p) => [p.sku.toLowerCase(), p]));
    const activeSkus = catalog.filter((p) => p.isActive).map((p) => p.sku);

    const target = new Map<string, number>();
    const productById = new Map<string, (typeof catalog)[number]>();
    for (const [sku, quantity] of wanted) {
      const product = bySku.get(sku);
      if (!product) {
        throw new SalesError(
          `There is no product with sku "${sku}". Valid skus are: ${activeSkus.join(", ") || "(catalog is empty)"}.`,
        );
      }
      if (!product.isActive) {
        throw new SalesError(`"${product.name}" (${product.sku}) is discontinued and cannot be ordered.`);
      }
      target.set(product.id, quantity);
      productById.set(product.id, product);
    }

    let existing = null;
    if (input.orderId) {
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "customer_order" WHERE "id" = ${input.orderId} FOR UPDATE
      `;
      if (locked.length === 0) throw new SalesError(`No order with id ${input.orderId}.`);
      existing = await tx.order.findUnique({
        where: { id: input.orderId },
        include: { items: true },
      });
      if (!existing) throw new SalesError(`No order with id ${input.orderId}.`);
      if (existing.status !== "pending") {
        throw new SalesError(
          `Only pending orders can have their items edited. This order is ${existing.status}. Cancel or reopen it first.`,
        );
      }
    } else if (input.conversationId) {
      existing = await tx.order.findFirst({
        where: { conversationId: input.conversationId, status: "pending" },
        include: { items: true },
        orderBy: { createdAt: "desc" },
      });
    }

    // A parcel registered with Westore carries exactly these items and collects exactly this
    // total; changing them here would make the order disagree with what the courier hands over.
    if (existing) {
      const shipment = await lockingWestoreShipment(tx, existing.id);
      if (shipment) throw new SalesError(westoreLockMessage(existing.orderNumber, shipment, "edit"));
    }

    const previous = new Map<string, { quantity: number; unitPriceGel: number }>();
    for (const item of existing?.items ?? []) {
      previous.set(item.productId, { quantity: item.quantity, unitPriceGel: Number(item.unitPriceGel) });
      if (!productById.has(item.productId)) {
        const product = catalog.find((p) => p.id === item.productId);
        if (product) productById.set(item.productId, product);
      }
    }

    // Order LINES and shelf UNITS are two different maps once offers exist: a line may be a
    // bundle, and a bundle takes its stock from the items inside it. Everything about stock
    // below works on the expanded, physical view; everything about the order's lines and
    // prices keeps working on the lines. A kit and a loose camera in one basket both land
    // on the camera's key here, which is what makes the availability check see them both.
    const isBundle = (productId: string) => isBundleKind(productById.get(productId)?.kind);
    const bundleIds = [...productById.keys()].filter(isBundle);
    // An offer line already on this order keeps the contents it was booked with (its
    // snapshot), exactly as it keeps its quoted price; a new line takes today's contents.
    // So an admin editing the offer mid-conversation changes nothing about this customer's
    // set, and restating the basket moves no stock.
    const contents = contentsForLines(await loadBundleContents(tx, bundleIds), existing?.items ?? []);
    for (const productId of target.keys()) {
      if (isBundle(productId) && (contents.get(productId)?.length ?? 0) === 0) {
        const bundle = productById.get(productId)!;
        throw new SalesError(
          `"${bundle.name}" (${bundle.sku}) has no contents set up yet and cannot be sold. Do NOT record it ` +
            "and do NOT promise it — offer the products it would contain instead.",
        );
      }
    }
    const previousQty = new Map([...previous].map(([productId, line]) => [productId, line.quantity]));
    const physicalTarget = expandToItems(target, contents, isBundle);
    const physicalPrevious = expandToItems(previousQty, contents, isBundle);
    const physicalIds = new Set([...physicalTarget.keys(), ...physicalPrevious.keys()]);
    const itemById = new Map(catalog.map((p) => [p.id, p]));

    /** The line the customer actually asked for that needs more of `itemId` — named in errors. */
    const lineNeeding = (itemId: string) => {
      for (const [productId, quantity] of target) {
        const grew = quantity > (previousQty.get(productId) ?? 0);
        if (!grew) continue;
        if (productId === itemId) return productById.get(productId)!;
        if (contents.get(productId)?.some((part) => part.productId === itemId)) return productById.get(productId)!;
      }
      return itemById.get(itemId)!;
    };
    const outOfStock = (itemId: string, available: number, needed: number) => {
      const line = lineNeeding(itemId);
      const item = itemById.get(itemId)!;
      const shortPart = line.id === itemId ? "" : ` (not enough "${item.name}" left for it)`;
      return new SalesError(
        `"${line.name}" (${line.sku}) is out of stock${shortPart} — ${Math.max(available, 0)} ` +
          `available, ${needed} needed. Do NOT record this order and do NOT promise the ` +
          "product. Tell the customer honestly that it is not available right now.",
      );
    };

    // Availability, checked before anything is written — no order row, no stock move.
    // Observed live (order #23, 06 Sep): with no check here the safety net booked a camera
    // that was at 0, drove stock to -1, and the customer was told in that same turn that
    // the order could NOT be confirmed because it was out of stock. An order the customer
    // was told does not exist is worse than a lost sale — nobody ships it, and the shop's
    // stock number is a lie from then on. Only an INCREASE is checked: restating an
    // existing basket unchanged (difference 0) and reducing or cancelling a line must keep
    // working, since those are how a booked order gets amended and how cancel_order gives
    // the units back.
    if (!input.allowBackorder) {
      for (const itemId of physicalIds) {
        const difference = (physicalTarget.get(itemId) ?? 0) - (physicalPrevious.get(itemId) ?? 0);
        if (difference <= 0) continue;
        const item = itemById.get(itemId)!;
        if (item.stockQty < difference) throw outOfStock(itemId, item.stockQty, difference);
      }
    }

    const order =
      existing ??
      (await tx.order.create({
        data: {
          conversationId: input.conversationId ?? null,
          channel: input.channel ?? "messenger",
          source: input.source ?? "bot",
          status: "pending",
          customerName: cleaned(input.customerName),
          customerPhone: cleaned(input.customerPhone),
          deliveryAddress: cleaned(input.deliveryAddress),
          evidenceQuote: cleaned(input.evidenceQuote),
          notes: cleaned(input.notes),
          rawToolCall: (input.rawToolCall ?? null) as never,
          totalGel: 0,
        },
      }));

    const stockAfterByProduct = new Map(catalog.map((p) => [p.id, p.stockQty]));
    const bundleSkus = [...target.keys(), ...previous.keys()]
      .filter(isBundle)
      .map((productId) => productById.get(productId)!.sku);
    const viaOffers = bundleSkus.length > 0 ? ` (incl. offer ${[...new Set(bundleSkus)].join(", ")})` : "";

    for (const itemId of physicalIds) {
      const targetQty = physicalTarget.get(itemId) ?? 0;
      const previousUnits = physicalPrevious.get(itemId) ?? 0;
      const difference = targetQty - previousUnits;
      if (difference === 0) continue;

      const moved = await applyStockDelta(tx, {
        productId: itemId,
        // More units ordered than before -> that many leave the shelf. Fewer (or the
        // line removed entirely) -> they come back.
        delta: -difference,
        reason: difference > 0 ? "sale" : "cancel_restore",
        refType: "order",
        refId: order.id,
        actor,
        note:
          difference > 0
            ? `order #${order.orderNumber}: ${previousUnits} -> ${targetQty}${viaOffers}`
            : `order #${order.orderNumber}: reduced ${previousUnits} -> ${targetQty}${viaOffers}`,
      });
      // The check above read stock at the start of this transaction, and nothing locks
      // those rows until the decrement itself. Two conversations buying the last camera —
      // or one buying the kit while another buys the camera alone, which now share a shelf
      // — can both pass it. The decrement is atomic, so its result is the truth: if it went
      // below zero, this order is the one that lost the race, and throwing rolls it back.
      if (difference > 0 && moved.stockQty < 0 && !input.allowBackorder) {
        throw outOfStock(itemId, moved.stockQty + difference, difference);
      }
      stockAfterByProduct.set(itemId, moved.stockQty);
    }

    for (const [productId, quantity] of target) {
      const product = productById.get(productId)!;
      // An existing line keeps the price it was quoted at unless a human passed an
      // explicit unitPriceGel; only a newly added line takes today's catalog price.
      // A silent catalog change must not rewrite what someone was already promised.
      const unitPriceGel = unitPriceForLine(
        productId,
        product.sku.toLowerCase(),
        previous,
        Number(product.salePriceGel),
        priceBySku,
      );
      const bundleContents = isBundle(productId) ? (contents.get(productId) as Prisma.InputJsonValue) : undefined;
      await tx.orderItem.upsert({
        where: { orderId_productId: { orderId: order.id, productId } },
        create: { orderId: order.id, productId, quantity, unitPriceGel, bundleContents },
        update: { quantity, unitPriceGel, bundleContents },
      });
    }

    const removed = [...previous.keys()].filter((productId) => !target.has(productId));
    if (removed.length > 0) {
      await tx.orderItem.deleteMany({ where: { orderId: order.id, productId: { in: removed } } });
    }

    const lines: RecordedOrderLine[] = [];
    let totalGel = 0;
    for (const [productId, quantity] of target) {
      const product = productById.get(productId)!;
      const unitPriceGel = unitPriceForLine(
        productId,
        product.sku.toLowerCase(),
        previous,
        Number(product.salePriceGel),
        priceBySku,
      );
      const parts = isBundle(productId) ? contents.get(productId) ?? [] : null;
      const stockAfter = parts
        ? bundleAvailability(parts, stockAfterByProduct)
        : stockAfterByProduct.get(productId) ?? product.stockQty;
      const backordered = parts
        ? parts.some((part) => (stockAfterByProduct.get(part.productId) ?? 0) < 0)
        : stockAfter < 0;
      totalGel += unitPriceGel * quantity;
      lines.push({
        sku: product.sku,
        name: product.name,
        quantity,
        unitPriceGel,
        stockAfter,
        backordered,
      });
    }
    totalGel = round2(totalGel);

    const replace = input.replaceCustomerDetails === true;
    const customerName = pickDetail(input.customerName, existing?.customerName, replace);
    const customerPhone = pickDetail(input.customerPhone, existing?.customerPhone, replace);
    const deliveryAddress = pickDetail(input.deliveryAddress, existing?.deliveryAddress, replace);

    const updated = await tx.order.update({
      where: { id: order.id },
      data: {
        totalGel,
        customerName,
        customerPhone,
        deliveryAddress,
        evidenceQuote: pickDetail(input.evidenceQuote, order.evidenceQuote, replace),
        notes: pickDetail(input.notes, order.notes, replace),
        rawToolCall: (input.rawToolCall ?? order.rawToolCall ?? null) as never,
        channel: input.channel ?? order.channel,
      },
    });

    // A sale that got booked was not lost after all. Any lost row this conversation is
    // still carrying has to stop counting as walked-away demand the moment the real order
    // exists, or the same camera is reported twice — once in valueBookedGel and once in
    // valueLostGel — and the restock list keeps naming a product that was restocked and
    // sold. It is retired rather than deleted so the near-miss stays auditable, and it is
    // given its own source so it is never mistaken for a lost sale a human dismissed.
    if (input.conversationId) {
      await tx.order.updateMany({
        where: { conversationId: input.conversationId, status: "lost" },
        data: {
          status: "cancelled",
          source: LOST_SUPERSEDED_SOURCE,
          cancelledAt: new Date(),
          notes: `Superseded by order #${updated.orderNumber} — the sale was recovered and booked for real.`,
        },
      });
    }

    const missingDetails = [
      customerName ? null : "name",
      customerPhone ? null : "phone",
      deliveryAddress ? null : "address",
    ].filter((v): v is string => v != null);

    return {
      orderId: updated.id,
      orderNumber: updated.orderNumber,
      status: updated.status,
      updatedExisting: existing != null,
      totalGel,
      lines,
      customerName,
      customerPhone,
      deliveryAddress,
      missingDetails,
    };
  });
}

export type RecordLostSaleInput = {
  items: OrderLineInput[];
  /**
   * Required, unlike on recordOrder: it is the dedupe key. A lost sale with nothing to
   * key on could not be recorded once and only once, which is the whole contract below.
   */
  conversationId: string;
  channel?: string;
  source?: string;
  customerName?: string | null;
  customerPhone?: string | null;
  deliveryAddress?: string | null;
  evidenceQuote?: string | null;
  notes?: string | null;
  rawToolCall?: unknown;
};

export type RecordLostSaleResult = {
  orderId: string;
  orderNumber: number;
  updatedExisting: boolean;
  totalGel: number;
  /** stockQty is what the shelf held when the sale was lost — nothing here moved it. */
  lines: { sku: string; name: string; quantity: number; unitPriceGel: number; stockQty: number }[];
};

/**
 * Record a sale the customer genuinely committed to that the shop could not fulfil.
 *
 * WHY THIS IS AN ORDER ROW AND NOT A LOG LINE: a validated commitment is the most
 * valuable signal this business produces, and until now the only trace of one it could
 * not serve was a console.warn nobody reads (commitmentCheck.ts). Writing it to
 * customer_order at status "lost" puts it in the one table analytics and automations
 * already query, alongside the sales it is the counterfactual of — "what did we turn
 * away, for which sku, with whose phone number" becomes a WHERE clause instead of a grep
 * through a systemd journal.
 *
 * It moves NO stock, by construction: there was nothing to move. That is also why it
 * cannot just be recordOrder with a flag — every path through that function ends in
 * applyStockDelta, and "book it but skip the stock" is a branch straight through the
 * availability check that exists to stop precisely this order being booked. Passing
 * allowBackorder instead would be worse still: that produces a *pending* order at
 * negative stock, the exact failure the check above was added to fix.
 *
 * IDEMPOTENT PER CONVERSATION. The commitment stays in the transcript forever, so the
 * classifier that calls this keeps answering "committed" on every later "thanks" and
 * "when will it arrive?" — correctly. One row per conversation, updated in place, is what
 * stops one lost sale becoming an unbounded row count. Returns null when the conversation
 * already has a live order: a sale that is booked is not lost.
 */
export async function recordLostSale(input: RecordLostSaleInput): Promise<RecordLostSaleResult | null> {
  const { wanted } = normalizeBasket(input.items);
  if (!input.conversationId?.trim()) {
    throw new SalesError("A lost sale needs the conversationId it was lost in.");
  }

  return prisma.$transaction(async (tx) => {
    // Same lock, same key as recordOrder. Whether this sale is lost or booked is decided
    // by reading the conversation's orders, so a concurrent booking must not land between
    // that read and this write — otherwise one customer ends up with both records.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${input.conversationId}))`;

    const catalog = await tx.product.findMany({
      select: { id: true, sku: true, name: true, salePriceGel: true, stockQty: true, isActive: true, kind: true },
    });
    const bySku = new Map(catalog.map((p) => [p.sku.toLowerCase(), p]));

    const target = new Map<string, number>();
    const productById = new Map<string, (typeof catalog)[number]>();
    for (const [sku, quantity] of wanted) {
      const product = bySku.get(sku);
      // Unknown skus are still rejected. A DISCONTINUED one is permitted where recordOrder
      // refuses it, since "customers kept asking for the thing we stopped selling" is the
      // kind of demand this table exists to capture — though no caller exercises that yet:
      // the safety net matches against listActiveProducts, so today it only ever passes
      // active skus.
      if (!product) {
        throw new SalesError(
          `There is no product with sku "${sku}". Valid skus are: ` +
            `${catalog.map((p) => p.sku).join(", ") || "(catalog is empty)"}.`,
        );
      }
      target.set(product.id, quantity);
      productById.set(product.id, product);
    }

    // "pending", to mirror recordOrder's own existing-order lookup exactly. Including
    // "delivered" here would look stricter and be worse: a repeat customer in a thread
    // with a completed past sale could still get a NEW order booked by recordOrder when
    // stock allows, but would silently get nothing recorded when it does not — the lost
    // path refusing what the booked path accepts.
    const live = await tx.order.findFirst({
      where: { conversationId: input.conversationId, status: "pending" },
      select: { id: true },
    });
    if (live) return null;

    // A lost row a human already dealt with must not come straight back. Both gestures the
    // orders page offers count: "Cancel" is a dismissal ("I have seen this, drop it"), and
    // "Delivered" is the operator who restocked and shipped it by hand without ever going
    // through recordOrder — which means nothing superseded it, and without this check the
    // next safety-net pass would file a fresh lost sale for goods already on the doorstep.
    // Either way the operator would otherwise be clearing the same row forever.
    //
    // Matched on LOST_SOURCE, so only a row that WAS a lost sale can mute one. The safety
    // net also books real orders under its own source, and a human cancelling one of those
    // must not silence lost-sale recording for the rest of the thread; a repeat customer
    // whose earlier, unrelated order was delivered stays free to lose a later sale too. A
    // row superseded by a real booking is re-sourced (see recordOrder) for the same reason.
    const alreadyResolved = await tx.order.findFirst({
      where: {
        conversationId: input.conversationId,
        source: LOST_SOURCE,
        status: { in: ["cancelled", "delivered"] },
      },
      select: { id: true },
    });
    if (alreadyResolved) return null;

    const existing = await tx.order.findFirst({
      where: { conversationId: input.conversationId, status: "lost" },
      include: { items: true },
      orderBy: { createdAt: "desc" },
    });

    const order =
      existing ??
      (await tx.order.create({
        data: {
          conversationId: input.conversationId,
          channel: input.channel ?? "messenger",
          source: input.source ?? LOST_SOURCE,
          status: "lost",
          customerName: cleaned(input.customerName),
          customerPhone: cleaned(input.customerPhone),
          deliveryAddress: cleaned(input.deliveryAddress),
          evidenceQuote: cleaned(input.evidenceQuote),
          notes: cleaned(input.notes),
          rawToolCall: (input.rawToolCall ?? null) as never,
          totalGel: 0,
        },
      }));

    // Same rule as a booked order: a line already recorded keeps the price it was quoted
    // at. What the customer was told they would pay is the number worth keeping — it is
    // what makes the lost value comparable to the booked value.
    const quotedPrice = new Map<string, number>();
    for (const item of existing?.items ?? []) {
      quotedPrice.set(item.productId, Number(item.unitPriceGel));
      if (!productById.has(item.productId)) {
        const product = catalog.find((p) => p.id === item.productId);
        if (product) productById.set(item.productId, product);
      }
    }

    // Snapshotted like a booked line: reviving this lost sale once the goods land
    // (setOrderStatus lost -> pending) takes stock by these contents.
    const isBundle = (productId: string) => isBundleKind(productById.get(productId)?.kind);
    const contents = contentsForLines(
      await loadBundleContents(tx, [...target.keys()].filter(isBundle)),
      existing?.items ?? [],
    );

    const lines: RecordLostSaleResult["lines"] = [];
    let totalGel = 0;
    for (const [productId, quantity] of target) {
      const product = productById.get(productId)!;
      const unitPriceGel = quotedPrice.get(productId) ?? Number(product.salePriceGel);
      const bundleContents = isBundle(productId) ? (contents.get(productId) as Prisma.InputJsonValue) : undefined;
      await tx.orderItem.upsert({
        where: { orderId_productId: { orderId: order.id, productId } },
        create: { orderId: order.id, productId, quantity, unitPriceGel, bundleContents },
        update: { quantity, unitPriceGel, bundleContents },
      });
      totalGel += unitPriceGel * quantity;
      lines.push({ sku: product.sku, name: product.name, quantity, unitPriceGel, stockQty: product.stockQty });
    }

    const removed = [...quotedPrice.keys()].filter((productId) => !target.has(productId));
    if (removed.length > 0) {
      await tx.orderItem.deleteMany({ where: { orderId: order.id, productId: { in: removed } } });
    }
    totalGel = round2(totalGel);

    const updated = await tx.order.update({
      where: { id: order.id },
      data: {
        totalGel,
        // Details already captured are never erased by a later pass that happens not to
        // repeat them — the same rule recordOrder follows, for the same reason.
        customerName: cleaned(input.customerName) ?? order.customerName,
        customerPhone: cleaned(input.customerPhone) ?? order.customerPhone,
        deliveryAddress: cleaned(input.deliveryAddress) ?? order.deliveryAddress,
        evidenceQuote: cleaned(input.evidenceQuote) ?? order.evidenceQuote,
        notes: cleaned(input.notes) ?? order.notes,
        rawToolCall: (input.rawToolCall ?? order.rawToolCall ?? null) as never,
        channel: input.channel ?? order.channel,
      },
    });

    return {
      orderId: updated.id,
      orderNumber: updated.orderNumber,
      updatedExisting: existing != null,
      totalGel,
      lines,
    };
  });
}

/**
 * Move an order through its lifecycle, restoring or re-taking stock as the transition
 * requires. Stock is committed while an order is pending or delivered, and free again
 * once it is cancelled — so cancelling puts units back, and un-cancelling takes them
 * out again, without the caller having to reason about it.
 */
export async function setOrderStatus(
  orderId: string,
  status: OrderStatus,
  actor = "dashboard-ui",
  opts: { onlyFrom?: OrderStatus[]; allowLiveShipment?: boolean; at?: Date } = {},
): Promise<{ orderId: string; orderNumber: number; status: string; stockRestored: boolean; skipped?: boolean }> {
  if (!VALID_STATUSES.includes(status)) {
    throw new SalesError(`Status must be one of: ${VALID_STATUSES.join(", ")}.`);
  }

  return prisma.$transaction(async (tx) => {
    // FOR UPDATE, not a plain read: two concurrent status changes on the same order
    // (e.g. a double-clicked "cancel") would otherwise both read the same starting
    // status, both decide stock needs restoring, and both restore it — crediting stock
    // back twice for one cancellation. The second call now blocks here until the first
    // commits, then sees the already-updated status and no-ops via the check below.
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "customer_order" WHERE "id" = ${orderId} FOR UPDATE
    `;
    if (locked.length === 0) throw new SalesError(`No order with id ${orderId}.`);

    const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } });
    if (order.status === status) {
      return { orderId: order.id, orderNumber: order.orderNumber, status, stockRestored: false };
    }
    // The Westore sync only moves an order nobody has closed yet — a compare-and-set, so a
    // repeated run or the owner's own change in between is left alone instead of overridden.
    if (opts.onlyFrom && !opts.onlyFrom.includes(order.status as OrderStatus)) {
      return { orderId: order.id, orderNumber: order.orderNumber, status: order.status, stockRestored: false, skipped: true };
    }
    if ((status === "cancelled" || status === "lost") && !opts.allowLiveShipment) {
      const shipment = await lockingWestoreShipment(tx, order.id);
      if (shipment) throw new SalesError(westoreLockMessage(order.orderNumber, shipment, "cancel"));
    }

    const wasCommitted = STOCK_COMMITTED.has(order.status);
    const nowCommitted = STOCK_COMMITTED.has(status);

    if (wasCommitted !== nowCommitted) {
      // Offer lines hand back (or re-take) the items inside them, never the offer itself —
      // see lib/sales/bundles.ts.
      const kinds = await tx.product.findMany({
        where: { id: { in: order.items.map((item) => item.productId) } },
        select: { id: true, kind: true },
      });
      const bundleIds = new Set(kinds.filter((p) => isBundleKind(p.kind)).map((p) => p.id));
      // Each line hands back what IT took — its own snapshot — not what the offer holds today.
      const contents = contentsForLines(await loadBundleContents(tx, bundleIds), order.items);
      const units = expandToItems(
        new Map(order.items.map((item) => [item.productId, item.quantity])),
        contents,
        (productId) => bundleIds.has(productId),
      );
      for (const [productId, quantity] of units) {
        await applyStockDelta(tx, {
          productId,
          delta: nowCommitted ? -quantity : quantity,
          reason: nowCommitted ? "sale" : "cancel_restore",
          refType: "order",
          refId: order.id,
          actor,
          note: `order #${order.orderNumber}: ${order.status} -> ${status}`,
        });
      }
    }

    const updated = await tx.order.update({
      where: { id: order.id },
      data: {
        status,
        // Westore's own completion time when the sync applies it, so revenue lands on the
        // day the courier collected the cash rather than the day we noticed.
        deliveredAt: status === "delivered" ? (opts.at ?? new Date()) : order.deliveredAt,
        cancelledAt: status === "cancelled" ? (opts.at ?? new Date()) : order.cancelledAt,
      },
    });

    return {
      orderId: updated.id,
      orderNumber: updated.orderNumber,
      status: updated.status,
      stockRestored: wasCommitted && !nowCommitted,
    };
  });
}

/** The bot's own memory of what it has already booked in this conversation. */
export async function getOpenOrderForConversation(conversationId: string) {
  return prisma.order.findFirst({
    where: { conversationId, status: "pending" },
    include: { items: { include: { product: { select: { sku: true, name: true } } } } },
    orderBy: { createdAt: "desc" },
  });
}

/** The counterpart for a sale this conversation committed to but the shop could not fill. */
export async function getLostSaleForConversation(conversationId: string) {
  return prisma.order.findFirst({
    where: { conversationId, status: "lost" },
    include: { items: { include: { product: { select: { sku: true, name: true } } } } },
    orderBy: { createdAt: "desc" },
  });
}

export async function listOrderFormProducts(includeProductIds: string[] = []): Promise<OrderProductPick[]> {
  const rows = await prisma.product.findMany({
    where:
      includeProductIds.length > 0
        ? { OR: [{ isActive: true }, { id: { in: includeProductIds } }] }
        : { isActive: true },
    orderBy: [{ isActive: "desc" }, { name: "asc" }],
    select: {
      id: true,
      sku: true,
      name: true,
      nameKa: true,
      salePriceGel: true,
      stockQty: true,
      isActive: true,
      kind: true,
    },
  });
  // An offer shows how many complete sets can be made, not its own always-0 column, so a
  // phone order for the kit is judged against the same number the bot sees.
  const bundleIds = rows.filter((row) => isBundleKind(row.kind)).map((row) => row.id);
  const contents = await loadBundleContents(prisma, bundleIds);
  const partIds = [...contents.values()].flat().map((part) => part.productId);
  const partStock = new Map(
    (await prisma.product.findMany({ where: { id: { in: partIds } }, select: { id: true, stockQty: true } })).map(
      (p) => [p.id, p.stockQty],
    ),
  );
  return rows.map(({ kind, ...row }) => ({
    ...row,
    salePriceGel: Number(row.salePriceGel),
    stockQty: isBundleKind(kind) ? bundleAvailability(contents.get(row.id) ?? [], partStock) : row.stockQty,
  }));
}

const ORDER_DETAIL_INCLUDE = {
  items: {
    include: { product: { select: { sku: true, name: true, nameKa: true } } },
    orderBy: { product: { name: "asc" as const } },
  },
};

function iso(d: Date | null | undefined): string | null {
  return d ? d.toISOString() : null;
}

type OrderDetailRow = Prisma.OrderGetPayload<{ include: typeof ORDER_DETAIL_INCLUDE }>;

export function toOrderDto(row: OrderDetailRow): OrderDto {
  return {
    id: row.id,
    orderNumber: row.orderNumber,
    conversationId: row.conversationId,
    channel: row.channel,
    source: row.source,
    status: row.status,
    customerName: row.customerName,
    customerPhone: row.customerPhone,
    deliveryAddress: row.deliveryAddress,
    totalGel: Number(row.totalGel),
    notes: row.notes,
    evidenceQuote: row.evidenceQuote,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    deliveredAt: iso(row.deliveredAt),
    cancelledAt: iso(row.cancelledAt),
    items: row.items.map((item) => ({
      id: item.id,
      productId: item.productId,
      sku: item.product.sku,
      name: item.product.name,
      nameKa: item.product.nameKa,
      quantity: item.quantity,
      unitPriceGel: Number(item.unitPriceGel),
    })),
  };
}

export async function getOrder(orderId: string): Promise<OrderDto | null> {
  const row = await prisma.order.findUnique({
    where: { id: orderId },
    include: ORDER_DETAIL_INCLUDE,
  });
  return row ? toOrderDto(row) : null;
}

/**
 * Hard-delete a cancelled or lost order. Pending and delivered rows still hold
 * (or held) stock: cancel first so units return to the shelf, then delete.
 * StockMovement.refId is a loose pointer, so ledger history stays after the row is gone.
 */
export async function deleteOrder(orderId: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<{ id: string; status: string; orderNumber: number }[]>`
      SELECT "id", "status", "orderNumber" FROM "customer_order" WHERE "id" = ${orderId} FOR UPDATE
    `;
    if (locked.length === 0) throw new SalesError(`No order with id ${orderId}.`);
    const status = locked[0].status;
    const shipment = await lockingWestoreShipment(tx, orderId);
    if (shipment) throw new SalesError(westoreLockMessage(locked[0].orderNumber, shipment, "delete"));
    if (status === "pending" || status === "delivered") {
      throw new SalesError(
        "Cancel the order first so its units return to stock, then delete it. Delivered and pending orders cannot be removed.",
      );
    }
    if (status !== "cancelled" && status !== "lost") {
      throw new SalesError(`Cannot delete an order in status "${status}".`);
    }
    await tx.order.delete({ where: { id: orderId } });
  });
}

export type DashboardOrderWrite = {
  items: OrderLineInput[];
  conversationId: string | null;
  channel: string;
  customerName: string | null;
  customerPhone: string | null;
  deliveryAddress: string | null;
  notes: string | null;
  allowBackorder: boolean;
};

export function parseDashboardOrderWrite(body: Record<string, unknown>): DashboardOrderWrite {
  if (!Array.isArray(body.items)) {
    throw new SalesError("items must be an array of { sku, quantity }.");
  }
  const items: OrderLineInput[] = body.items.map((raw) => {
    if (!raw || typeof raw !== "object") {
      throw new SalesError("Each item must be an object with sku and quantity.");
    }
    const item = raw as Record<string, unknown>;
    const parsed: OrderLineInput = {
      sku: typeof item.sku === "string" ? item.sku : "",
      quantity: Number(item.quantity),
    };
    if (item.unitPriceGel !== undefined && item.unitPriceGel !== null && item.unitPriceGel !== "") {
      parsed.unitPriceGel = Number(item.unitPriceGel);
    }
    return parsed;
  });
  // Validate quantities/skus before the transaction so a bad form round-trip is a 400, not a 500.
  normalizeBasket(items);

  const channelRaw = typeof body.channel === "string" ? body.channel.trim() : "phone";
  if (!(ORDER_CHANNELS as readonly string[]).includes(channelRaw)) {
    throw new SalesError(`channel must be one of: ${ORDER_CHANNELS.join(", ")}.`);
  }

  const conversationId =
    typeof body.conversationId === "string" && body.conversationId.trim()
      ? body.conversationId.trim()
      : null;

  return {
    items,
    conversationId,
    channel: channelRaw,
    customerName: cleaned(typeof body.customerName === "string" ? body.customerName : null),
    customerPhone: cleaned(typeof body.customerPhone === "string" ? body.customerPhone : null),
    deliveryAddress: cleaned(typeof body.deliveryAddress === "string" ? body.deliveryAddress : null),
    notes: cleaned(typeof body.notes === "string" ? body.notes : null),
    allowBackorder: body.allowBackorder === true,
  };
}
