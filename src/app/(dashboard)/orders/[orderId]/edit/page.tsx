import Link from "next/link";
import { notFound } from "next/navigation";
import { OrderForm } from "@/components/order-form";
import { PageHeader } from "@/components/ui/page-header";
import { prisma } from "@/lib/db";
import { isUuid } from "@/lib/inventory/images";
import { getOrder, listOrderFormProducts } from "@/lib/sales/orders";
import { lockingWestoreShipment } from "@/lib/westore/guard";

export default async function EditOrderPage({ params }: { params: Promise<{ orderId: string }> }) {
  const { orderId } = await params;
  const order = isUuid(orderId) ? await getOrder(orderId) : null;
  if (!order) notFound();

  // Before the status check: a locked order's way out is Westore's cabinet, not "Reopen". The
  // server refuses the save anyway (recordOrder), so a failed lookup here just shows the form.
  const shipment = await lockingWestoreShipment(prisma, order.id).catch(() => null);
  if (shipment) {
    const where = shipment.westoreOrderId
      ? `ეს შეკვეთა Westore-შია (#${shipment.westoreOrderId}${shipment.westoreStatus ? ` · ${shipment.westoreStatus}` : ""})`
      : shipment.state === "sending"
        ? "ეს შეკვეთა ახლა იგზავნება Westore-ში"
        : "ეს შეკვეთა Westore-ში გაიგზავნა და შედეგი ჯერ მოწმდება";
    return (
      <div className="flex flex-col gap-3">
        <PageHeader
          back={{ href: `/orders/${order.id}`, label: `Order #${order.orderNumber}` }}
          title={`Edit order #${order.orderNumber}`}
        />
        <p className="text-sm text-foreground-muted wrap-anywhere">
          {where}, ამიტომ აქ მისი შეცვლა არ შეიძლება: კურიერი იმას წაიღებს და იმ თანხას აიღებს, რაც
          Westore-ს გადაეცა. თუ კლიენტს სხვა რამე სურს, ჯერ Westore-ის კაბინეტში მოითხოვეთ გაუქმება.{" "}
          <Link href={`/orders/${order.id}`} className="text-accent hover:underline">
            შეკვეთის გვერდზე დაბრუნება
          </Link>
        </p>
      </div>
    );
  }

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
