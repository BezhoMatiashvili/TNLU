import { PageHeader } from "@/components/ui/page-header";
import { SupplierManager } from "@/components/purchasing/supplier-manager";
import { listSuppliers } from "@/lib/purchasing/suppliers";

export default async function SuppliersPage() {
  const suppliers = await listSuppliers();

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Suppliers"
        description={
          <>
            The factories and traders you buy cameras from. Suppliers are never deleted, only deactivated,
            so old purchase orders keep pointing at them.
          </>
        }
      />
      <SupplierManager suppliers={suppliers} />
    </div>
  );
}
