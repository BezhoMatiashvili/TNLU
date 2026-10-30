import { compareWestoreIds } from "@/lib/westore/core/matching";

/**
 * What a send attempt did, decided only from what can be proven. Westore's reply to a successful
 * submit_order has never been observed, and a page re-rendered with an alert could as well be a
 * success page, so the reply alone never says "created" and rarely says "failed":
 *
 *  - created: the read-back found our marker on a cabinet order. The only proof an order exists.
 *  - failed_safe: provably nothing was created, so sending again is safe. Before the POST that is
 *    every failure. After it, only when Westore showed a validation error AND our exact lines are
 *    still in the cart (it didn't consume them) AND a read-back that parsed found no marker.
 *  - unknown: anything else after the POST. The order may exist; the sync keeps reading back by
 *    marker, and only the owner can say "not in Westore, allow sending again". Never auto-failed.
 */

/** cabinet/parse.ts's classifySubmitReply kinds; only the kind and Westore's message matter here. */
export type SubmitReplyKind = "redirect" | "form_error" | "form_echo_no_error" | "login" | "json" | "other";
export type SubmitReplyLike = { kind: SubmitReplyKind; message?: string | null };

export type Readback =
  /** Cabinet orders whose comment carries our marker. */
  | { kind: "found"; westoreOrderIds: string[] }
  /**
   * The list parsed (rows or its empty state) and no row carried our marker. Only when the list
   * was complete (listOrders' `complete`) and every candidate's comment was read, with no cap;
   * anything less is "failed".
   */
  | { kind: "none" }
  /** Couldn't tell: layout error, network, lost session. */
  | { kind: "failed"; reason: string };

/** The cart after the submit: exactly our lines, empty, something else, or not read. */
export type CartAfter = "ours" | "empty" | "other" | null;

export type SendOutcome =
  /** `possibleDuplicates`: more cabinet orders with our marker; the lowest id is kept, the owner checks the rest. */
  | { kind: "created"; westoreOrderId: string; possibleDuplicates: string[] }
  | { kind: "failed_safe"; reason: string; message: string }
  | { kind: "unknown"; reason: string; message: string };

const NOTHING_SENT = "Westore-ში არაფერი გაგზავნილა. შეგიძლიათ ხელახლა სცადოთ.";
const MAYBE_SENT = "Westore-ში შეკვეთა შეიძლება შეიქმნა — ავტომატურად ვამოწმებთ. ხელახლა ნუ გააგზავნით.";

export function classifySendOutcome(attempt: {
  /** Whether the submit POST was (or may have been) sent. */
  reachedSubmit: boolean;
  reply: SubmitReplyLike | null;
  readback: Readback | null;
  cartAfter?: CartAfter;
  /** Why the attempt stopped before the POST; ignored once the POST was sent. */
  preSubmitError?: { reason: string; message?: string } | null;
}): SendOutcome {
  const { reachedSubmit, reply, readback } = attempt;
  const ids = readback?.kind === "found" ? [...new Set(readback.westoreOrderIds)].sort(compareWestoreIds) : [];

  // A marker on a cabinet order settles it, whatever else happened: it is the one result that can
  // never lead to a second parcel.
  if (ids.length > 0) return { kind: "created", westoreOrderId: ids[0], possibleDuplicates: ids.slice(1) };

  if (!reachedSubmit) {
    const stop = attempt.preSubmitError;
    return { kind: "failed_safe", reason: stop?.reason ?? "interrupted_before_submit", message: stop?.message ?? NOTHING_SENT };
  }

  // "found" without ids is a broken read-back, not an empty one.
  const readbackClean = readback?.kind === "none";
  if (reply?.kind === "form_error" && attempt.cartAfter === "ours" && readbackClean) {
    const said = reply.message?.trim();
    return { kind: "failed_safe", reason: "refused_by_westore", message: said ? `Westore-მა შეკვეთა არ მიიღო: ${said}` : "Westore-მა შეკვეთა არ მიიღო." };
  }

  let reason: string;
  if (!readbackClean) reason = "readback_failed";
  else if (reply === null) reason = "no_reply";
  else if (reply.kind === "login") reason = "session_lost_at_submit";
  else if (reply.kind === "form_error") reason = "refusal_unconfirmed";
  else reason = "not_found_yet";
  return { kind: "unknown", reason, message: MAYBE_SENT };
}

/**
 * A send whose process died mid-way (its holder's boot is gone): in "precheck" or "cart" nothing
 * was posted, so it can fail; from "submitting" on it may have reached Westore, so it is unknown
 * and the marker read-back settles it. No phase at all, or one this code doesn't know, is unknown
 * too: only a phase that proves nothing was posted makes an order sendable again. So the claim
 * that starts a send sets phase "precheck" in the same write as state "sending".
 */
export function reapDecision(phase: string | null | undefined): "failed" | "unknown" {
  return phase === "precheck" || phase === "cart" ? "failed" : "unknown";
}
