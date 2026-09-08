import Link from "next/link";
import { OrderForm } from "@/components/order-form";
import { listOrderFormProducts } from "@/lib/sales/orders";

export default async function NewOrderPage() {
  const products = await listOrderFormProducts();

  return (
    <div className="flex flex-col gap-4">
      <div>
        <Link href="/orders" className="text-xs text-accent hover:underline">
          ← Orders
        </Link>
        <h1 className="text-lg font-semibold">Add order</h1>
        <p className="text-sm text-foreground-muted">
          Book a walk-in or phone sale by hand. Units leave stock the moment you save, and the
          bot quotes the remaining shelf on the next customer message.
        </p>
      </div>
      <OrderForm mode="create" products={products} />
    </div>
  );
}
