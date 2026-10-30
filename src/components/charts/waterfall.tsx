import { cn } from "@/lib/utils";
import { TONE_COLOR } from "@/components/charts/theme";
import type { WaterfallBar } from "@/lib/dashboard/waterfall";

/**
 * One line of the period's P&L: the geometry straight from waterfallGeometry() (spread a
 * WaterfallBar in) plus the words and the formatted amount the caller chose. The maths stays in
 * the tested dashboard lib; this file only draws.
 */
export type WaterfallRow = Pick<WaterfallBar, "key" | "kind" | "leftPct" | "widthPct" | "negative" | "missing"> & {
  label: string;
  /** Formatted amount, e.g. "1,250 ₾", "−120 ₾", "≤ 340 ₾", "—". */
  amountText: string;
  /** Basis tag, e.g. "ფაქტობრივი" / "შეფასება" / "აკლია". */
  basisText?: string;
  /** Muted line under the row, e.g. why a cost is missing. */
  note?: string;
};

/** start = revenue chart-1, subtract = a cost in grey, total = profit chart-3 (a loss chart-2), as in the monthly chart. */
function barColor(row: WaterfallRow) {
  if (row.kind === "subtract") return TONE_COLOR.muted;
  if (row.kind === "total") return row.negative ? TONE_COLOR.negative : TONE_COLOR.secondary;
  return row.negative ? TONE_COLOR.negative : TONE_COLOR.primary;
}

const clampPct = (v: number) => Math.min(100, Math.max(0, v));

/**
 * Server-rendered HTML waterfall, revenue down to profit: wraps long Georgian labels, keeps every
 * amount as text (no tooltip needed) and works without JavaScript. Phones get label and amount on
 * one line with the bar underneath; from sm the three sit in one row.
 *
 * Pass the geometry's `zeroPct`: when a loss pushes the scale below zero, a zero line shows where
 * nothing is.
 */
export function Waterfall({
  rows,
  zeroPct,
  ariaLabel,
  className,
}: {
  rows: WaterfallRow[];
  zeroPct?: number;
  ariaLabel?: string;
  className?: string;
}) {
  return (
    <ol aria-label={ariaLabel} className={cn("flex flex-col gap-2.5", className)}>
      {rows.map((row) => (
        <li
          key={row.key}
          className={cn(
            "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 sm:grid-cols-[minmax(0,10rem)_minmax(0,1fr)_auto]",
            row.kind === "total" && "border-t border-border pt-2.5",
          )}
        >
          <span className="min-w-0 text-sm [overflow-wrap:anywhere] sm:col-start-1 sm:row-start-1">
            <span className={row.kind === "subtract" ? "text-foreground-muted" : "font-medium"}>{row.label}</span>
            {row.basisText && (
              <span className="ml-1.5 inline-flex rounded bg-border/60 px-1.5 py-0.5 align-middle text-[11px] font-medium whitespace-nowrap text-foreground-muted">
                {row.basisText}
              </span>
            )}
          </span>
          <span
            className={cn(
              "text-right text-sm whitespace-nowrap tabular-nums sm:col-start-3 sm:row-start-1",
              row.kind === "total" ? "font-semibold" : "font-medium",
              row.negative && "text-critical",
            )}
          >
            {row.amountText}
          </span>
          <div aria-hidden className="relative col-span-2 h-3 rounded-sm bg-border/40 sm:col-2 sm:row-start-1">
            {zeroPct !== undefined && zeroPct > 0 && (
              <span className="absolute inset-y-0 w-px bg-foreground-muted/60" style={{ left: `${clampPct(zeroPct)}%` }} />
            )}
            {!row.missing && row.widthPct > 0 && (
              <span
                className="absolute inset-y-0 rounded-[3px]"
                style={{
                  left: `${clampPct(row.leftPct)}%`,
                  width: `${clampPct(row.widthPct)}%`,
                  minWidth: 2,
                  background: barColor(row),
                }}
              />
            )}
          </div>
          {row.note && (
            <span className="col-span-2 text-xs text-foreground-muted [overflow-wrap:anywhere] sm:col-span-3">{row.note}</span>
          )}
        </li>
      ))}
    </ol>
  );
}
