import { prisma } from "@/lib/db";
import { applyStockDelta, type StockAfter } from "@/lib/sales/stock";
import { PurchasingError } from "./errors";
import { PO_INCLUDE, toPurchaseOrderDto, type PurchaseOrderDto } from "./dto";
import { lockPurchaseOrder } from "./orders";
import { RECEIVABLE_STATUSES } from "./status";

export type ReceiveResult = { order: PurchaseOrderDto; stock: StockAfter[] };

/**
 * The only place purchasing raises stock. One transaction: lock the order, refuse if
 * it was already received, then push every line through the shared ledger writer
 * (lib/sales/stock.ts) and stamp receivedAt. If any line fails, nothing moved.
 *
 * Whole-order receipt only: if the box is short, edit the line quantities first and
 * then receive; partial receipts are a deliberate non-goal.
 */
export async function receivePurchaseOrder(id: string, actor = "purchasing-ui"): Promise<ReceiveResult> {
  return prisma.$transaction(async (tx) => {
    const locked = await lockPurchaseOrder(tx, id);
    if (locked.receivedAt || locked.status === "received") {
      throw new PurchasingError(
        `Already received on ${locked.receivedAt ? locked.receivedAt.toISOString().slice(0, 10) : "an earlier date"}.`,
        409,
      );
    }
    if (!RECEIVABLE_STATUSES.has(locked.status)) {
      throw new PurchasingError(`Cannot receive a ${locked.status} order.`, 409);
    }

    const items = await tx.purchaseOrderItem.findMany({
      where: { purchaseOrderId: id },
      include: { product: { select: { sku: true } } },
      orderBy: { product: { name: "asc" } },
    });
    if (items.length === 0) {
      throw new PurchasingError("Add at least one line before receiving.", 400);
    }

    const stock: StockAfter[] = [];
    for (const item of items) {
      stock.push(
        await applyStockDelta(tx, {
          productId: item.productId,
          delta: item.quantity,
          reason: "purchase",
          refType: "purchase_order",
          refId: id,
          actor,
          note: `PO #${locked.poNumber}: received ${item.quantity} × ${item.product.sku}`,
        }),
      );
    }

    const now = new Date();
    await tx.purchaseOrder.update({
      where: { id },
      data: { status: "received", receivedAt: now, orderedAt: locked.orderedAt ?? now },
    });

    const row = await tx.purchaseOrder.findUniqueOrThrow({ where: { id }, include: PO_INCLUDE });
    return { order: toPurchaseOrderDto(row), stock };
  });
}
