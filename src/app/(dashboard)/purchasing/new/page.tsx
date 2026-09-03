import Link from "next/link";
import { PurchaseOrderForm } from "@/components/purchasing/purchase-order-form";
import { loadFormPickers } from "@/lib/purchasing/pickers";

export default async function NewPurchaseOrderPage() {
  const { suppliers, products } = await loadFormPickers();

  return (
    <div className="flex flex-col gap-4">
      <div>
        <Link href="/purchasing" className="text-sm text-accent hover:underline">
          ← All purchase orders
        </Link>
        <h1 className="mt-1 text-lg font-semibold">New purchase order</h1>
        <p className="text-sm text-foreground-muted">
          Record what you bought, what it cost, and what shipping and customs added. Save it as a draft or
          receive it right away if the boxes are already here.
        </p>
      </div>
      <PurchaseOrderForm mode="create" suppliers={suppliers} products={products} />
    </div>
  );
}
