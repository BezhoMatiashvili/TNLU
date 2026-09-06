import { prisma } from "@/lib/db";
import { applyStockDelta } from "@/lib/sales/stock";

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

export type OrderLineInput = { sku: string; quantity: number };

export type RecordOrderInput = {
  items: OrderLineInput[];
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
const VALID_STATUSES = ["pending", "delivered", "cancelled"] as const;
export type OrderStatus = (typeof VALID_STATUSES)[number];

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Empty string and whitespace mean "the bot didn't learn this", not "erase what we knew". */
function cleaned(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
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
  if (!Array.isArray(input.items) || input.items.length === 0) {
    throw new SalesError("An order needs at least one item: [{ sku, quantity }].");
  }

  // Fold duplicate skus in one call ("2 of X" + "1 of X" = 3) before anything touches
  // the DB, so the same product can never appear twice in one basket.
  const wanted = new Map<string, number>();
  for (const item of input.items) {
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
  }

  const actor = input.actor ?? "bot";

  return prisma.$transaction(async (tx) => {
    if (input.conversationId) {
      // Serialize concurrent recordOrder calls for the same conversation. The race this
      // closes can't be fixed with a row lock on the order itself: the dangerous case is
      // exactly the one where no pending order exists yet, so there is nothing to lock —
      // two concurrent calls would both see "no existing order" and both insert one,
      // double-decrementing stock for a single customer message. This advisory lock is
      // keyed by conversationId, held for the transaction, and released automatically at
      // commit or rollback.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${input.conversationId}))`;
    }

    const catalog = await tx.product.findMany({
      select: { id: true, sku: true, name: true, salePriceGel: true, stockQty: true, isActive: true },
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

    const existing = input.conversationId
      ? await tx.order.findFirst({
          where: { conversationId: input.conversationId, status: "pending" },
          include: { items: true },
          orderBy: { createdAt: "desc" },
        })
      : null;

    const previous = new Map<string, { quantity: number; unitPriceGel: number }>();
    for (const item of existing?.items ?? []) {
      previous.set(item.productId, { quantity: item.quantity, unitPriceGel: Number(item.unitPriceGel) });
      if (!productById.has(item.productId)) {
        const product = catalog.find((p) => p.id === item.productId);
        if (product) productById.set(item.productId, product);
      }
    }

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
      for (const productId of new Set([...target.keys(), ...previous.keys()])) {
        const difference = (target.get(productId) ?? 0) - (previous.get(productId)?.quantity ?? 0);
        if (difference <= 0) continue;
        const product = productById.get(productId)!;
        if (product.stockQty < difference) {
          throw new SalesError(
            `"${product.name}" (${product.sku}) is out of stock — ${Math.max(product.stockQty, 0)} ` +
              `available, ${difference} needed. Do NOT record this order and do NOT promise the ` +
              "product. Tell the customer honestly that it is not available right now.",
          );
        }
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

    for (const productId of new Set([...target.keys(), ...previous.keys()])) {
      const targetQty = target.get(productId) ?? 0;
      const previousQty = previous.get(productId)?.quantity ?? 0;
      const difference = targetQty - previousQty;
      if (difference === 0) continue;

      const moved = await applyStockDelta(tx, {
        productId,
        // More units ordered than before -> that many leave the shelf. Fewer (or the
        // line removed entirely) -> they come back.
        delta: -difference,
        reason: difference > 0 ? "sale" : "cancel_restore",
        refType: "order",
        refId: order.id,
        actor,
        note:
          difference > 0
            ? `order #${order.orderNumber}: ${previousQty} -> ${targetQty}`
            : `order #${order.orderNumber}: reduced ${previousQty} -> ${targetQty}`,
      });
      stockAfterByProduct.set(productId, moved.stockQty);
    }

    for (const [productId, quantity] of target) {
      const product = productById.get(productId)!;
      // An existing line keeps the price it was quoted at; only a newly added line
      // takes today's catalog price. A price change must not rewrite what someone was
      // already promised mid-conversation.
      const unitPriceGel = previous.get(productId)?.unitPriceGel ?? Number(product.salePriceGel);
      await tx.orderItem.upsert({
        where: { orderId_productId: { orderId: order.id, productId } },
        create: { orderId: order.id, productId, quantity, unitPriceGel },
        update: { quantity, unitPriceGel },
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
      const unitPriceGel = previous.get(productId)?.unitPriceGel ?? Number(product.salePriceGel);
      const stockAfter = stockAfterByProduct.get(productId) ?? product.stockQty;
      totalGel += unitPriceGel * quantity;
      lines.push({
        sku: product.sku,
        name: product.name,
        quantity,
        unitPriceGel,
        stockAfter,
        backordered: stockAfter < 0,
      });
    }
    totalGel = round2(totalGel);

    const customerName = cleaned(input.customerName) ?? existing?.customerName ?? null;
    const customerPhone = cleaned(input.customerPhone) ?? existing?.customerPhone ?? null;
    const deliveryAddress = cleaned(input.deliveryAddress) ?? existing?.deliveryAddress ?? null;

    const updated = await tx.order.update({
      where: { id: order.id },
      data: {
        totalGel,
        // Details already captured are never erased by a later call that happens not to
        // repeat them — the bot re-states the basket, not the whole customer record.
        customerName,
        customerPhone,
        deliveryAddress,
        evidenceQuote: cleaned(input.evidenceQuote) ?? order.evidenceQuote,
        notes: cleaned(input.notes) ?? order.notes,
        rawToolCall: (input.rawToolCall ?? order.rawToolCall ?? null) as never,
        channel: input.channel ?? order.channel,
      },
    });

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
): Promise<{ orderId: string; orderNumber: number; status: string; stockRestored: boolean }> {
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

    const wasCommitted = STOCK_COMMITTED.has(order.status);
    const nowCommitted = STOCK_COMMITTED.has(status);

    if (wasCommitted !== nowCommitted) {
      for (const item of order.items) {
        await applyStockDelta(tx, {
          productId: item.productId,
          delta: nowCommitted ? -item.quantity : item.quantity,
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
        deliveredAt: status === "delivered" ? new Date() : order.deliveredAt,
        cancelledAt: status === "cancelled" ? new Date() : order.cancelledAt,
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
