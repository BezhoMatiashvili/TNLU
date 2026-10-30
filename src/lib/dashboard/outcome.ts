import type { IsTest, TestCandidate } from "./filters";

/**
 * The one order classifier every Home widget (and the verify script, and any future MCP
 * read) goes through, so no two numbers on the page can disagree about what an order is.
 *
 * Rules run in this order; the first match wins (design §2.3):
 *   1. source analysis-backfill   -> excluded (backfill): history inferred from chats, not sales
 *   2. a test order or chat        -> excluded (test)
 *   3. source bot-safety-net-booked -> recovered: a lost sale that was booked after all; the
 *      booked order is its own row, so counting this one too would double it
 *   4. status lost                 -> lost (open)
 *   5. cancelled + bot-safety-net-lost -> lost (dismissed by a human: still lost demand)
 *   6. cancelled                   -> cancelled (a customer cancellation)
 *   7. pending                     -> pending (booked, no cash yet)
 *   8. delivered                   -> delivered (booked, and the only status that is cash)
 *   9. anything else               -> excluded (unknown_status), surfaced as a diagnostic
 *
 * Money is an ALLOWLIST (lib/sales/orders.ts: "or a lost sale silently becomes revenue"):
 * booked = {pending, delivered}; cash = delivered, dated by deliveredAt. Never "not cancelled".
 */

export const BACKFILL_SOURCE = "analysis-backfill";
export const LOST_SOURCE = "bot-safety-net-lost";
export const RECOVERED_SOURCE = "bot-safety-net-booked";

export const ORDER_OUTCOMES = ["pending", "delivered", "cancelled", "lost", "recovered", "excluded"] as const;
export type OrderOutcome = (typeof ORDER_OUTCOMES)[number];
export type ExclusionReason = "backfill" | "test" | "unknown_status" | null;
export type OrderClass = { outcome: OrderOutcome; reason: ExclusionReason; dismissedLost: boolean };

export type ClassifiableOrder = TestCandidate & { status: string; source: string };

const counted = (outcome: OrderOutcome): OrderClass => ({ outcome, reason: null, dismissedLost: false });
const excluded = (reason: NonNullable<ExclusionReason>): OrderClass => ({
  outcome: "excluded",
  reason,
  dismissedLost: false,
});

export function classifyOrder(order: ClassifiableOrder, isTest: IsTest): OrderClass {
  if (order.source === BACKFILL_SOURCE) return excluded("backfill");
  if (isTest(order)) return excluded("test");
  if (order.source === RECOVERED_SOURCE) return counted("recovered");
  switch (order.status) {
    case "lost":
      return counted("lost");
    case "cancelled":
      return order.source === LOST_SOURCE ? { outcome: "lost", reason: null, dismissedLost: true } : counted("cancelled");
    case "pending":
      return counted("pending");
    case "delivered":
      return counted("delivered");
    default:
      return excluded("unknown_status");
  }
}

/** Booked = the customer committed and the goods left the shelf: pending or delivered. */
export function isBooked(outcome: OrderOutcome): boolean {
  return outcome === "pending" || outcome === "delivered";
}

/** Cash = delivered (the courier collected). The only outcome revenue and profit count. */
export function isCash(outcome: OrderOutcome): boolean {
  return outcome === "delivered";
}

/**
 * When a delivered order became cash: deliveredAt, else updatedAt with a flag for the
 * footnote. Filter on the outcome FIRST — deliveredAt is never cleared, so a delivered
 * order later cancelled still carries one.
 */
export function cashDateOf(order: { deliveredAt: Date | null; updatedAt: Date }): { at: Date; fromUpdatedAt: boolean } {
  return order.deliveredAt ? { at: order.deliveredAt, fromUpdatedAt: false } : { at: order.updatedAt, fromUpdatedAt: true };
}

/** Footnote counts: how many rows each exclusion rule removed. */
export function exclusionCounts(classes: Iterable<OrderClass>): Record<NonNullable<ExclusionReason>, number> {
  const counts = { backfill: 0, test: 0, unknown_status: 0 };
  for (const c of classes) if (c.reason) counts[c.reason] += 1;
  return counts;
}

/**
 * The earliest createdAt among real orders (not backfill, not test) — the data-driven
 * default for the tracking start when the AppSetting is absent. Null with no real orders.
 */
export function earliestTrackedOrderAt(
  orders: Iterable<ClassifiableOrder & { createdAt: Date }>,
  isTest: IsTest,
): Date | null {
  let earliest: Date | null = null;
  for (const order of orders) {
    if (order.source === BACKFILL_SOURCE || isTest(order)) continue;
    if (!earliest || order.createdAt.getTime() < earliest.getTime()) earliest = order.createdAt;
  }
  return earliest;
}
