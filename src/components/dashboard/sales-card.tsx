import { cn } from "@/lib/utils";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ChartFigure } from "@/components/charts/chart-figure";
import { SalesTrendChart } from "@/components/charts/sales-trend-chart";
import { ShareRows } from "@/components/charts/share-bar";
import { ChartCardSkeleton, ListCardSkeleton } from "@/components/dashboard/skeletons";
import { SectionNotes } from "@/components/dashboard/kpi-strip";
import type { TileDelta } from "@/lib/dashboard/delta";
import { HOME_LABELS } from "@/lib/dashboard/labels";
import { loadSalesView, type MixRow, type SalesViewVM } from "@/lib/dashboard/orders";
import type { PeriodKey } from "@/lib/dashboard/period";

/**
 * Home's Sales: orders per Tbilisi day (ISO week for 90 days) stacked by outcome, with the
 * count ↔ ₾ switch inside the chart, the average order value beside the title, and where the
 * booked orders came from. Every order figure starts at the tracking start; the footnotes say
 * so, and what was left out.
 */

/** Chart two-thirds, mix one-third from lg; stacked on phones. */
const GRID = "grid grid-cols-1 gap-4 lg:grid-cols-3";

// Same tones as StatTile: --success is too pale for small text, --success-text exists for it.
const DELTA_TONE: Record<TileDelta["tone"], string> = {
  good: "text-success-text",
  bad: "text-critical",
  neutral: "text-foreground-muted",
};

function DeltaText({ delta }: { delta: TileDelta }) {
  const arrow = delta.direction === "up" ? "↑" : delta.direction === "down" ? "↓" : "→";
  return (
    <span className={cn("text-xs font-medium whitespace-nowrap tabular-nums", DELTA_TONE[delta.tone])}>
      <span aria-hidden>
        {arrow} {delta.value}
      </span>
      <span className="sr-only">{delta.srLabel}</span>
    </span>
  );
}

function AverageOrder({ aov }: { aov: SalesViewVM["aov"] }) {
  return (
    <p className="flex flex-wrap items-baseline gap-x-1.5 text-sm text-foreground-muted">
      <span className="[overflow-wrap:anywhere]">{HOME_LABELS.sales.aov}</span>
      <span className="font-semibold whitespace-nowrap text-foreground tabular-nums">{aov.text}</span>
      {aov.delta && <DeltaText delta={aov.delta} />}
    </p>
  );
}

function MixBlock({ title, rows }: { title: string; rows: MixRow[] }) {
  return (
    <div className="flex flex-col gap-2">
      <h4 className="text-xs font-medium text-foreground-muted">{title}</h4>
      <ShareRows rows={rows} empty={HOME_LABELS.sales.empty} />
    </div>
  );
}

export async function SalesCard({ period }: { period: PeriodKey }) {
  const vm = await loadSalesView(period);
  const t = HOME_LABELS.sales;
  // The chart also shows context days around a short period; draw it whenever any bucket has an
  // order. Only a span with none at all gets the plain sentence instead of an empty plot.
  const anyOrders = vm.points.some((p) => p.delivered + p.pending + p.cancelled + p.lost > 0);

  return (
    <div className="flex flex-col gap-3">
      <div className={GRID}>
        <Card className="min-w-0 lg:col-span-2">
          <CardHeader className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <CardTitle className="min-w-0 [overflow-wrap:anywhere]">{vm.title}</CardTitle>
            <AverageOrder aov={vm.aov} />
          </CardHeader>
          <CardContent>
            {anyOrders ? (
              <ChartFigure summary={vm.summary} table={vm.table}>
                <SalesTrendChart points={vm.points} unit={vm.unit} />
              </ChartFigure>
            ) : (
              <p className="text-sm text-foreground-muted">{t.empty}</p>
            )}
          </CardContent>
        </Card>
        <Card className="min-w-0">
          <CardHeader>
            <CardTitle className="[overflow-wrap:anywhere]">{t.mixTitle}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            {vm.mix.total === 0 ? (
              <p className="text-sm text-foreground-muted">{t.empty}</p>
            ) : (
              <>
                <MixBlock title={t.bySource} rows={vm.mix.bySource} />
                <MixBlock title={t.byChannel} rows={vm.mix.byChannel} />
              </>
            )}
          </CardContent>
        </Card>
      </div>
      <SectionNotes notes={vm.notes} />
    </div>
  );
}

export function SalesCardFallback() {
  return (
    <div className={GRID} aria-hidden>
      <ChartCardSkeleton controls className="lg:col-span-2" />
      <ListCardSkeleton rows={3} lines={0} />
    </div>
  );
}
