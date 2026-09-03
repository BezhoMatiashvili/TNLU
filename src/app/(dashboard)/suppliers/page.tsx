import { SupplierManager } from "@/components/purchasing/supplier-manager";
import { listSuppliers } from "@/lib/purchasing/suppliers";

export default async function SuppliersPage() {
  const suppliers = await listSuppliers();

  return (
    <div className="flex flex-col gap-4">
      <div>
        <h1 className="text-lg font-semibold">Suppliers</h1>
        <p className="text-sm text-foreground-muted">
          The factories and traders you buy cameras from. Suppliers are never deleted, only deactivated,
          so old purchase orders keep pointing at them.
        </p>
      </div>
      <SupplierManager suppliers={suppliers} />
    </div>
  );
}
