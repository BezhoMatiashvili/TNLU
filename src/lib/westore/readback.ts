import { isCabinetError } from "@/lib/westore/cabinet/http";
import type { OrdersFilter } from "@/lib/westore/cabinet/actions";
import type { OrdersListPage, WestoreOrderDetail, WestoreOrderRow } from "@/lib/westore/cabinet/parse";
import {
  duplicateCandidates,
  hasMarker,
  readbackCandidates,
  searchDateFrom,
  searchWindowStart,
  type DupCandidate,
} from "@/lib/westore/core/matching";
import type { Readback } from "@/lib/westore/core/outcome";

/**
 * Finding TNLU's own orders in the Westore cabinet. Westore's reply to submit_order proves
 * nothing, so an order counts as created only when a cabinet order's comment carries our marker
 * ("TNLU #151"), read from its own page. The same machinery guards against sending an order the
 * owner already made by hand.
 *
 * Both fail closed. "Nothing there" is only said when the order list was complete (no further
 * pages) and every candidate's comment was actually read; a page that wouldn't load or parse
 * makes the answer "couldn't tell", never "absent", because "absent" is what lets a parcel go out.
 */

/**
 * Where a shipment's payload keeps the Westore orders the owner passed over with "send anyway".
 * Every read-back for that shipment (the send's own, the sync's resolver) must count them as
 * claimed, or one carrying this order's marker next to another's could pass for the order sent.
 */
export const PASSED_OVER_KEY = "passedOverWestoreIds";

export function passedOverIds(payload: unknown): string[] {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return [];
  const ids = (payload as Record<string, unknown>)[PASSED_OVER_KEY];
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string" && /^\d+$/.test(id)) : [];
}

/** The two cabinet reads used here (cabinet/actions.ts, bound to a session). */
export type ReadbackOps = {
  listOrders(filter: OrdersFilter): Promise<OrdersListPage & { complete: boolean }>;
  viewOrder(westoreOrderId: string): Promise<WestoreOrderDetail>;
};

/** Which order to look for. Needs no send in progress: the sync's resolver uses it for unknown rows too. */
export type ReadbackTarget = {
  orderNumber: number;
  /** The phone sent (9 digits): the cabinet search matches the full number. */
  phone: string | null;
  /** When the send started (or, for an old row, when the order was made): the window opens the Tbilisi day before. */
  since: Date;
  /** Only ranks candidates; the marker decides. */
  codGel?: number | null;
};

/** A found order's status as its page showed it, so a link starts with the right label. */
export type FoundStatus = { statusId: number | null; statusLabel: string; statusAt: Date | null };

export type ReadbackResult = Readback & {
  /** Westore orders whose page was read. */
  viewed: string[];
  /** Candidates whose page couldn't be parsed (each one alone, so one odd page stops nothing else). */
  unreadable: string[];
  /** For each found order. */
  status: Record<string, FoundStatus>;
};

const isLayoutError = (err: unknown) => err instanceof Error && err.name === "CabinetLayoutError";

/** A short code for why a read failed; never page content. */
export function readFailure(err: unknown): string {
  if (isLayoutError(err)) return "layout";
  if (isCabinetError(err)) return `cabinet_${(err as { kind: string }).kind}`;
  return "error";
}

/**
 * Cabinet orders carrying `target`'s marker, among those listed for its phone since the day
 * before `since`. `claimed` holds Westore ids that belong elsewhere: other shipments' orders,
 * orders unlinked from this one, and those the owner passed over with "send anyway".
 */
