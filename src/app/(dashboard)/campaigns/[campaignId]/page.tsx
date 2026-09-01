import Link from "next/link";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/db";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, Thead, Tbody, Tr, Th, Td } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { DateRangePicker } from "@/components/date-range-picker";
import { SpendChart, type SpendPoint } from "@/components/charts/spend-chart";
import { daysAgo, lastNDayStrings, parseRangeParam, utcMidnight } from "@/lib/analytics/dateRange";
import { formatCurrency, formatPercent } from "@/lib/analytics/format";
import { isCampaignInScope } from "@/lib/analytics/metrics";

const RANGE_OPTIONS = [7, 14, 30, 90];
const DEFAULT_RANGE_DAYS = 30;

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
      <div>
        <Link href="/campaigns" className="text-sm text-accent hover:underline">
          ← All campaigns
        </Link>
        <div className="mt-1 flex items-center gap-2">
          <h1 className="text-lg font-semibold">{campaign.name}</h1>
          <Badge variant={campaign.status === "ACTIVE" ? "success" : "neutral"}>{campaign.status}</Badge>
          <Badge variant={inScope ? "accent" : "neutral"}>{inScope ? "In scope" : "Excluded"}</Badge>
        </div>
        <p className="text-sm text-foreground-muted">{campaign.adAccount.name}</p>
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Campaign details</CardTitle>
          </CardHeader>
          <CardContent className="grid grid-cols-2 gap-3 text-sm">
            <div>
              <p className="text-xs text-foreground-muted">Objective</p>
              <p>{campaign.objective ?? "—"}</p>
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
          <CardHeader className="flex flex-row items-center justify-between">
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
              {campaign.adSets.map((adSet) => (
                <div key={adSet.id}>
                  <div className="mb-1 flex items-center gap-2">
                    <p className="text-sm font-medium">{adSet.name}</p>
                    <Badge variant={adSet.status === "ACTIVE" ? "success" : "neutral"}>{adSet.status}</Badge>
                  </div>
                  <Table>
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
                      {adSet.ads.map((ad) => {
                        const totals = perAd.get(ad.adId) ?? { spend: 0, impressions: 0, clicks: 0, leads: 0 };
                        const ctr = totals.impressions > 0 ? totals.clicks / totals.impressions : null;
                        return (
                          <Tr key={ad.id}>
                            <Td>{ad.name}</Td>
                            <Td>
                              <Badge variant={ad.status === "ACTIVE" ? "success" : "neutral"}>{ad.status}</Badge>
                            </Td>
                            <Td numeric mono>{formatCurrency(totals.spend, currency)}</Td>
                            <Td numeric mono>{totals.leads}</Td>
                            <Td numeric mono>{ctr != null ? formatPercent(ctr) : "—"}</Td>
                          </Tr>
                        );
                      })}
                    </Tbody>
                  </Table>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
