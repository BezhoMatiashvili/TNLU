import Link from "next/link";
import { notFound } from "next/navigation";
import { OrderForm } from "@/components/order-form";
import { isUuid } from "@/lib/inventory/images";
import { getOrder, listOrderFormProducts } from "@/lib/sales/orders";

export default async function EditOrderPage({ params }: { params: Promise<{ orderId: string }> }) {
  const { orderId } = await params;
  const order = isUuid(orderId) ? await getOrder(orderId) : null;
  if (!order) notFound();

  if (order.status !== "pending") {
    return (
      <div className="flex flex-col gap-2">
        <Link href={`/orders/${order.id}`} className="text-xs text-accent hover:underline">
          ← Order #{order.orderNumber}
        </Link>
        <p className="text-sm text-foreground-muted">
          Only pending orders can have their items edited. This order is {order.status}. Reopen it
          first if you need to change the basket.
        </p>
      </div>
    );
  }

  const products = await listOrderFormProducts(order.items.map((item) => item.productId));

  return (
    <div className="flex flex-col gap-4">
      <div>
        <Link href={`/orders/${order.id}`} className="text-xs text-accent hover:underline">
          ← Order #{order.orderNumber}
        </Link>
        <h1 className="text-lg font-semibold">Edit order #{order.orderNumber}</h1>
        <p className="text-sm text-foreground-muted">
          Saving restates the whole basket. Stock moves only by the difference, the same way the
          bot amends a sale in chat.
        </p>
      </div>
      <OrderForm mode="edit" products={products} initial={order} />
    </div>
  );
}
