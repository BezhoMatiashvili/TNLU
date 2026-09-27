import { OrderForm } from "@/components/order-form";
import { PageHeader } from "@/components/ui/page-header";
import { listOrderFormProducts } from "@/lib/sales/orders";

export default async function NewOrderPage() {
  const products = await listOrderFormProducts();

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        back={{ href: "/orders", label: "Orders" }}
        title="Add order"
        description={
          <>
            Book a walk-in or phone sale by hand. Units leave stock the moment you save, and the
            bot quotes the remaining shelf on the next customer message.
          </>
        }
      />
      <OrderForm mode="create" products={products} />
    </div>
  );
}
