import { prisma } from "@/lib/db";
import { Badge } from "@/components/ui/badge";
import { timeAgo } from "@/lib/analytics/format";

export async function SyncStatusBadge() {
  const lastRun = await prisma.syncRun.findFirst({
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
