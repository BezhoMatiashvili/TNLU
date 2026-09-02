import { TableSkeleton } from "@/components/table-skeleton";

export default function OrdersLoading() {
  return <TableSkeleton rows={10} columns={6} />;
}
