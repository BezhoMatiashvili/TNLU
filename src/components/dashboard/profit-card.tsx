import Link from "next/link";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { ChartFigure } from "@/components/charts/chart-figure";
import { MonthlyProfitChart } from "@/components/charts/monthly-profit-chart";
import { Waterfall } from "@/components/charts/waterfall";
import { ChartCardSkeleton } from "@/components/dashboard/skeletons";
import { INLINE_LINK, SectionNotes } from "@/components/dashboard/kpi-strip";
import { HOME_LABELS } from "@/lib/dashboard/labels";
import type { PeriodKey } from "@/lib/dashboard/period";
import { loadProfitView } from "@/lib/dashboard/pnl";

/**
 * Home's Profit: the period as a waterfall — revenue, minus goods, delivery, Westore's fee,
 * storage and ads, down to an estimated profit — with every line tagged actual / estimate /
 * missing / not tracked, then revenue against profit per month since tracking began.
 *
 * Profit is never shown more certain than it is: with a unit cost unknown it reads "≤ X" and
 * the card says "incomplete" (so does the gross margin, an upper bound then); with no exchange
 * rate it is "—". Either way the card links to the setting that fixes it.
 */

const GRID = "grid grid-cols-1 gap-4 lg:grid-cols-2";
/** One per P&L line: revenue, goods, delivery, COD fee, storage, ads, profit. */
const WATERFALL_ROWS = 7;

export async function ProfitCard({ period }: { period: PeriodKey }) {
  const vm = await loadProfitView(period);
  const t = HOME_LABELS.pnl;
  const { common, links } = HOME_LABELS;
  const uncertain = vm.profit.incomplete || vm.profit.missingRate;
  // (revenue − goods) ÷ revenue can only be lower once the unknown costs are in.
  const margin =
    vm.grossMargin.pct != null && vm.profit.incomplete ? t.atMost(vm.grossMargin.text) : vm.grossMargin.text;

  return (
    <div className="flex flex-col gap-3">
      <div className={GRID}>
        <Card className="min-w-0">
          <CardHeader className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <CardTitle className="min-w-0 [overflow-wrap:anywhere]">{t.waterfallTitle}</CardTitle>
            <Badge variant={uncertain ? "warning" : "neutral"}>{uncertain ? common.incomplete : common.estimateBadge}</Badge>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <ChartFigure summary={vm.waterfall.summary}>
              <Waterfall rows={vm.waterfall.rows} zeroPct={vm.waterfall.zeroPct} ariaLabel={t.waterfallTitle} />
            </ChartFigure>
            <p className="flex flex-wrap items-baseline gap-x-1.5 text-sm text-foreground-muted">
              <span>{t.grossMargin}</span>
              <span className="font-semibold whitespace-nowrap text-foreground tabular-nums">{margin}</span>
            </p>
            {uncertain && (
              <p className="flex flex-wrap gap-x-4 text-sm">
                {vm.profit.incomplete && (
                  <Link href="/settings#costs" className={INLINE_LINK}>
                    {links.settingsCosts}
                  </Link>
                )}
                {vm.profit.missingRate && (
                  <Link href="/settings#fx" className={INLINE_LINK}>
                    {links.settingsFx}
                  </Link>
                )}
              </p>
            )}
          </CardContent>
        </Card>
        <Card className="min-w-0">
          <CardHeader>
            <CardTitle className="[overflow-wrap:anywhere]">{t.monthlyTitle}</CardTitle>
          </CardHeader>
          <CardContent>
            {vm.monthly.points.length > 0 ? (
              <ChartFigure summary={vm.monthly.summary} table={vm.monthly.table}>
                <MonthlyProfitChart points={vm.monthly.points} />
              </ChartFigure>
            ) : (
              <p className="text-sm text-foreground-muted">{common.empty}</p>
            )}
          </CardContent>
        </Card>
      </div>
      <SectionNotes notes={vm.notes} />
    </div>
  );
}

/** The waterfall card's shape: title, takeaway, seven label/amount rows over their bars, margin line. */
function WaterfallSkeleton() {
  return (
    <Card aria-hidden>
      <CardHeader>
        <div className="flex h-5 items-center">
          <Skeleton className="h-3 w-36 max-w-full" />
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <div className="flex h-5 items-center">
          <Skeleton className="h-3 w-3/4" />
        </div>
        <div className="flex flex-col gap-2.5">
          {Array.from({ length: WATERFALL_ROWS }, (_, i) => (
            <div key={i} className={cn("flex flex-col gap-1", i === WATERFALL_ROWS - 1 && "border-t border-border pt-2.5")}>
              <div className="flex h-5 items-center justify-between gap-3">
                <Skeleton className="h-3 w-28" />
                <Skeleton className="h-3 w-14" />
              </div>
              <Skeleton className="h-3 w-full" />
            </div>
          ))}
        </div>
        <div className="flex h-5 items-center">
          <Skeleton className="h-3 w-32" />
        </div>
      </CardContent>
    </Card>
  );
}

export function ProfitCardFallback() {
  return (
    <div className={GRID} aria-hidden>
      <WaterfallSkeleton />
      <ChartCardSkeleton />
    </div>
  );
}
