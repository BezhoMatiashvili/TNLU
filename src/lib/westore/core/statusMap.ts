/**
 * Westore's order statuses: the one table the sync, the order card and the Home dashboard all read,
 * so "where is the parcel" can't mean two different things on two screens.
 *
 * Ids and labels are the cabinet's own: the dashboard's status filter lists exactly these eight
 * (2026-10-30). The list rows show only the label, so statusIdFromLabel maps it back; a label we
 * haven't seen gives null, and null never moves an order.
 */

export type FulfilmentStage = "registered" | "in_delivery" | "delivered" | "returning" | "returned" | "cancelled" | "other";
/** The Badge component's variants (components/ui/badge.tsx). */
export type StatusBadge = "accent" | "warning" | "success" | "critical" | "neutral";
export type WestoreStatusInfo = {
  /** Westore's Georgian label, exactly as the cabinet prints it. */
  label: string;
  /** What it means, in English, for code and logs. */
  gloss: string;
  stage: FulfilmentStage;
  badge: StatusBadge;
};

// No status is "in_delivery" yet: none of the eight says the courier has the parcel, and Home must
// not say "on the way" for one still at the warehouse. That stage goes to whichever status #18224's
// history shows as the courier pickup, once it is seen (critique S12).
export const WESTORE_STATUSES: Readonly<Record<number, WestoreStatusInfo>> = {
  1: { label: "ახალი", gloss: "new", stage: "registered", badge: "accent" },
  2: { label: "მუშავდება", gloss: "processing", stage: "registered", badge: "accent" },
  3: { label: "გაუქმებული", gloss: "cancelled", stage: "cancelled", badge: "critical" },
  4: { label: "გამზადებული", gloss: "packed", stage: "registered", badge: "accent" },
  5: { label: "უკან დაბრუნებული", gloss: "returned to the warehouse", stage: "returned", badge: "critical" },
  6: { label: "დასრულებული", gloss: "delivered, cash collected", stage: "delivered", badge: "success" },
  7: { label: "ტარიფის კალკულაცია", gloss: "pricing the delivery", stage: "registered", badge: "accent" },
  8: { label: "მობრუნების მოლოდინში", gloss: "awaiting return", stage: "returning", badge: "warning" },
};

export function westoreStatus(statusId: number | null | undefined): WestoreStatusInfo | null {
  return statusId == null ? null : (WESTORE_STATUSES[statusId] ?? null);
}

/** The cabinet's label → its id; whitespace-insensitive. An unknown label is null, never a guess. */
export function statusIdFromLabel(label: string | null | undefined): number | null {
  const wanted = (label ?? "").replace(/\s+/g, " ").trim();
  if (!wanted) return null;
  for (const [id, info] of Object.entries(WESTORE_STATUSES)) {
    if (info.label === wanted) return Number(id);
  }
  return null;
}

export function stageOf(statusId: number | null | undefined): FulfilmentStage {
  return westoreStatus(statusId)?.stage ?? "other";
}

export function badgeOf(statusId: number | null | undefined): StatusBadge {
  return westoreStatus(statusId)?.badge ?? "neutral";
}

/** Where a shipment row goes on this status; null = leave it as it is (an unknown status). */
export function shipmentStateFor(statusId: number | null | undefined): "sent" | "delivered" | "closed" | null {
  switch (stageOf(statusId)) {
    case "registered":
    case "in_delivery":
    case "returning":
      return "sent";
    case "delivered":
      return "delivered";
    case "returned":
    case "cancelled":
      return "closed";
    default:
      return null;
  }
}

export type WestoreAttentionCode =
  /** Westore is still delivering an order TNLU has closed: goods would go out for a dead sale. */
  | "status_conflict"
  /** Westore delivered and collected cash for an order TNLU has cancelled or lost. */
  | "westore_delivered_tnlu_closed"
  /** Westore cancelled, returned or is returning an order TNLU already counts as delivered. */
  | "returned_after_delivered";

/**
 * What the bot hands the owner when a customer asks to change or cancel an order already with
 * Westore (lib/bot/tools.ts → guard.ts flagShipmentAttention). Nothing automatic may clear them —
 * a send finishing, a reap, a read-back finding the order, "allow sending again" — or the request
 * vanishes from the card and Home's To-do. Only the owner's next send of the order starts clean.
 */
export const CUSTOMER_REQUEST_CODES: readonly string[] = ["customer_change_request", "customer_cancel_request"];

export function isCustomerRequest(code: string | null | undefined): boolean {
  return code != null && CUSTOMER_REQUEST_CODES.includes(code);
}

export type TnluDecision =
  | { kind: "none" }
  | { kind: "set"; to: "delivered" | "cancelled" }
  | { kind: "attention"; code: WestoreAttentionCode };

const NONE: TnluDecision = { kind: "none" };

/**
 * What a Westore status means for the TNLU order (plan A4). The sync changes an order only from
 * "pending", through setOrderStatus's compare-and-set; it never overrides a status the owner set.
 * Where the two disagree it raises attention instead. "lost" counts as closed, like "cancelled".
 *
 * Re-running this on every sync is safe: a "set" that already happened is skipped by the
 * compare-and-set, and an attention code is the same code again. A status 8 parcel's `returning`
 * flag comes from stageOf, not from here.
 */
export function decideTnluAction(statusId: number | null | undefined, tnluStatus: string | null | undefined): TnluDecision {
  const stage = stageOf(statusId);
  // An unknown status, or an order deleted here (only its shipment remains), moves nothing.
  if (stage === "other" || tnluStatus == null) return NONE;
  const closedHere = tnluStatus === "cancelled" || tnluStatus === "lost";

  switch (stage) {
    case "delivered":
      if (tnluStatus === "pending") return { kind: "set", to: "delivered" };
      return closedHere ? { kind: "attention", code: "westore_delivered_tnlu_closed" } : NONE;
    case "cancelled":
    case "returned":
      if (tnluStatus === "pending") return { kind: "set", to: "cancelled" };
      return tnluStatus === "delivered" ? { kind: "attention", code: "returned_after_delivered" } : NONE;
    case "returning":
      // Nothing moves until the parcel is back (status 5); stock returns then, not now.
      return tnluStatus === "delivered" ? { kind: "attention", code: "returned_after_delivered" } : NONE;
    case "registered":
    case "in_delivery":
      return closedHere ? { kind: "attention", code: "status_conflict" } : NONE;
  }
}
