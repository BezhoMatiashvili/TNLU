import { notFound, redirect } from "next/navigation";
import { PageHeader } from "@/components/ui/page-header";
import { PoStatusBadge } from "@/components/purchasing/po-status-badge";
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
      <PageHeader
        back={{ href: `/purchasing/${order.id}`, label: `Purchase order #${order.poNumber}` }}
        title={`Edit purchase order #${order.poNumber}`}
        badges={<PoStatusBadge status={order.status} />}
        description="Lines and costs are recomputed on save."
      />
      <PurchaseOrderForm mode="edit" initial={order} suppliers={suppliers} products={products} />
    </div>
  );
}
