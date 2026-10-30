import { samePhone } from "@/lib/westore/core/phone";

/**
 * Telling which Westore order is ours. The cabinet's list has no field of ours, so every send puts
 * "TNLU #<orderNumber>" first in the order comment, and that marker is the only thing allowed to
 * decide a link by itself. Phone and COD are evidence for the owner to weigh, never proof: a repeat
 * customer has the same phone and often the same 250 ₾.
 *
 * Time windows are whole Tbilisi days with a day of slack, never a time-of-day bound: the cabinet
 * lists Tbilisi wall-clock times, and a few hours of offset in either direction must not hide our
 * own order from the read-back.
 */

/** The fields matching needs from a cabinet list row (cabinet/parse.ts's WestoreOrderRow has more). */
export type OrderRowLike = {
  westoreOrderId: string;
  createdAt: Date;
  statusId: number | null;
  /** As the list shows it; masked or missing numbers simply never match. */
  phoneDigits: string | null;
  codGel: number | null;
};

/** Cancelled or returned at Westore: nothing more will be delivered for it. */
const DEAD_STATUSES = new Set([3, 5]);
const isDead = (row: OrderRowLike) => row.statusId != null && DEAD_STATUSES.has(row.statusId);
/** Still moving at Westore: new, processing, packed, pricing, awaiting return. */
const LIVE_STATUSES = new Set([1, 2, 4, 7, 8]);

// Georgia keeps UTC+4 all year (no DST since 2005), so a fixed offset is exact.
const TBILISI_OFFSET_MS = 4 * 3_600_000;
const DAY_MS = 86_400_000;

export function markerFor(orderNumber: number): string {
  return `TNLU #${orderNumber}`;
}

