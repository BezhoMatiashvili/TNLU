import { notFound } from "next/navigation";
import { prisma } from "@/lib/db";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, Thead, Tbody, Tr, Th, Td } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { MobileList, MobileListItem } from "@/components/ui/mobile-list";
import { PageHeader } from "@/components/ui/page-header";
import { DateRangePicker } from "@/components/date-range-picker";
import { SpendChart, type SpendPoint } from "@/components/charts/spend-chart";
import { daysAgo, lastNDayStrings, parseRangeParam, utcMidnight } from "@/lib/analytics/dateRange";
import { formatCurrency, formatNumber, formatPercent } from "@/lib/analytics/format";
import { isCampaignInScope } from "@/lib/analytics/metrics";

const RANGE_OPTIONS = [7, 14, 30, 90];
const DEFAULT_RANGE_DAYS = 30;

/** Meta's objective enum as words — "OUTCOME_ENGAGEMENT" → "Engagement". Display only. */
function formatObjective(objective: string): string {
  const words = objective.replace(/^OUTCOME_/, "").replace(/_/g, " ").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export default async function CampaignDetailPage(props: PageProps<"/campaigns/[campaignId]">) {
  const { campaignId } = await props.params;
  const searchParams = await props.searchParams;
  const rangeDays = parseRangeParam(searchParams.range, RANGE_OPTIONS, DEFAULT_RANGE_DAYS);
  const since = daysAgo(rangeDays - 1, utcMidnight());

  const campaign = await prisma.campaign.findUnique({
    where: { campaignId },
    include: { adAccount: true, adSets: { include: { ads: true } } },
  });
  if (!campaign) notFound();

  const insights = await prisma.adInsightDaily.findMany({
    where: { campaignId, date: { gte: since } },
    select: { adId: true, date: true, spend: true, impressions: true, clicks: true, leadsCount: true },
  });

  const spendByDay = new Map<string, number>();
  const perAd = new Map<string, { spend: number; impressions: number; clicks: number; leads: number }>();
  for (const row of insights) {
    const dateKey = row.date.toISOString().slice(0, 10);
    const spend = Number(row.spend);
    spendByDay.set(dateKey, (spendByDay.get(dateKey) ?? 0) + spend);

    const adTotals = perAd.get(row.adId) ?? { spend: 0, impressions: 0, clicks: 0, leads: 0 };
    adTotals.spend += spend;
    adTotals.impressions += row.impressions;
    adTotals.clicks += row.clicks;
    adTotals.leads += row.leadsCount ?? 0;
    perAd.set(row.adId, adTotals);
  }

  const spendData: SpendPoint[] = lastNDayStrings(rangeDays).map((date) => ({
    date: date.slice(5),
    spend: spendByDay.get(date) ?? 0,
  }));

  const inScope = isCampaignInScope(campaign);
  const currency = campaign.adAccount.currency;

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        back={{ href: "/campaigns", label: "All campaigns" }}
        title={campaign.name}
        badges={
          <>
            <Badge variant={campaign.status === "ACTIVE" ? "success" : "neutral"}>{campaign.status}</Badge>
            <Badge variant={inScope ? "accent" : "neutral"}>{inScope ? "In scope" : "Excluded"}</Badge>
          </>
        }
        description={campaign.adAccount.name}
      />

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Campaign details</CardTitle>
          </CardHeader>
          {/* wrap-anywhere: in a two-column grid an unbreakable value ran over its neighbour. */}
          <CardContent className="grid grid-cols-1 gap-3 text-sm [overflow-wrap:anywhere] min-[400px]:grid-cols-2">
            <div>
              <p className="text-xs text-foreground-muted">Objective</p>
              <p>{campaign.objective ? formatObjective(campaign.objective) : "—"}</p>
            </div>
            <div>
              <p className="text-xs text-foreground-muted">Daily budget</p>
              <p className="tabular-nums">
                {campaign.dailyBudget != null ? formatCurrency(Number(campaign.dailyBudget), currency) : "—"}
              </p>
            </div>
            <div>
              <p className="text-xs text-foreground-muted">Lifetime budget</p>
              <p className="tabular-nums">
                {campaign.lifetimeBudget != null ? formatCurrency(Number(campaign.lifetimeBudget), currency) : "—"}
              </p>
            </div>
            <div>
              <p className="text-xs text-foreground-muted">Start / stop</p>
              <p>
                {campaign.startTime ? campaign.startTime.toLocaleDateString() : "—"} –{" "}
                {campaign.stopTime ? campaign.stopTime.toLocaleDateString() : "ongoing"}
              </p>
            </div>
          </CardContent>
        </Card>
        <Card>
          {/* flex-wrap: the picker is full-width on phones, so it takes its own line under the title. */}
          <CardHeader className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <CardTitle>Spend (last {rangeDays} days)</CardTitle>
            <DateRangePicker options={RANGE_OPTIONS} value={rangeDays} />
          </CardHeader>
          <CardContent>
            <SpendChart data={spendData} currency={currency} />
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Ad sets &amp; ads</CardTitle>
        </CardHeader>
        <CardContent>
          {campaign.adSets.length === 0 ? (
            <p className="text-sm text-foreground-muted">No ad sets synced for this campaign yet.</p>
          ) : (
            <div className="flex flex-col gap-5">
              {campaign.adSets.map((adSet) => {
                const ads = adSet.ads.map((ad) => {
                  const totals = perAd.get(ad.adId) ?? { spend: 0, impressions: 0, clicks: 0, leads: 0 };
                  const ctr = totals.impressions > 0 ? totals.clicks / totals.impressions : null;
                  return { ad, totals, ctr };
                });
                return (
                  <div key={adSet.id}>
                    <div className="mb-1 flex items-start gap-2">
                      <p className="min-w-0 text-sm font-medium [overflow-wrap:anywhere]">{adSet.name}</p>
                      <Badge variant={adSet.status === "ACTIVE" ? "success" : "neutral"}>{adSet.status}</Badge>
                    </div>
                    {/* Plain rows, not links: there is no page per ad. */}
                    <MobileList>
                      {ads.map(({ ad, totals, ctr }) => (
                        <MobileListItem
                          key={ad.id}
                          title={ad.name}
                          titleClassName="line-clamp-2 [overflow-wrap:anywhere]"
                          trailing={<Badge variant={ad.status === "ACTIVE" ? "success" : "neutral"}>{ad.status}</Badge>}
                        >
                          <p>
                            {[
                              formatCurrency(totals.spend, currency),
                              `${formatNumber(totals.leads)} ${totals.leads === 1 ? "lead" : "leads"}`,
                              ctr != null ? `CTR ${formatPercent(ctr)}` : null,
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </p>
                        </MobileListItem>
                      ))}
                    </MobileList>
                    <Table wrapperClassName="hidden md:block">
                      <Thead>
                        <Tr>
                          <Th>Ad</Th>
                          <Th>Status</Th>
                          <Th className="text-right">Spend</Th>
                          <Th className="text-right">Leads</Th>
                          <Th className="text-right">CTR</Th>
                        </Tr>
                      </Thead>
                      <Tbody>
                        {ads.map(({ ad, totals, ctr }) => (
                          <Tr key={ad.id}>
                            <Td>
                              {/* A 100-char URL name wraps instead of stretching the table; min-w
                                  stops a squeezed column from breaking it one character per line. */}
                              <div className="min-w-40 [overflow-wrap:anywhere]">{ad.name}</div>
                            </Td>
                            <Td>
                              <Badge variant={ad.status === "ACTIVE" ? "success" : "neutral"}>{ad.status}</Badge>
                            </Td>
                            <Td numeric mono>{formatCurrency(totals.spend, currency)}</Td>
                            <Td numeric mono>{totals.leads}</Td>
                            <Td numeric mono>{ctr != null ? formatPercent(ctr) : "—"}</Td>
                          </Tr>
                        ))}
                      </Tbody>
                    </Table>
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
