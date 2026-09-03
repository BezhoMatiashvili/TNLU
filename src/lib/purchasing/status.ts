/** Purchase-order lifecycle rules. Client-safe (no Prisma import). */

export const PO_STATUSES = ["draft", "ordered", "shipped", "received", "cancelled"] as const;
export type PoStatus = (typeof PO_STATUSES)[number];

export function isPoStatus(value: unknown): value is PoStatus {
  return typeof value === "string" && (PO_STATUSES as readonly string[]).includes(value);
}

/** Lines and costs may change only while goods are still on their way. */
export const EDITABLE_STATUSES: ReadonlySet<PoStatus> = new Set(["draft", "ordered", "shipped"]);
/** The owner often enters a PO after the box arrived, so draft is receivable too. */
export const RECEIVABLE_STATUSES = EDITABLE_STATUSES;
export const CANCELLABLE_STATUSES = EDITABLE_STATUSES;

/** Forward-only manual transitions; receive/cancel are separate actions. */
export function nextManualStatuses(current: PoStatus): Array<"ordered" | "shipped"> {
  switch (current) {
    case "draft":
      return ["ordered"];
    case "ordered":
      return ["shipped"];
    default:
      return [];
  }
}

export const STATUS_LABEL: Record<PoStatus, string> = {
  draft: "Draft",
  ordered: "Ordered",
  shipped: "Shipped",
  received: "Received",
  cancelled: "Cancelled",
};

export const STATUS_BADGE: Record<PoStatus, "neutral" | "accent" | "warning" | "success" | "critical"> = {
  draft: "neutral",
  ordered: "accent",
  shipped: "warning",
  received: "success",
  cancelled: "critical",
};
