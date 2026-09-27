import { notFound } from "next/navigation";
import { OrderForm } from "@/components/order-form";
import { PageHeader } from "@/components/ui/page-header";
import { isUuid } from "@/lib/inventory/images";
import { getOrder, listOrderFormProducts } from "@/lib/sales/orders";

export default async function EditOrderPage({ params }: { params: Promise<{ orderId: string }> }) {
  const { orderId } = await params;
  const order = isUuid(orderId) ? await getOrder(orderId) : null;
  if (!order) notFound();

  if (order.status !== "pending") {
    return (
      <div className="flex flex-col gap-3">
        <PageHeader
          back={{ href: `/orders/${order.id}`, label: `Order #${order.orderNumber}` }}
          title={`Edit order #${order.orderNumber}`}
        />
        {/* Not a PageHeader description: that clamps on phones, and this is the page's only content. */}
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
      <PageHeader
        back={{ href: `/orders/${order.id}`, label: `Order #${order.orderNumber}` }}
        title={`Edit order #${order.orderNumber}`}
        description={
          <>
            Saving restates the whole basket. Stock moves only by the difference, the same way the
            bot amends a sale in chat.
          </>
        }
      />
      <OrderForm mode="edit" products={products} initial={order} />
    </div>
  );
}
