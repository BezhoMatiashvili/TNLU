import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { PurchasingError } from "./errors";
import { computeCosting, gelToTetri, microToGelString, tetriToGelString } from "./costing";
import { PO_INCLUDE, toPurchaseOrderDto, type PurchaseOrderDto } from "./dto";
import {
  CANCELLABLE_STATUSES,
  EDITABLE_STATUSES,
  isPoStatus,
  nextManualStatuses,
  type PoStatus,
} from "./status";
import type { PoLineInput, PurchaseOrderInput } from "./schemas";

type Tx = Prisma.TransactionClient;

export type LockedPurchaseOrder = {
  id: string;
  poNumber: number;
  status: PoStatus;
  receivedAt: Date | null;
  orderedAt: Date | null;
};

/**
 * Every mutation starts here. FOR UPDATE, not a plain read: receive, cancel, update
 * and delete all decide what to do from the current status, so the row must hold
 * still between that decision and the write. Two receives racing each other is the
 * case this exists for — the second one blocks, then sees receivedAt set.
 */
export async function lockPurchaseOrder(tx: Tx, id: string): Promise<LockedPurchaseOrder> {
  const rows = await tx.$queryRaw<
    { id: string; poNumber: number; status: string; receivedAt: Date | null; orderedAt: Date | null }[]
  >`SELECT "id", "poNumber", "status", "receivedAt", "orderedAt" FROM "purchase_order" WHERE "id" = ${id} FOR UPDATE`;
  if (rows.length === 0) {
    throw new PurchasingError("No purchase order with that id.", 404);
  }
  const row = rows[0];
  return { ...row, status: isPoStatus(row.status) ? row.status : "draft" };
}

type ResolvedLine = { productId: string; quantity: number; unitCostGel: number };

/**
 * Turn form lines into product ids, creating catalog rows for "new product" lines
 * inside the same transaction as the order — a failed save must never leave an
 * orphan product behind. New products start at stockQty 0 with no ledger row; the
 * units arrive when the order is received, like any other line.
 */
async function resolveLines(tx: Tx, lines: PoLineInput[]): Promise<ResolvedLine[]> {
  const existingIds = lines.flatMap((line) => (line.kind === "existing" ? [line.productId] : []));
  if (existingIds.length > 0) {
    const found = await tx.product.findMany({
      where: { id: { in: existingIds } },
      select: { id: true, name: true, kind: true },
    });
    const foundIds = new Set(found.map((p) => p.id));
    const missing = existingIds.find((id) => !foundIds.has(id));
    if (missing) throw new PurchasingError(`Unknown product id ${missing}.`, 400);
    // Refused here rather than at receive time, where applyStockDelta would refuse it anyway
    // — by then the order would already be saved with a line that can never be received.
    const offer = found.find((p) => p.kind === "bundle");
    if (offer) {
      throw new PurchasingError(`"${offer.name}" is an offer, not an item — purchase the items it contains instead.`, 400);
    }
  }

  const resolved: ResolvedLine[] = [];
  for (const line of lines) {
    if (line.kind === "existing") {
      resolved.push({ productId: line.productId, quantity: line.quantity, unitCostGel: line.unitCostGel });
      continue;
    }
    const p = line.newProduct;
    const created = await tx.product.create({
      data: {
        sku: p.sku,
        name: p.name,
        nameKa: p.nameKa,
        category: p.category,
        salePriceGel: tetriToGelString(gelToTetri(p.salePriceGel)),
        stockQty: 0,
      },
      select: { id: true },
    });
    resolved.push({ productId: created.id, quantity: line.quantity, unitCostGel: line.unitCostGel });
  }

  // zod already rejects two "existing" lines with one id and two "new" lines with one
  // SKU, but it cannot see an "existing" line and a "new" line that end up as the same
  // product; the unique index would turn that into a 500, so check after resolution.
  const seen = new Set<string>();
  for (const line of resolved) {
    if (seen.has(line.productId)) {
      throw new PurchasingError("The same product appears on two lines; merge the quantities.", 400);
    }
    seen.add(line.productId);
  }
  return resolved;
}

async function assertSupplierExists(tx: Tx, supplierId: string | null): Promise<void> {
  if (!supplierId) return;
  const supplier = await tx.supplier.findUnique({ where: { id: supplierId }, select: { id: true } });
  if (!supplier) throw new PurchasingError("Unknown supplier.", 400);
}

function dateFromInput(value: string | null): Date | null {
  return value ? new Date(`${value}T00:00:00Z`) : null;
}

function buildWrite(input: PurchaseOrderInput, resolved: ResolvedLine[]) {
  const costing = computeCosting({
    lines: resolved.map((line) => ({
      key: line.productId,
      quantity: line.quantity,
      unitCostTetri: gelToTetri(line.unitCostGel),
    })),
    shippingTetri: gelToTetri(input.shippingCostGel),
    customsTetri: gelToTetri(input.customsCostGel),
    otherTetri: gelToTetri(input.otherCostGel),
  });

  const header = {
    supplierId: input.supplierId,
    orderedAt: dateFromInput(input.orderedAt),
    expectedAt: dateFromInput(input.expectedAt),
    shippingCostGel: tetriToGelString(gelToTetri(input.shippingCostGel)),
    customsCostGel: tetriToGelString(gelToTetri(input.customsCostGel)),
    otherCostGel: tetriToGelString(gelToTetri(input.otherCostGel)),
    goodsTotalGel: tetriToGelString(costing.goodsTotalTetri),
    landedTotalGel: tetriToGelString(costing.landedTotalTetri),
    trackingNumber: input.trackingNumber,
    invoiceNumber: input.invoiceNumber,
    notes: input.notes,
  };

  const items = costing.lines.map((line) => ({
    productId: line.key,
    quantity: line.quantity,
    unitCostGel: tetriToGelString(line.unitCostTetri),
    lineTotalGel: tetriToGelString(line.lineTotalTetri),
    allocatedCostGel: tetriToGelString(line.allocatedTetri),
    landedUnitCostGel: microToGelString(line.landedUnitCostMicro),
  }));

  return { header, items };
}

