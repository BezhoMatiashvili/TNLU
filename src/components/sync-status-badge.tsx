import { prisma } from "@/lib/db";
import { Badge } from "@/components/ui/badge";
import { timeAgo } from "@/lib/analytics/format";
import { META_SYNC_TYPES } from "@/lib/analytics/metrics";

export async function SyncStatusBadge() {
  // Meta syncs only: the Westore job runs every 10 minutes and would otherwise own this badge.
  const lastRun = await prisma.syncRun.findFirst({
    where: { syncType: { in: META_SYNC_TYPES } },
    orderBy: { startedAt: "desc" },
  });

  if (!lastRun) {
    return <Badge variant="neutral">Never synced</Badge>;
  }

  if (lastRun.status === "error") {
    return <Badge variant="critical">Sync error · {timeAgo(lastRun.startedAt)}</Badge>;
  }
  if (lastRun.status === "running") {
    return <Badge variant="accent">Syncing…</Badge>;
  }
  return <Badge variant="success">Synced {timeAgo(lastRun.startedAt)}</Badge>;
}