/** Every TNLU order number a comment names: "TNLU #151 · ადგილი: ხულო" → [151]. */
export function markersIn(comment: string | null | undefined): number[] {
  if (!comment) return [];
  const found = new Set<number>();
  for (const match of comment.matchAll(/TNLU\s*#\s*(\d+)/gi)) found.add(Number(match[1]));
  return [...found];
}

/** Whether the comment names this order; "TNLU #1510" does not name #151. */
export function hasMarker(comment: string | null | undefined, orderNumber: number): boolean {
  return markersIn(comment).includes(orderNumber);
}

/** 00:00 Tbilisi time on the day before `at`'s Tbilisi day: where every search window starts. */
export function searchWindowStart(at: Date): Date {
  const tbilisiMidnight = Math.floor((at.getTime() + TBILISI_OFFSET_MS) / DAY_MS) * DAY_MS - TBILISI_OFFSET_MS;
  return new Date(tbilisiMidnight - DAY_MS);
}

/** The same window as the cabinet's date_from filter (a Tbilisi date, "YYYY-MM-DD"). */
export function searchDateFrom(at: Date): string {
  return new Date(searchWindowStart(at).getTime() + TBILISI_OFFSET_MS).toISOString().slice(0, 10);
}

function sameMoney(a: number | null | undefined, b: number | null | undefined): boolean {
  return a != null && b != null && Math.round(a * 100) === Math.round(b * 100);
}

/** Numeric order for Westore ids ("9999" before "18224"); falls back to text for anything else. */
export function compareWestoreIds(a: string, b: string): number {
  if (/^\d+$/.test(a) && /^\d+$/.test(b) && a.length !== b.length) return a.length - b.length;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Newest first, then the higher id: what was created a moment ago comes before older orders. */
function newestFirst(a: OrderRowLike, b: OrderRowLike): number {
  return b.createdAt.getTime() - a.createdAt.getTime() || compareWestoreIds(b.westoreOrderId, a.westoreOrderId);
}

export type DupCandidate<R extends OrderRowLike = OrderRowLike> = {
  row: R;
  /**
   * marker: the comment names this order and the phone agrees, so it IS this order: link it,
   * send nothing. candidate: it might be this order; the owner decides "same order" or "send anyway".
   */
  kind: "marker" | "candidate";
  /** TNLU numbers its comment names; null when the comment hasn't been read. */
  markers: number[] | null;
  samePhone: boolean;
  sameCod: boolean;
};

/**
 * The pre-send duplicate guard: Westore orders that may already be this sale (the owner made it
 * by hand, or an earlier attempt went through). Rows another shipment has claimed, and rows from
 * before the order's search window, are never this sale.
 *
 * - "marker": the comment names THIS order and no other, and the phone agrees (markerLinkPairs'
 *   rule). Status 6 counts (the order was delivered already); 3/5 don't: an earlier attempt that
 *   Westore cancelled must not swallow a new send, and linking it would make the sync cancel the
 *   order here.
 * - "candidate": same phone, still live or of unknown status, and no other order's marker; or our
 *   marker on a different phone (order numbers have been reused across databases), or next to
 *   another order's marker. Status 6 is left out, so a returning customer's last delivery is never
 *   mistaken for this one.
 *
 * A row whose comment wasn't read can't be proven to belong elsewhere, so it stays a candidate.
 */
export function duplicateCandidates<R extends OrderRowLike>(
  rows: R[],
  order: { orderNumber: number; phone: string | null; codGel: number | null; createdAt: Date },
  claimed: ReadonlySet<string>,
  comments: ReadonlyMap<string, string | null>,
): DupCandidate<R>[] {
  const windowStart = searchWindowStart(order.createdAt).getTime();
  const result: DupCandidate<R>[] = [];
  for (const row of rows) {
    if (claimed.has(row.westoreOrderId) || row.createdAt.getTime() < windowStart) continue;
    const markers = comments.has(row.westoreOrderId) ? markersIn(comments.get(row.westoreOrderId)) : null;
    const phoneMatch = samePhone(row.phoneDigits, order.phone);
    const evidence = { row, markers, samePhone: phoneMatch, sameCod: sameMoney(row.codGel, order.codGel) };

    if (markers?.includes(order.orderNumber)) {
      if (isDead(row)) continue;
      result.push({ ...evidence, kind: phoneMatch && markers.length === 1 ? "marker" : "candidate" });
      continue;
    }
    if (markers && markers.length > 0) continue; // names another TNLU order
    if (phoneMatch && !isDead(row) && row.statusId !== 6) {
      result.push({ ...evidence, kind: "candidate" });
    }
  }
  return result.sort(
    (a, b) =>
      Number(b.kind === "marker") - Number(a.kind === "marker") ||
      Number(b.sameCod) - Number(a.sameCod) ||
      newestFirst(a.row, b.row),
  );
}

/**
 * Rows to open (view-order) when looking for an order just sent: everything unclaimed in the
 * window, whatever its phone or COD, because only the marker decides. Phone and COD only put the
 * likeliest rows first; a caller may report "none" only after reading every one of them.
 *
 * Cancelled and returned rows (3/5) are left out: a fresh order isn't one of them, but an earlier
 * attempt that Westore cancelled carries the same marker and a lower id, and linking it would make
 * the sync cancel the sale here while the new parcel ships. An unknown status (null) is kept.
 *
 * `claimed` must also hold the rows the owner passed over with "send anyway": one whose comment
 * names this order next to another (a duplicate-guard candidate) would otherwise win on its lower id.
 */
export function readbackCandidates<R extends OrderRowLike>(
  rows: R[],
  send: { phone: string | null; sendStartedAt: Date; codGel?: number | null },
  claimed: ReadonlySet<string>,
): R[] {
  const windowStart = searchWindowStart(send.sendStartedAt).getTime();
  const rank = (row: R) =>
    (samePhone(row.phoneDigits, send.phone) ? 2 : 0) + (sameMoney(row.codGel, send.codGel) ? 1 : 0);
  return rows
    .filter((row) => !claimed.has(row.westoreOrderId) && !isDead(row) && row.createdAt.getTime() >= windowStart)
    .sort((a, b) => rank(b) - rank(a) || newestFirst(a, b));
}

/**
 * Cabinet orders the sync may link by itself: the comment names exactly one pending TNLU order,
 * the phone agrees, and nothing else claims either side. Cancelled or returned rows (3/5) are left
 * to the owner, since linking one would cancel the order here.
 */
export function markerLinkPairs<R extends OrderRowLike>(
  rows: R[],
  comments: ReadonlyMap<string, string | null>,
  pendingOrders: { id: string; orderNumber: number; phone: string | null }[],
  claimed: ReadonlySet<string>,
): { westoreOrderId: string; orderId: string; orderNumber: number }[] {
  const byNumber = new Map(pendingOrders.map((o) => [o.orderNumber, o]));
  const pairs: { westoreOrderId: string; orderId: string; orderNumber: number }[] = [];
  for (const row of rows) {
    if (claimed.has(row.westoreOrderId) || isDead(row)) continue;
    const markers = markersIn(comments.get(row.westoreOrderId));
    if (markers.length !== 1) continue;
    const order = byNumber.get(markers[0]);
    if (order && samePhone(row.phoneDigits, order.phone)) {
      pairs.push({ westoreOrderId: row.westoreOrderId, orderId: order.id, orderNumber: order.orderNumber });
    }
  }
  // Two cabinet orders naming one sale is a possible duplicate, not a link: the owner decides.
  const perOrder = new Map<string, number>();
  for (const p of pairs) perOrder.set(p.orderId, (perOrder.get(p.orderId) ?? 0) + 1);
  return pairs
    .filter((p) => perOrder.get(p.orderId) === 1)
    .sort((a, b) => compareWestoreIds(a.westoreOrderId, b.westoreOrderId));
}

/**
 * Orders made by hand in the cabinet that look like a pending TNLU order: same phone, same COD as
 * the order total, made at most a week after the order (and not more than a day before it, which
 * is only clock slack), still live at Westore, and the match unique in both directions. These are
 * one-tap SUGGESTIONS for the owner, never links: phone + COD feeds automatic cancel and restock,
 * so it isn't proof enough.
 *
 * Rows whose comment names a TNLU order are left to markerLinkPairs (or belong to another order).
 */
export function suggestLinkPairs<R extends OrderRowLike>(
  rows: R[],
  pendingOrders: { id: string; phone: string | null; totalGel: number; createdAt: Date }[],
  claimed: ReadonlySet<string>,
  comments?: ReadonlyMap<string, string | null>,
): { westoreOrderId: string; orderId: string }[] {
  type Pending = (typeof pendingOrders)[number];
  const eligible = rows.filter(
    (row) =>
      !claimed.has(row.westoreOrderId) &&
      row.statusId != null &&
      LIVE_STATUSES.has(row.statusId) &&
      markersIn(comments?.get(row.westoreOrderId)).length === 0,
  );
  const matches = (row: R, order: Pending) => {
    const at = row.createdAt.getTime();
    const orderAt = order.createdAt.getTime();
    return (
      samePhone(row.phoneDigits, order.phone) &&
      sameMoney(row.codGel, order.totalGel) &&
      orderAt >= at - 7 * DAY_MS &&
      orderAt <= at + DAY_MS
    );
  };

  const pairs: { westoreOrderId: string; orderId: string }[] = [];
  for (const row of eligible) {
    const orders = pendingOrders.filter((o) => matches(row, o));
    if (orders.length !== 1) continue;
    const rowsForOrder = eligible.filter((r) => matches(r, orders[0]));
    if (rowsForOrder.length !== 1) continue;
    pairs.push({ westoreOrderId: row.westoreOrderId, orderId: orders[0].id });
  }
  return pairs.sort((a, b) => compareWestoreIds(a.westoreOrderId, b.westoreOrderId));
}
