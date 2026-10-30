import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";

/**
 * Whether an order is currently with Westore. Once a parcel is registered there, changing the
 * order here (items, cancel, delete) would silently disagree with what the courier carries and
 * collects, so every writer asks this first. "Live" = sending | unknown | sent, which is exactly
 * when WestoreShipment.activeOrderId is set — one indexed lookup.
 *
 * Kept free of the rest of lib/westore so lib/sales/orders.ts can import it without a cycle.
 */
export type LockingShipment = {
  id: string;
  state: string;
  westoreOrderId: string | null;
  westoreStatus: string | null;
};

export async function lockingWestoreShipment(
  db: Prisma.TransactionClient | typeof prisma,
  orderId: string,
): Promise<LockingShipment | null> {
  return db.westoreShipment.findUnique({
    where: { activeOrderId: orderId },
    select: { id: true, state: true, westoreOrderId: true, westoreStatus: true },
  });
}

export function westoreLockMessage(
  orderNumber: number,
  shipment: Pick<LockingShipment, "state" | "westoreOrderId" | "westoreStatus">,
  action: "edit" | "cancel" | "delete",
): string {
  const where = shipment.westoreOrderId
    ? `Westore #${shipment.westoreOrderId}${shipment.westoreStatus ? `, ${shipment.westoreStatus}` : ""}`
    : "being sent to Westore";
  const verb = action === "edit" ? "edited" : action === "cancel" ? "cancelled" : "deleted";
  return `Order #${orderNumber} is with Westore (${where}), so it can't be ${verb} here. Ask Westore to cancel it in their cabinet first; the status updates by itself.`;
}

/**
 * Hand something about a parcel to the owner: the shipment gets an attention code (shown as a
 * critical To-do item and on the order card) plus an event with the details. Used when the bot
 * has to refuse a customer's change because the order is already with the courier — otherwise
 * the request would be recorded nowhere and the customer told "a colleague will contact you"
 * for nothing.
 */
export async function flagShipmentAttention(
  db: Prisma.TransactionClient | typeof prisma,
  shipmentId: string,
  code: string,
  actor: string,
  detail: Record<string, unknown>,
): Promise<void> {
  await db.westoreShipment.update({ where: { id: shipmentId }, data: { attention: code } });
  await db.westoreShipmentEvent.create({
    data: { shipmentId, kind: "attention", toValue: code, actor, detail: detail as Prisma.InputJsonValue },
  });
}