export async function readBackByMarker(
  ops: ReadbackOps,
  target: ReadbackTarget,
  claimed: ReadonlySet<string>,
): Promise<ReadbackResult> {
  const viewed: string[] = [];
  const unreadable: string[] = [];
  const status: Record<string, FoundStatus> = {};
  if (!target.phone) return { kind: "failed", reason: "no_phone", viewed, unreadable, status };

  let page: OrdersListPage & { complete: boolean };
  try {
    page = await ops.listOrders({ q: target.phone, dateFrom: searchDateFrom(target.since), perPage: 250 });
  } catch (err) {
    return { kind: "failed", reason: `list_${readFailure(err)}`, viewed, unreadable, status };
  }

  const rows = page.result.kind === "rows" ? page.result.rows : [];
  const candidates = readbackCandidates(rows, { phone: target.phone, sendStartedAt: target.since, codGel: target.codGel ?? null }, claimed);
  const found: string[] = [];
  let aborted: string | null = null;
  for (const row of candidates) {
    try {
      const detail = await ops.viewOrder(row.westoreOrderId);
      viewed.push(row.westoreOrderId);
      if (hasMarker(detail.comment, target.orderNumber)) {
        found.push(row.westoreOrderId);
        status[row.westoreOrderId] = { statusId: detail.statusId, statusLabel: detail.statusLabel, statusAt: detail.history.at(-1)?.at ?? null };
      }
    } catch (err) {
      if (isLayoutError(err)) {
        unreadable.push(row.westoreOrderId);
        continue;
      }
      // Network or session: the rest can't be read either.
      aborted = `view_${readFailure(err)}`;
      break;
    }
  }

  // A marker is proof whatever else failed; "none" needs every candidate read off a complete list.
  if (found.length > 0) return { kind: "found", westoreOrderIds: found, viewed, unreadable, status };
  if (aborted) return { kind: "failed", reason: aborted, viewed, unreadable, status };
  if (!page.complete) return { kind: "failed", reason: "list_incomplete", viewed, unreadable, status };
  if (unreadable.length > 0) return { kind: "failed", reason: "order_page_unreadable", viewed, unreadable, status };
  return { kind: "none", viewed, unreadable, status };
}

export type DuplicateSearch = {
  /** False when the search can't vouch for having seen everything: a send must not go on that. */
  checked: boolean;
  reason: string | null;
  candidates: DupCandidate<WestoreOrderRow>[];
};

/**
 * The pre-send guard: cabinet orders for this customer's phone, made since the day before the
 * TNLU order, that may already be this sale (core/matching.ts duplicateCandidates). Every live
 * unclaimed row's comment is read, so our marker is recognized even on an order made by hand.
 */
export async function findDuplicates(
  ops: ReadbackOps,
  order: { orderNumber: number; phone: string | null; codGel: number | null; createdAt: Date },
  claimed: ReadonlySet<string>,
): Promise<DuplicateSearch> {
  if (!order.phone) return { checked: false, reason: "no_phone", candidates: [] };
  let page: OrdersListPage & { complete: boolean };
  try {
    page = await ops.listOrders({ q: order.phone, dateFrom: searchDateFrom(order.createdAt), perPage: 250 });
  } catch (err) {
    return { checked: false, reason: `list_${readFailure(err)}`, candidates: [] };
  }
  const rows = page.result.kind === "rows" ? page.result.rows : [];
  const windowStart = searchWindowStart(order.createdAt).getTime();
  const comments = new Map<string, string | null>();
  let reason: string | null = page.complete ? null : "list_incomplete";
  for (const row of rows) {
    // Cancelled/returned rows and rows before the window never count, so their pages aren't read.
    const dead = row.statusId === 3 || row.statusId === 5;
    if (dead || claimed.has(row.westoreOrderId) || row.createdAt.getTime() < windowStart) continue;
    try {
      comments.set(row.westoreOrderId, (await ops.viewOrder(row.westoreOrderId)).comment);
    } catch (err) {
      // Left unread: duplicateCandidates keeps such a row as a candidate for the owner to judge.
      reason ??= `view_${readFailure(err)}`;
      if (!isLayoutError(err)) break;
    }
  }
  return {
    checked: reason === null,
    reason,
    candidates: duplicateCandidates(rows, order, claimed, comments),
  };
}
