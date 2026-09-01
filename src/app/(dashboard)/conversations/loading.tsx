import { TableSkeleton } from "@/components/table-skeleton";

export default function ConversationsLoading() {
  return <TableSkeleton rows={10} columns={4} />;
}
