import { TableSkeleton } from "@/components/table-skeleton";

export default function InventoryLoading() {
  return <TableSkeleton rows={8} columns={8} />;
}
