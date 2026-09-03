import { TableSkeleton } from "@/components/table-skeleton";

export default function SuppliersLoading() {
  return <TableSkeleton rows={4} columns={6} />;
}
