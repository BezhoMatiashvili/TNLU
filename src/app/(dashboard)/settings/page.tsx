import { prisma } from "@/lib/db";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/ui/page-header";
import { CampaignScopeForm } from "@/components/campaign-scope-form";
import { ConnectionTest } from "@/components/connection-test";
import { SyncNowButton } from "@/components/sync-now-button";
import { BotSettingsForm } from "@/components/bot-settings-form";
import { BotSkillsForm } from "@/components/bot-skills-form";
import { MessengerLoginForm } from "@/components/messenger-login-form";
import { WestoreSettings } from "@/components/westore-settings";
import { FxSettings } from "@/components/fx-settings";
import { UnitCostSettings } from "@/components/unit-cost-settings";
import { getSyncStatusByType, SYNC_TYPES } from "@/lib/analytics/metrics";

export default async function SettingsPage() {
  const [statuses, recentRuns] = await Promise.all([
    getSyncStatusByType(),
    // Westore syncs every 10 min and would push the Meta history out of this list.
    prisma.syncRun.findMany({ where: { syncType: { not: "westore" } }, orderBy: { startedAt: "desc" }, take: 20 }),
  ]);

  return (
    <div className="flex flex-col gap-4">
      <PageHeader title="Settings" description="Sync status, campaign scope, and connection health." />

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
                const type = SYNC_TYPES[i];
                return (
                  // Below sm the timestamp takes its own line: name, badge and time don't fit one
                  // row on a 360px phone, and with justify-between alone they ran into each other.
                  <li
                    key={type}
                    className="grid grid-cols-[1fr_auto] items-center gap-x-3 py-2 sm:flex sm:justify-between"
                  >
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
                        <span className="col-span-2 text-xs text-foreground-muted">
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
              {/* py-3 cancelled by -my-3: a 40px target on phones at the same visual height. Never
                  flex — that drops the disclosure triangle in Chrome and Firefox. */}
              <summary className="-my-3 cursor-pointer select-none py-3 sm:my-0 sm:py-0">
                Recent sync history
              </summary>
              <ul className="mt-2 flex flex-col gap-2 sm:gap-1">
                {recentRuns.map((run) => (
                  <li
                    key={run.id}
                    className="grid grid-cols-[1fr_auto] gap-x-3 sm:flex sm:items-center sm:justify-between"
                  >
                    <span>{run.syncType}</span>
                    <span>{run.status}</span>
                    <span className="col-span-2">{run.startedAt.toLocaleString()}</span>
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
          <CardTitle>Messenger replies</CardTitle>
        </CardHeader>
        <CardContent>
          <MessengerLoginForm />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Westore delivery</CardTitle>
        </CardHeader>
        <CardContent>
          <WestoreSettings />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Exchange rate (ads in ₾)</CardTitle>
        </CardHeader>
        <CardContent>
          <FxSettings />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Unit costs (profit on Home)</CardTitle>
        </CardHeader>
        <CardContent>
          <UnitCostSettings />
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

      <Card>
        <CardHeader>
          <CardTitle>Bot skills</CardTitle>
        </CardHeader>
        <CardContent>
          <BotSkillsForm />
        </CardContent>
      </Card>
    </div>
  );
}