async function readDto(tx: Tx, id: string): Promise<PurchaseOrderDto> {
  const row = await tx.purchaseOrder.findUniqueOrThrow({ where: { id }, include: PO_INCLUDE });
  return toPurchaseOrderDto(row);
}

export async function createPurchaseOrder(input: PurchaseOrderInput): Promise<PurchaseOrderDto> {
  return prisma.$transaction(async (tx) => {
    await assertSupplierExists(tx, input.supplierId);
    const resolved = await resolveLines(tx, input.lines);
    const { header, items } = buildWrite(input, resolved);
    const created = await tx.purchaseOrder.create({
      data: { ...header, items: { create: items } },
      select: { id: true },
    });
    return readDto(tx, created.id);
  });
}

export async function updatePurchaseOrder(id: string, input: PurchaseOrderInput): Promise<PurchaseOrderDto> {
  return prisma.$transaction(async (tx) => {
    const locked = await lockPurchaseOrder(tx, id);
    if (!EDITABLE_STATUSES.has(locked.status)) {
      throw new PurchasingError(
        `A ${locked.status} order cannot be edited; only its notes can change.`,
        409,
      );
    }
    await assertSupplierExists(tx, input.supplierId);
    const resolved = await resolveLines(tx, input.lines);
    const { header, items } = buildWrite(input, resolved);
    await tx.purchaseOrder.update({ where: { id }, data: header });
    // Full replace is safe here: nothing references item rows until the order is
    // received, and received orders were rejected above.
    await tx.purchaseOrderItem.deleteMany({ where: { purchaseOrderId: id } });
    if (items.length > 0) {
      await tx.purchaseOrderItem.createMany({
        data: items.map((item) => ({ ...item, purchaseOrderId: id })),
      });
    }
    return readDto(tx, id);
  });
}

export async function updatePurchaseOrderNotes(id: string, notes: string | null): Promise<PurchaseOrderDto> {
  return prisma.$transaction(async (tx) => {
    await lockPurchaseOrder(tx, id);
    await tx.purchaseOrder.update({ where: { id }, data: { notes } });
    return readDto(tx, id);
  });
}

export async function setPurchaseOrderStatus(id: string, status: "ordered" | "shipped"): Promise<PurchaseOrderDto> {
  return prisma.$transaction(async (tx) => {
    const locked = await lockPurchaseOrder(tx, id);
    if (!nextManualStatuses(locked.status).includes(status)) {
      throw new PurchasingError(`Cannot move a ${locked.status} order to ${status}.`, 409);
    }
    await tx.purchaseOrder.update({
      where: { id },
      data: {
        status,
        orderedAt: status === "ordered" && !locked.orderedAt ? new Date() : undefined,
      },
    });
    return readDto(tx, id);
  });
}

export async function cancelPurchaseOrder(id: string): Promise<PurchaseOrderDto> {
  return prisma.$transaction(async (tx) => {
    const locked = await lockPurchaseOrder(tx, id);
    if (!CANCELLABLE_STATUSES.has(locked.status)) {
      throw new PurchasingError(`A ${locked.status} order cannot be cancelled.`, 409);
    }
    await tx.purchaseOrder.update({ where: { id }, data: { status: "cancelled", cancelledAt: new Date() } });
    return readDto(tx, id);
  });
}

export async function deletePurchaseOrder(id: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const locked = await lockPurchaseOrder(tx, id);
    if (locked.status !== "draft") {
      throw new PurchasingError("Only draft orders can be deleted; cancel this one instead.", 409);
    }
    await tx.purchaseOrder.delete({ where: { id } });
  });
}

export async function getPurchaseOrder(id: string): Promise<PurchaseOrderDto | null> {
  const row = await prisma.purchaseOrder.findUnique({ where: { id }, include: PO_INCLUDE });
  return row ? toPurchaseOrderDto(row) : null;
}

export type ListPurchaseOrdersOptions = {
  status?: PoStatus | null;
  supplierId?: string | null;
  orderBy?: Prisma.PurchaseOrderOrderByWithRelationInput | Prisma.PurchaseOrderOrderByWithRelationInput[];
  take?: number;
};

export async function listPurchaseOrders(opts: ListPurchaseOrdersOptions = {}): Promise<PurchaseOrderDto[]> {
  const rows = await prisma.purchaseOrder.findMany({
    where: {
      ...(opts.status ? { status: opts.status } : {}),
      ...(opts.supplierId ? { supplierId: opts.supplierId } : {}),
    },
    include: PO_INCLUDE,
    orderBy: opts.orderBy ?? { poNumber: "desc" },
    take: opts.take,
  });
  return rows.map(toPurchaseOrderDto);
}
