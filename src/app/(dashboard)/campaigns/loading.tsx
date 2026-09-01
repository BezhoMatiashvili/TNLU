import { TableSkeleton } from "@/components/table-skeleton";

export default function CampaignsLoading() {
  return <TableSkeleton rows={6} columns={5} />;
}
