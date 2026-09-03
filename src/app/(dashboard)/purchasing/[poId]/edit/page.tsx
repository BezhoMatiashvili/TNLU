import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { PurchaseOrderForm } from "@/components/purchasing/purchase-order-form";
import { getPurchaseOrder } from "@/lib/purchasing/orders";
import { loadFormPickers } from "@/lib/purchasing/pickers";
import { EDITABLE_STATUSES } from "@/lib/purchasing/status";

export default async function EditPurchaseOrderPage(props: PageProps<"/purchasing/[poId]/edit">) {
  const { poId } = await props.params;
  const order = await getPurchaseOrder(poId);
  if (!order) notFound();
  // A received order is frozen because the stock ledger already reflects its lines.
  if (!EDITABLE_STATUSES.has(order.status)) redirect(`/purchasing/${poId}`);

  const { suppliers, products } = await loadFormPickers();

  return (
    <div className="flex flex-col gap-4">
      <div>
        <Link href={`/purchasing/${order.id}`} className="text-sm text-accent hover:underline">
          ← Purchase order #{order.poNumber}
        </Link>
        <h1 className="mt-1 text-lg font-semibold">Edit purchase order #{order.poNumber}</h1>
        <p className="text-sm text-foreground-muted">Lines and costs are recomputed on save.</p>
      </div>
      <PurchaseOrderForm mode="edit" initial={order} suppliers={suppliers} products={products} />
    </div>
  );
}
