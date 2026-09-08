/**
 * Client-safe order shapes. Kept out of lib/sales/orders.ts so dashboard forms can
 * import types without pulling Prisma into the browser bundle.
 */

export const ORDER_CHANNELS = ["messenger", "phone", "walk-in"] as const;
export type OrderChannel = (typeof ORDER_CHANNELS)[number];

export type OrderProductPick = {
  id: string;
  sku: string;
  name: string;
  nameKa: string | null;
  salePriceGel: number;
  stockQty: number;
  isActive: boolean;
};

export type OrderItemDto = {
  id: string;
  productId: string;
  sku: string;
  name: string;
  nameKa: string | null;
  quantity: number;
  unitPriceGel: number;
};

export type OrderDto = {
  id: string;
  orderNumber: number;
  conversationId: string | null;
  channel: string;
  source: string;
  status: string;
  customerName: string | null;
  customerPhone: string | null;
  deliveryAddress: string | null;
  totalGel: number;
  notes: string | null;
  evidenceQuote: string | null;
  createdAt: string;
  updatedAt: string;
  deliveredAt: string | null;
  cancelledAt: string | null;
  items: OrderItemDto[];
};
