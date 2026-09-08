import { prisma } from "@/lib/db";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { CampaignScopeForm } from "@/components/campaign-scope-form";
import { ConnectionTest } from "@/components/connection-test";
import { SyncNowButton } from "@/components/sync-now-button";
import { BotSettingsForm } from "@/components/bot-settings-form";
import { getSyncStatusByType } from "@/lib/analytics/metrics";

export default async function SettingsPage() {
  const [statuses, recentRuns] = await Promise.all([
    getSyncStatusByType(),
    prisma.syncRun.findMany({ orderBy: { startedAt: "desc" }, take: 20 }),
  ]);

  return (
    <div className="flex flex-col gap-4">
      <div>
        <h1 className="text-lg font-semibold">Settings</h1>
        <p className="text-sm text-foreground-muted">
          Sync status, campaign scope, and connection health.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Sync status</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <SyncNowButton />
          {statuses.every((s) => s == null) ? (
            <p className="text-sm text-foreground-muted">
              No syncs have run yet. Complete the Meta API setup below (see README.md), then
              click &quot;Sync now&quot;.
            </p>
          ) : (
            <ul className="divide-y divide-border text-sm">
              {statuses.map((s, i) => {
                const type = ["page", "ads", "leads", "conversations", "comments"][i];
                return (
                  <li key={type} className="flex items-center justify-between py-2">
                    <span className="capitalize">{type}</span>
                    {s ? (
                      <>
                        <Badge
                          variant={
                            s.status === "success"
                              ? "success"
                              : s.status === "error"
                                ? "critical"
                                : "neutral"
                          }
                        >
                          {s.status}
                        </Badge>
                        <span className="text-xs text-foreground-muted">
                          {s.startedAt.toLocaleString()}
                        </span>
                      </>
                    ) : (
                      <Badge variant="neutral">never synced</Badge>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {recentRuns.length > 0 && (
            <details className="text-xs text-foreground-muted">
              <summary className="cursor-pointer select-none">Recent sync history</summary>
              <ul className="mt-2 flex flex-col gap-1">
                {recentRuns.map((run) => (
                  <li key={run.id} className="flex items-center justify-between">
                    <span>{run.syncType}</span>
                    <span>{run.status}</span>
                    <span>{run.startedAt.toLocaleString()}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Campaign scope</CardTitle>
        </CardHeader>
        <CardContent>
          <CampaignScopeForm />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Connection test</CardTitle>
        </CardHeader>
        <CardContent>
          <ConnectionTest />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Ads write management</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-foreground-muted">
            Live via the API and MCP tools (pause, resume, budget, create) — restricted to the
            dedicated TNLU ad account only, previewed before every change, and fully logged to
            the write-audit trail. There is no button here yet; writes are triggered by API call
            or by asking Claude, each requiring an explicit confirm step.
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Chatbot</CardTitle>
        </CardHeader>
        <CardContent>
          <BotSettingsForm />
        </CardContent>
      </Card>
    </div>
  );
}
