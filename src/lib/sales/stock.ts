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
 * This function still permits a NEGATIVE result, because a manual correction or a
 * deliberate human-taken backorder has to be expressible in the ledger. It is no longer
 * something the bot can cause: recordOrder refuses to book more units than are on the
 * shelf unless it is passed allowBackorder, and the bot never passes it. That rule was
 * added after the alternative was tried and failed in front of a real customer — order
 * #23 (06 Sep) was booked at stock 0 while the same reply told the customer it could not
 * be confirmed, leaving a phantom order nobody would ever ship and a stock count of -1.
 * A lost sale is recoverable; a sale the customer does not know they made is not.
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
  const { kind, ...product } = await tx.product.update({
    where: { id: input.productId },
    data: { stockQty: { increment: input.delta } },
    select: { id: true, sku: true, name: true, stockQty: true, kind: true },
  });

  // A bundle (offer) holds no stock of its own — its contents do (lib/sales/bundles.ts).
  // Every stock writer funnels through here (sales, receiving, shelf counts, the MCP
  // adjust_stock tool), so this one check is what keeps a count from ever being parked on
  // an offer, where it would sell units the shelf does not have. Throwing rolls the
  // increment above back with the caller's transaction.
  if (kind === "bundle") {
    throw new Error(
      `"${product.name}" (${product.sku}) is an offer — it has no stock of its own. Adjust the stock of the items it contains instead.`,
    );
  }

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
  const locked = await tx.$queryRaw<{ stockQty: number; kind: string; name: string }[]>`
    SELECT "stockQty", "kind", "name" FROM "product" WHERE "id" = ${input.productId} FOR UPDATE
  `;
  if (locked.length === 0) {
    throw new Error(`no product with id ${input.productId}`);
  }
  // Checked here as well as in applyStockDelta: counting an offer to its current 0 would
  // otherwise "succeed" as a no-op below and look like the count was accepted.
  if (locked[0].kind === "bundle") {
    throw new Error(`"${locked[0].name}" is an offer — it has no stock of its own. Count the items it contains instead.`);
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
