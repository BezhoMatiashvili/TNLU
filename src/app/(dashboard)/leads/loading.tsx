import { TableSkeleton } from "@/components/table-skeleton";

export default function LeadsLoading() {
  return <TableSkeleton rows={8} columns={5} />;
}
