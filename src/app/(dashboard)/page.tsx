import Link from "next/link";
import { prisma } from "@/lib/db";
import { StatTile } from "@/components/ui/stat-tile";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, Thead, Tbody, Tr, Th, Td } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { MobileList, MobileListItem } from "@/components/ui/mobile-list";
import { PageHeader } from "@/components/ui/page-header";
import { SpendChart, type SpendPoint } from "@/components/charts/spend-chart";
import { LeadsCplChart, type LeadsCplPoint } from "@/components/charts/leads-cpl-chart";
import {
  ConversationVolumeChart,
  type ConversationVolumePoint,
} from "@/components/charts/conversation-volume-chart";
import { FunnelChart } from "@/components/charts/funnel-chart";
import { FreshnessBanner } from "@/components/freshness-banner";
import { DateRangePicker } from "@/components/date-range-picker";
import { daysAgo, lastNDayStrings, parseRangeParam, utcMidnight } from "@/lib/analytics/dateRange";
import {
  costPerLeadFrom,
  firstResponseMinutes,
  getActiveCampaignCount,
  getAdInsightCoverage,
  getCampaignRollup,
  getConversationMetrics,
  getLeadMetrics,
  getSpendMetrics,
  isCampaignInScope,
} from "@/lib/analytics/metrics";
import { formatCurrency, formatDuration, formatNumber, median } from "@/lib/analytics/format";

const RANGE_OPTIONS = [7, 14, 30, 90];
const DEFAULT_RANGE_DAYS = 30;
const LEADERBOARD_SIZE = 5;
const RESPONSE_TIME_SAMPLE_SIZE = 150;

