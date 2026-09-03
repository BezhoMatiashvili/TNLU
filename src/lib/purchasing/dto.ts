import type { Prisma } from "@prisma/client";
import type { PoStatus } from "./status";

/**
 * Plain, serialisable shapes for pages and client components. Every Prisma Decimal
 * becomes a number and every Date an ISO string here and nowhere else — a Decimal
 * that reaches a "use client" prop throws at the RSC boundary.
 */

export const PO_INCLUDE = {
  supplier: { select: { id: true, name: true } },
  items: {
    include: { product: { select: { sku: true, name: true, category: true } } },
    orderBy: { product: { name: "asc" } },
  },
} satisfies Prisma.PurchaseOrderInclude;

export type PurchaseOrderRow = Prisma.PurchaseOrderGetPayload<{ include: typeof PO_INCLUDE }>;

export type PurchaseOrderItemDto = {
  id: string;
  productId: string;
  sku: string;
  name: string;
  category: string | null;
  quantity: number;
  unitCostGel: number;
  lineTotalGel: number;
  allocatedCostGel: number;
  landedUnitCostGel: number;
};

export type PurchaseOrderDto = {
  id: string;
  poNumber: number;
  status: PoStatus;
  supplierId: string | null;
  supplierName: string | null;
  orderedAt: string | null;
  expectedAt: string | null;
  receivedAt: string | null;
  cancelledAt: string | null;
  shippingCostGel: number;
  customsCostGel: number;
  otherCostGel: number;
  goodsTotalGel: number;
  landedTotalGel: number;
  trackingNumber: string | null;
  invoiceNumber: string | null;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
  items: PurchaseOrderItemDto[];
};

const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);

export function toPurchaseOrderDto(row: PurchaseOrderRow): PurchaseOrderDto {
  return {
    id: row.id,
    poNumber: row.poNumber,
    status: row.status as PoStatus,
    supplierId: row.supplierId,
    supplierName: row.supplier?.name ?? null,
    orderedAt: iso(row.orderedAt),
    expectedAt: iso(row.expectedAt),
    receivedAt: iso(row.receivedAt),
    cancelledAt: iso(row.cancelledAt),
    shippingCostGel: Number(row.shippingCostGel),
    customsCostGel: Number(row.customsCostGel),
    otherCostGel: Number(row.otherCostGel),
    goodsTotalGel: Number(row.goodsTotalGel),
    landedTotalGel: Number(row.landedTotalGel),
    trackingNumber: row.trackingNumber,
    invoiceNumber: row.invoiceNumber,
    notes: row.notes,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    items: row.items.map((item) => ({
      id: item.id,
      productId: item.productId,
      sku: item.product.sku,
      name: item.product.name,
      category: item.product.category,
      quantity: item.quantity,
      unitCostGel: Number(item.unitCostGel),
      lineTotalGel: Number(item.lineTotalGel),
      allocatedCostGel: Number(item.allocatedCostGel),
      landedUnitCostGel: Number(item.landedUnitCostGel),
    })),
  };
}

export type SupplierDto = {
  id: string;
  name: string;
  contactName: string | null;
  phone: string | null;
  email: string | null;
  wechat: string | null;
  website: string | null;
  notes: string | null;
  isActive: boolean;
  purchaseOrderCount?: number;
};

export function toSupplierDto(
  row: Prisma.SupplierGetPayload<{ include?: { _count?: { select: { purchaseOrders: true } } } }> & {
    _count?: { purchaseOrders: number };
  },
): SupplierDto {
  return {
    id: row.id,
    name: row.name,
    contactName: row.contactName,
    phone: row.phone,
    email: row.email,
    wechat: row.wechat,
    website: row.website,
    notes: row.notes,
    isActive: row.isActive,
    purchaseOrderCount: row._count?.purchaseOrders,
  };
}

/** What the PO form needs to offer existing products in its picker. */
export type ProductPick = {
  id: string;
  sku: string;
  name: string;
  category: string | null;
  salePriceGel: number;
  stockQty: number;
};
