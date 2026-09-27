import { PageHeader } from "@/components/ui/page-header";
import { PurchaseOrderForm } from "@/components/purchasing/purchase-order-form";
import { loadFormPickers } from "@/lib/purchasing/pickers";

export default async function NewPurchaseOrderPage() {
  const { suppliers, products } = await loadFormPickers();

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        back={{ href: "/purchasing", label: "All purchase orders" }}
        title="New purchase order"
        description={
          <>
            Record what you bought, what it cost, and what shipping and customs added. Save it as a draft or
            receive it right away if the boxes are already here.
          </>
        }
      />
      <PurchaseOrderForm mode="create" suppliers={suppliers} products={products} />
    </div>
  );
}
