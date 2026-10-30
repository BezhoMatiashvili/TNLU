import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Icon } from "@/components/ui/icon";
import { MobileListItem } from "@/components/ui/mobile-list";
import { AdsDailyChart, type AdsDailyPoint } from "@/components/charts/ads-daily-chart";
import { ChartFigure, type FigureTable } from "@/components/charts/chart-figure";
import { FunnelChart } from "@/components/charts/funnel-chart";
import { ChartCardSkeleton, ListCardSkeleton } from "@/components/dashboard/skeletons";
import { KeyValueList, SectionNotes } from "@/components/dashboard/kpi-strip";
import { loadAdsView, type AdsViewVM } from "@/lib/dashboard/ads";
import { formatCount, formatGel, formatMoney } from "@/lib/dashboard/format";
import { HOME_LABELS } from "@/lib/dashboard/labels";
import type { PeriodKey } from "@/lib/dashboard/period";

/**
 * Home's Ads: TNLU's own ads only (the account is shared with other businesses), in lari at each
 * day's NBG rate. New chats → ordered → delivered, what each of those cost, spend and Meta chats
 * per day, the scope line that reconciles TNLU against the account total, the top campaigns, and
 * — behind "more" — what the old Home showed (impressions, clicks, lead forms, followers, active
 * campaigns).
 *
 * Per-order costs and the funnel count from the tracking start while spend doesn't; the
 * footnotes say so, so the funnel's chats and the Summary's new-chats tile can differ honestly.
 */

const GRID = "grid grid-cols-1 gap-4 lg:grid-cols-2";

/**
 * The daily chart's numbers, in the money the chart draws: lari when every day with spend has a
 * rate, otherwise the account's own currency on every row (lari and dollars never share a column).
 */
function dailyTable(daily: AdsViewVM["daily"]): FigureTable {
  const inGel = daily.points.every((p) => p.spendGel !== null || p.spendNative === 0);
  // In lari a day without spend is a real 0 (its rate doesn't matter), never an unknown.
  const spend = (p: AdsDailyPoint) => (inGel ? formatGel(p.spendGel ?? 0) : formatMoney(p.spendNative, daily.currency));
  const table = HOME_LABELS.sales.table;
  const series = HOME_LABELS.ads.series;
  return {
    columns: [
      { key: "date", label: daily.unit === "week" ? table.week : table.date },
      { key: "spend", label: series.spend, numeric: true },
      { key: "chats", label: series.metaChats, numeric: true },
    ],
    // The faded context days before the period are the chart's backdrop, not the period's numbers.
    rows: daily.points
      .filter((p) => p.inPeriod !== false)
      .map((p) => ({ key: p.key, cells: [p.title ?? p.label, spend(p), formatCount(p.metaChats)] })),
  };
}

function Campaigns({ campaigns }: { campaigns: AdsViewVM["campaigns"] }) {
  if (campaigns.length === 0) return <p className="text-sm text-foreground-muted">{HOME_LABELS.ads.empty}</p>;
  return (
    // MobileListItem rows at every width: five rows read fine on a laptop too, and a list needs
    // no column headings.
    <ul className="divide-y divide-border">
      {campaigns.map((c) => (
        <MobileListItem
          key={c.campaignId}
          href={c.href}
          title={c.name}
          titleClassName="line-clamp-2 [overflow-wrap:anywhere]"
          trailing={c.spendText}
        >
          <p className="[overflow-wrap:anywhere]">{[c.status ? c.statusText : null, c.line].filter(Boolean).join(" · ")}</p>
        </MobileListItem>
      ))}
    </ul>
  );
}

function More({ items }: { items: AdsViewVM["more"] }) {
  if (items.length === 0) return null;
  return (
    <details className="group border-t border-border">
      <summary className="block cursor-pointer list-none [&::-webkit-details-marker]:hidden">
        <span className="flex min-h-10 items-center gap-1.5 text-sm font-medium text-accent">
          <Icon name="chevronDown" className="shrink-0 transition-transform group-open:rotate-180 motion-reduce:transition-none" />
          {HOME_LABELS.ads.more}
        </span>
      </summary>
      <KeyValueList items={items} className="pb-1" />
    </details>
  );
}

export async function AdsCard({ period }: { period: PeriodKey }) {
  const vm = await loadAdsView(period);
  const t = HOME_LABELS.ads;

  return (
    <div className="flex flex-col gap-4">
      <div className={GRID}>
        <Card className="min-w-0">
          <CardHeader>
            <CardTitle className="[overflow-wrap:anywhere]">{t.funnelTitle}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <FunnelChart stages={vm.funnel} />
            <div className="flex flex-col gap-2">
              <h4 className="text-xs font-medium text-foreground-muted">{t.efficiencyTitle}</h4>
              <KeyValueList items={vm.efficiency.map((e) => ({ key: e.key, label: e.label, valueText: e.text }))} />
            </div>
          </CardContent>
        </Card>
        <Card className="min-w-0">
          <CardHeader>
            <CardTitle className="[overflow-wrap:anywhere]">{vm.daily.unit === "week" ? t.weeklyTitle : t.dailyTitle}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            {vm.empty ? (
              <p className="text-sm text-foreground-muted">{t.empty}</p>
            ) : (
              <ChartFigure summary={vm.daily.summary} table={dailyTable(vm.daily)}>
                <AdsDailyChart points={vm.daily.points} currency={vm.daily.currency} />
              </ChartFigure>
            )}
            {/* Without a Page id TNLU's share is unknown: the footnote says why, and these lines
                (a rate caption, "TNLU $0") would only look like answers. */}
            {vm.scopeKnown && (
              <>
                <p className="text-xs text-foreground-muted [overflow-wrap:anywhere]">{vm.spend.caption}</p>
                <p className="text-xs text-foreground-muted [overflow-wrap:anywhere]">{vm.scopeLine}</p>
              </>
            )}
          </CardContent>
        </Card>
      </div>
      <Card>
        <CardHeader>
          <CardTitle className="[overflow-wrap:anywhere]">{t.topCampaigns}</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-2">
          <Campaigns campaigns={vm.campaigns} />
          <More items={vm.more} />
        </CardContent>
      </Card>
      <SectionNotes notes={vm.notes} />
    </div>
  );
}

export function AdsCardFallback() {
  return (
    <div className="flex flex-col gap-4" aria-hidden>
      <div className={GRID}>
        <ListCardSkeleton rows={3} lines={0} />
        <ChartCardSkeleton size="small" charts={2} />
      </div>
      <ListCardSkeleton rows={3} lines={1} />
    </div>
  );
}
