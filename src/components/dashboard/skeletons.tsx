import { cn } from "@/lib/utils";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { CHART_BOX, type ChartSize } from "@/components/charts/theme";

/**
 * Placeholders for Home sections while they stream in. Each one copies the real card's chrome —
 * same Card paddings, same line boxes (a text-sm line is 20px, text-xs 16px), the same chart box
 * classes and the 40px "Numbers" row — so a section swaps in without the page jumping, which
 * matters most when the period changes and the owner is mid-scroll (the nav pushes with
 * scroll:false).
 */

/** The KPI grid, shared with the real strip so the skeleton can't drift from it. */
export const KPI_GRID = "grid grid-cols-2 gap-3 lg:grid-cols-4";

/** A bar the height of one text line, so wrapping text and skeleton share a line box. */
function Line({ box, bar }: { box: string; bar: string }) {
  return (
    <div className={cn("flex items-center", box)}>
      <Skeleton className={bar} />
    </div>
  );
}

/** Same chrome as StatTile: title line, value line (text-xl, text-2xl from sm), caption line. */
function StatTileSkeleton() {
  return (
    <Card>
      <CardHeader>
        <Line box="h-5" bar="h-3 w-24 max-w-full" />
      </CardHeader>
      <CardContent>
        <Line box="h-7 sm:h-8" bar="h-5 w-20 sm:h-6" />
        <Line box="mt-1 h-4" bar="h-2.5 w-28 max-w-full" />
      </CardContent>
    </Card>
  );
}

export function KpiStripSkeleton({ tiles = 8 }: { tiles?: number }) {
  return (
    <div className={KPI_GRID} aria-hidden>
      {Array.from({ length: tiles }, (_, i) => (
        <StatTileSkeleton key={i} />
      ))}
    </div>
  );
}

/**
 * A card holding a ChartFigure: title, one-line takeaway, then per chart an optional 16px row
 * (legend or panel title) and the chart box, then the 40px "Numbers" disclosure.
 *
 * - SalesTrendChart: `controls` (its count/₾ toggle shares the legend row).
 * - MonthlyProfitChart: defaults.
 * - AdsDailyChart: `size="small" charts={2}` (each panel has a title row).
 */
export function ChartCardSkeleton({
  size = "main",
  charts = 1,
  legend = true,
  controls = false,
  header = true,
  table = true,
  className,
}: {
  size?: ChartSize;
  charts?: number;
  legend?: boolean;
  /** A control block on the first legend row (46px on touch widths where buttons are 40px, 30px from lg). */
  controls?: boolean;
  header?: boolean;
  table?: boolean;
  className?: string;
}) {
  return (
    <Card className={className} aria-hidden>
      {header && (
        <CardHeader>
          <Line box="h-5" bar="h-3 w-36 max-w-full" />
        </CardHeader>
      )}
      <CardContent className={cn("flex flex-col gap-3", !header && "pt-4 sm:pt-5")}>
        <Line box="h-5" bar="h-3 w-3/4" />
        {Array.from({ length: charts }, (_, i) => (
          // Main charts put their legend 12px above the plot; small panels their title 4px above.
          <div key={i} className={cn("flex flex-col", size === "small" ? "gap-1" : "gap-3")}>
            {(legend || (controls && i === 0)) && (
              <div className="flex items-center justify-between gap-4">
                <Line box="h-4" bar="h-2.5 w-40 max-w-[60%]" />
                {controls && i === 0 && <Skeleton className="h-[46px] w-28 shrink-0 lg:h-[30px]" />}
              </div>
            )}
            <Skeleton className={cn(CHART_BOX[size], "w-full")} />
          </div>
        ))}
        {table && <Line box="min-h-10" bar="h-3 w-20" />}
      </CardContent>
    </Card>
  );
}

/** Rows shaped like MobileListItem (min-h-14, a title line and `lines` muted lines). */
function ListRows({ rows, lines }: { rows: number; lines: number }) {
  return (
    <div className="divide-y divide-border">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex min-h-14 flex-col justify-center py-3">
          <div className="flex items-center justify-between gap-3">
            <Line box="h-6" bar="h-3.5 w-1/2" />
            <Skeleton className="h-3.5 w-14 shrink-0" />
          </div>
          {lines > 0 && (
            <div className="mt-1 space-y-1">
              {Array.from({ length: lines }, (_, j) => (
                <Line key={j} box="h-5" bar={j === 0 ? "h-3 w-3/4" : "h-3 w-1/2"} />
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

/** A card of list rows (to-do groups, pipeline stages, bot coverage). */
export function ListCardSkeleton({
  rows = 4,
  lines = 1,
  header = true,
  className,
}: {
  rows?: number;
  lines?: number;
  header?: boolean;
  className?: string;
}) {
  return (
    <Card className={className} aria-hidden>
      {header && (
        <CardHeader>
          <Line box="h-5" bar="h-3 w-36 max-w-full" />
        </CardHeader>
      )}
      <CardContent className={cn(!header && "pt-2")}>
        <ListRows rows={rows} lines={lines} />
      </CardContent>
    </Card>
  );
}

/** MobileList rows on phones, table rows from md: the same split the real table card uses. */
export function TableCardSkeleton({
  rows = 5,
  lines = 2,
  columns = 6,
  header = true,
  className,
}: {
  rows?: number;
  lines?: number;
  columns?: number;
  header?: boolean;
  className?: string;
}) {
  return (
    <Card className={className} aria-hidden>
      {header && (
        <CardHeader>
          <Line box="h-5" bar="h-3 w-36 max-w-full" />
        </CardHeader>
      )}
      <CardContent className={cn(!header && "pt-2")}>
        <div className="md:hidden">
          <ListRows rows={rows} lines={lines} />
        </div>
        {/* Th is text-xs with py-2 (32px); a Td row is text-sm with py-2 (36px). */}
        <div className="hidden md:block">
          <div className="flex h-8 items-center gap-4 border-b border-border px-3">
            {Array.from({ length: columns }, (_, c) => (
              <Skeleton key={c} className="h-2.5 flex-1" />
            ))}
          </div>
          <div className="divide-y divide-border">
            {Array.from({ length: rows }, (_, r) => (
              <div key={r} className="flex h-9 items-center gap-4 px-3">
                {Array.from({ length: columns }, (_, c) => (
                  <Skeleton key={c} className={cn("h-3 flex-1", c === 0 && "flex-[2]")} />
                ))}
              </div>
            ))}
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