/** "$120 · 4 leads · $30/lead" — a leaderboard row's numbers on one phone line. */
function metricsLine(
  metrics: { spend: number; leads: number; costPerLead: number | null },
  currency: string,
): string {
  return [
    formatCurrency(metrics.spend, currency),
    `${formatNumber(metrics.leads)} ${metrics.leads === 1 ? "lead" : "leads"}`,
    metrics.costPerLead != null ? `${formatCurrency(metrics.costPerLead, currency)}/lead` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

function countByDay(timestamps: Date[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const ts of timestamps) {
    const key = ts.toISOString().slice(0, 10);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

export default async function OverviewPage(props: PageProps<"/">) {
  const searchParams = await props.searchParams;
  const rangeDays = parseRangeParam(searchParams.range, RANGE_OPTIONS, DEFAULT_RANGE_DAYS);
  const today = utcMidnight();
  const since = daysAgo(rangeDays - 1, today);

  const [
    page,
    snapshotCount,
    unreadConversationCount,
    syncRunCount,
    adAccount,
    spendWindow,
    leadsWindow,
    messagesWindow,
    activeCampaignCount,
    adInsightCoverage,
    campaignRollup,
    campaigns,
    recentConversations,
    adInsightWindow,
    leadWindow,
    messageWindow,
  ] = await Promise.all([
    prisma.fbPage.findFirst(),
    prisma.pageSnapshot.count(),
    prisma.conversation.count({ where: { unreadCount: { gt: 0 } } }),
    prisma.syncRun.count(),
    prisma.adAccount.findFirst({ select: { currency: true } }),
    getSpendMetrics(rangeDays),
    getLeadMetrics(rangeDays),
    getConversationMetrics(rangeDays),
    getActiveCampaignCount(),
    getAdInsightCoverage(),
    getCampaignRollup(rangeDays),
    prisma.campaign.findMany({ include: { adAccount: true } }),
    prisma.conversation.findMany({
      where: { updatedTime: { gte: since } },
      orderBy: { updatedTime: "desc" },
      take: RESPONSE_TIME_SAMPLE_SIZE,
      select: { conversationId: true },
    }),
    prisma.adInsightDaily.groupBy({
      by: ["date"],
      where: { date: { gte: since } },
      _sum: { spend: true },
    }),
    prisma.lead.findMany({
      where: { createdTime: { gte: since } },
      select: { createdTime: true },
    }),
    prisma.message.findMany({
      where: { createdTime: { gte: since } },
      select: { createdTime: true },
    }),
  ]);

  const notYetSynced = syncRunCount === 0;
  const currency = adAccount?.currency ?? "USD";

  const days = lastNDayStrings(rangeDays);
  const spendByDay = new Map(
    adInsightWindow.map((row) => [row.date.toISOString().slice(0, 10), Number(row._sum.spend ?? 0)]),
  );
  const leadsByDay = countByDay(leadWindow.map((l) => l.createdTime));
  const messagesByDay = countByDay(messageWindow.map((m) => m.createdTime));

  const spendData: SpendPoint[] = days.map((date) => ({
    date: date.slice(5),
    spend: spendByDay.get(date) ?? 0,
  }));
  const leadsCplData: LeadsCplPoint[] = days.map((date) => ({
    date: date.slice(5),
    leads: leadsByDay.get(date) ?? 0,
    spend: spendByDay.get(date) ?? 0,
  }));
  const conversationVolumeData: ConversationVolumePoint[] = days.map((date) => ({
    date: date.slice(5),
    messages: messagesByDay.get(date) ?? 0,
  }));

  // Windowed, not lifetime — otherwise selecting a range with no activity still
  // renders an all-zero chart (because *some* other window has data) instead of
  // the "nothing here yet" empty state.
  const hasSpendOrLeadData = spendData.some((d) => d.spend > 0) || leadsCplData.some((d) => d.leads > 0);
  const hasMessageData = conversationVolumeData.some((d) => d.messages > 0);
  const costPerLead = costPerLeadFrom(spendWindow, leadsWindow);

  const adInsightMinDate = adInsightCoverage.minDate;
  const adDataTruncated = adInsightMinDate != null && adInsightMinDate.getTime() > since.getTime();
  const coverageDays =
    adInsightMinDate != null ? Math.max(0, Math.round((today.getTime() - adInsightMinDate.getTime()) / 86_400_000)) : null;

  const deltaColor = (direction: "up" | "down" | "flat") =>
    direction === "up" ? "text-success" : direction === "down" ? "text-critical" : "text-foreground-muted";
  const deltaArrow = (direction: "up" | "down" | "flat") =>
    direction === "up" ? "↑" : direction === "down" ? "↓" : "→";

  const leaderboard = campaigns
    .filter((c) => isCampaignInScope(c))
    .map((c) => ({ campaign: c, metrics: campaignRollup.get(c.campaignId) }))
    .filter((row): row is { campaign: (typeof campaigns)[number]; metrics: NonNullable<typeof row.metrics> } =>
      row.metrics != null && row.metrics.spend > 0,
    )
    .sort((a, b) => b.metrics.spend - a.metrics.spend)
    .slice(0, LEADERBOARD_SIZE);

  const funnelTotals = [...campaignRollup.values()].reduce(
    (acc, m) => ({
      impressions: acc.impressions + m.impressions,
      clicks: acc.clicks + m.clicks,
      leads: acc.leads + m.leads,
    }),
    { impressions: 0, clicks: 0, leads: 0 },
  );
  const hasFunnelData = funnelTotals.impressions > 0;

  // Bounded by `since` — otherwise a conversation touched today but opened years
  // ago would report its original first-response time, not one from "the last
  // {rangeDays} days" like the label claims.
  const responseMessages = recentConversations.length
    ? await prisma.message.findMany({
        where: {
          conversationId: { in: recentConversations.map((c) => c.conversationId) },
          createdTime: { gte: since },
        },
        select: { conversationId: true, senderType: true, createdTime: true },
        orderBy: { createdTime: "asc" },
      })
    : [];
  const messagesByConversation = new Map<string, typeof responseMessages>();
  for (const m of responseMessages) {
    const list = messagesByConversation.get(m.conversationId) ?? [];
    list.push(m);
    messagesByConversation.set(m.conversationId, list);
  }
  const responseTimes = recentConversations
    .map((c) => firstResponseMinutes(messagesByConversation.get(c.conversationId) ?? []))
    .filter((v): v is number => v != null);
  const medianResponseMinutes = median(responseTimes);

  return (
    <div className="flex flex-col gap-4 md:gap-6">
      <PageHeader
        title="Overview"
        description="How the business is doing, at a glance."
        toolbar={<DateRangePicker options={RANGE_OPTIONS} value={rangeDays} />}
      />

      <FreshnessBanner />

      {notYetSynced && (
        <Card className="border-accent/30 bg-accent/5">
          <CardContent className="flex flex-col gap-1 pt-5">
            <p className="text-sm font-medium">No data has been synced yet</p>
            <p className="text-sm text-foreground-muted">
              Complete the Meta API setup steps in{" "}
              <Link href="/settings" className="text-accent underline">
                Settings
              </Link>
              , then run a sync. Every panel below will show real numbers once that
              connects — nothing here is faked in the meantime.
            </p>
          </CardContent>
        </Card>
      )}

      <div className="grid grid-cols-2 gap-4 md:grid-cols-3 lg:grid-cols-6">
        <StatTile
          label="Followers"
          value={page?.followersCount != null ? formatNumber(page.followersCount) : "—"}
          emptyState={page ? undefined : "Not connected yet"}
          caption={snapshotCount < 2 ? "Trend needs 2+ days of data" : undefined}
        />
        <StatTile
          label="Unread conversations"
          value={String(unreadConversationCount)}
          emptyState={notYetSynced ? "Not connected yet" : undefined}
        />
        <StatTile
          label={`Leads (${rangeDays}d)`}
          value={formatNumber(leadsWindow.current)}
          delta={leadsWindow.delta}
          emptyState={notYetSynced ? "Not connected yet" : undefined}
        />
        <StatTile
          label={`Ad spend (${rangeDays}d)`}
          value={formatCurrency(spendWindow.current, currency)}
          delta={spendWindow.delta}
          emptyState={notYetSynced ? "Not connected yet" : undefined}
        />
        <StatTile
          label="Cost per lead"
          value={costPerLead.current != null ? formatCurrency(costPerLead.current, currency) : "—"}
          delta={costPerLead.delta}
          caption={costPerLead.current == null ? "Needs spend and leads in this window" : undefined}
        />
        <StatTile
          label="Active campaigns"
          value={String(activeCampaignCount)}
          emptyState={notYetSynced ? "Not connected yet" : undefined}
        />
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Ad spend (last {rangeDays} days)</CardTitle>
            {adDataTruncated && (
              <p className="mt-1 text-xs text-foreground-muted">
                Ad data only goes back to {adInsightMinDate!.toLocaleDateString()}
                {coverageDays != null ? ` (${coverageDays}d of history)` : ""} — earlier days in this
                range show as zero.
              </p>
            )}
          </CardHeader>
          <CardContent>
            {hasSpendOrLeadData ? (
              <SpendChart data={spendData} currency={currency} />
            ) : (
              <p className="text-sm text-foreground-muted">
                Charts will appear here once ad data has been synced.
              </p>
            )}
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Leads &amp; cost per lead (last {rangeDays} days)</CardTitle>
          </CardHeader>
          <CardContent>
            {hasSpendOrLeadData ? (
              <LeadsCplChart data={leadsCplData} currency={currency} />
            ) : (
              <p className="text-sm text-foreground-muted">
                Charts will appear here once lead data has been synced.
              </p>
            )}
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Campaign leaderboard (last {rangeDays} days)</CardTitle>
        </CardHeader>
        <CardContent>
          {leaderboard.length === 0 ? (
            <p className="text-sm text-foreground-muted">
              {activeCampaignCount === 0
                ? "No active in-scope campaigns right now."
                : "No ad spend recorded for in-scope campaigns in this window."}
            </p>
          ) : (
            <>
              <MobileList>
                {leaderboard.map(({ campaign: c, metrics }) => (
                  <MobileListItem
                    key={c.id}
                    href={`/campaigns/${c.campaignId}`}
                    title={c.name}
                    titleClassName="line-clamp-2 [overflow-wrap:anywhere]"
                    trailing={<Badge variant={c.status === "ACTIVE" ? "success" : "neutral"}>{c.status}</Badge>}
                  >
                    <p>{metricsLine(metrics, c.adAccount.currency)}</p>
                  </MobileListItem>
                ))}
              </MobileList>
              <Table wrapperClassName="hidden md:block">
                <Thead>
                  <Tr>
                    <Th>Campaign</Th>
                    <Th>Status</Th>
                    <Th className="text-right">Spend</Th>
                    <Th className="text-right">Leads</Th>
                    <Th className="text-right">Cost / lead</Th>
                  </Tr>
                </Thead>
                <Tbody>
                  {leaderboard.map(({ campaign: c, metrics }) => (
                    <Tr key={c.id}>
                      <Td>
                        {/* A 100-char URL name wraps instead of stretching the table; min-w stops
                            a squeezed column from breaking it one character per line. */}
                        <div className="min-w-40 [overflow-wrap:anywhere]">
                          <Link href={`/campaigns/${c.campaignId}`} className="font-medium text-accent hover:underline">
                            {c.name}
                          </Link>
                        </div>
                      </Td>
                      <Td>
                        <Badge variant={c.status === "ACTIVE" ? "success" : "neutral"}>{c.status}</Badge>
                      </Td>
                      <Td numeric mono>{formatCurrency(metrics.spend, c.adAccount.currency)}</Td>
                      <Td numeric mono>{metrics.leads}</Td>
                      <Td numeric mono>
                        {metrics.costPerLead != null ? formatCurrency(metrics.costPerLead, c.adAccount.currency) : "—"}
                      </Td>
                    </Tr>
                  ))}
                </Tbody>
              </Table>
            </>
          )}
          <p className="mt-3 text-xs text-foreground-muted">
            {/* -my-3 + min-h-10: a thumb-sized target on phones without adding visual height. */}
            <Link
              href="/campaigns"
              className="-my-3 inline-flex min-h-10 items-center text-accent hover:underline sm:my-0 sm:min-h-0"
            >
              See all campaigns →
            </Link>
          </p>
        </CardContent>
      </Card>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Conversation activity (last {rangeDays} days)</CardTitle>
            <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-foreground-muted">
              {messagesWindow.current > 0 && (
                <span>
                  {formatNumber(messagesWindow.current)} messages
                  {messagesWindow.delta && (
                    <span className={deltaColor(messagesWindow.delta.direction)}>
                      {" "}
                      ({deltaArrow(messagesWindow.delta.direction)} {messagesWindow.delta.value})
                    </span>
                  )}
                </span>
              )}
              {medianResponseMinutes != null && (
                <span>
                  Median first response:{" "}
                  <span className="font-medium text-foreground">{formatDuration(medianResponseMinutes)}</span>
                </span>
              )}
            </div>
          </CardHeader>
          <CardContent>
            {hasMessageData ? (
              <ConversationVolumeChart data={conversationVolumeData} />
            ) : (
              <p className="text-sm text-foreground-muted">
                No conversations synced yet. Complete the Meta API setup in Settings, then run a
                sync.
              </p>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Impressions → clicks → leads (last {rangeDays} days)</CardTitle>
          </CardHeader>
          <CardContent>
            {hasFunnelData ? (
              <>
                <FunnelChart
                  stages={[
                    { label: "Impressions", value: funnelTotals.impressions },
                    { label: "Clicks", value: funnelTotals.clicks },
                    { label: "Leads", value: funnelTotals.leads },
                  ]}
                />
                <p className="mt-3 text-xs text-foreground-muted">
                  Stops at leads — there&apos;s no reliable link between a Lead record and a
                  Conversation in the data, so a leads-to-conversations stage would be a guess, not a
                  measurement.
                </p>
              </>
            ) : (
              <p className="text-sm text-foreground-muted">
                Funnel will appear here once ad data has been synced.
              </p>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
