import type { Prisma } from "@prisma/client";

/**
 * Why stock moved. Plain strings, not a Prisma enum, matching this schema's
 * convention everywhere else — a new workstream can introduce a reason without a
 * migration.
 *
 * - "sale"           bot or dashboard booked an order (negative)
 * - "cancel_restore" a booked order was cancelled and its units came back (positive)
 * - "purchase"       goods received from a supplier (positive) — purchasing module
 * - "adjustment"     manual correction: breakage, theft, miscount (either sign)
 * - "initial_count"  first physical count of a product (either sign)
 */
export type StockReason = "sale" | "cancel_restore" | "purchase" | "adjustment" | "initial_count";

export type StockDeltaInput = {
  productId: string;
  /** Signed: negative leaves stock, positive arrives. Never zero. */
  delta: number;
  reason: StockReason;
  /** 'order' | 'purchase_order' | null — see StockMovement in schema.prisma. */
  refType?: string | null;
  refId?: string | null;
  actor?: string;
  note?: string | null;
};

export type StockAfter = { id: string; sku: string; name: string; stockQty: number };

/**
 * The ONLY sanctioned way stock is allowed to change, anywhere in this app.
 *
 * Callers MUST pass a transaction client, so the running total and its ledger row
 * can never be written apart: a bare `prisma.product.update({ stockQty })` moves the
 * number while leaving no record of why, and from then on SUM(delta) no longer
 * reconciles with stockQty and nobody can tell which of the two is lying.
 *
 * Stock is allowed to go NEGATIVE. That is a deliberate call for a cash-on-delivery
 * business whose real inventory count is only now being entered: a negative number is
 * a visible backorder the owner can act on, whereas refusing the booking would mean a
 * bot turning away a real paying customer over a count that may simply not be typed in
 * yet. The bot is told separately (see lib/sales/catalog.ts) not to *promise*
 * availability it does not have.
 */
export async function applyStockDelta(
  tx: Prisma.TransactionClient,
  input: StockDeltaInput,
): Promise<StockAfter> {
  if (!Number.isInteger(input.delta)) {
    throw new Error(`stock delta must be a whole number, got ${input.delta}`);
  }
  if (input.delta === 0) {
    throw new Error("stock delta must not be zero — a no-op movement is a bug, not a record");
  }

  // The atomic increment is what makes this race-safe: two concurrent sales each
  // apply their own delta to whatever the row holds at that moment, and the row lock
  // Postgres takes for the UPDATE means the returned stockQty is this movement's true
  // balanceAfter — not a value read before someone else's write.
  const product = await tx.product.update({
    where: { id: input.productId },
    data: { stockQty: { increment: input.delta } },
    select: { id: true, sku: true, name: true, stockQty: true },
  });

  await tx.stockMovement.create({
    data: {
      productId: product.id,
      delta: input.delta,
      reason: input.reason,
      refType: input.refType ?? null,
      refId: input.refId ?? null,
      actor: input.actor ?? "bot",
      note: input.note ?? null,
      balanceAfter: product.stockQty,
    },
  });

  return product;
}

/**
 * Set a product's stock to an absolute number — the "I have just counted the shelf"
 * operation behind the inventory page, as opposed to applyStockDelta's "this much
 * moved". Records the difference as a movement so the count is auditable like
 * everything else.
 */
export async function setStockCount(
  tx: Prisma.TransactionClient,
  input: { productId: string; newQty: number; actor?: string; note?: string | null; reason?: StockReason },
): Promise<StockAfter> {
  if (!Number.isInteger(input.newQty)) {
    throw new Error(`stock count must be a whole number, got ${input.newQty}`);
  }

  // FOR UPDATE, not a plain read: the delta is derived from the current value, so the
  // row has to stay still between reading it and writing the movement. Without the
  // lock, a sale landing in between would be silently overwritten by this count.
  const locked = await tx.$queryRaw<{ stockQty: number }[]>`
    SELECT "stockQty" FROM "product" WHERE "id" = ${input.productId} FOR UPDATE
  `;
  if (locked.length === 0) {
    throw new Error(`no product with id ${input.productId}`);
  }

  const delta = input.newQty - locked[0].stockQty;
  if (delta === 0) {
    const unchanged = await tx.product.findUniqueOrThrow({
      where: { id: input.productId },
      select: { id: true, sku: true, name: true, stockQty: true },
    });
    return unchanged;
  }

  return applyStockDelta(tx, {
    productId: input.productId,
    delta,
    reason: input.reason ?? "adjustment",
    actor: input.actor ?? "dashboard-ui",
    note: input.note ?? `counted ${input.newQty} (was ${locked[0].stockQty})`,
  });
}
