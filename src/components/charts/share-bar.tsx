import Link from "next/link";
import { cn } from "@/lib/utils";
import { ChartLegend } from "@/components/charts/legend";
import { TONE_COLOR, countText, type SeriesTone } from "@/components/charts/theme";
import { HOME_LABELS } from "@/lib/dashboard/labels";

/**
 * Part-to-whole bars as server HTML: numbers live in the text, so nothing hides behind a
 * tooltip, long Georgian labels wrap, and no JavaScript is needed.
 */

const pctOf = (value: number, total: number) => (total > 0 ? Math.round((value / total) * 100) : 0);

export type ShareSegment = {
  key: string;
  label: string;
  value: number;
  /** Shown in the legend instead of the plain count, e.g. "12 (480 ₾)". */
  valueText?: string;
  /**
   * Colour by meaning, not by position: primary = the main good outcome, secondary = a lesser
   * one, negative = failures, muted = everything else (fold extra categories into one muted
   * "other"). A fixed tone per entity means a segment that drops to zero never repaints the rest,
   * and these three hues are the only ones that stay apart in every pairing (see ./theme).
   */
  tone: SeriesTone;
};

/**
 * One 100% bar split into segments, with a legend that carries each count and share. Zero
 * segments are left out of the bar but kept in the legend, so the reader sees "0" rather than a
 * missing category. Segments are separated by a 2px gap in the surface colour.
 */
export function ShareBar({
  segments,
  empty = HOME_LABELS.common.empty,
  showPercent = true,
  className,
}: {
  segments: ShareSegment[];
  /** Shown instead of the bar when everything is zero; defaults to the dictionary's. */
  empty?: string;
  showPercent?: boolean;
  className?: string;
}) {
  const total = segments.reduce((sum, s) => sum + Math.max(0, s.value), 0);
  if (total <= 0) return <p className={cn("text-sm text-foreground-muted", className)}>{empty}</p>;
  return (
    <div className={cn("flex flex-col gap-2", className)}>
      {/* The legend below is the readable version, so the bar itself is decorative. */}
      <div aria-hidden className="flex h-3 w-full gap-0.5 overflow-hidden rounded-full">
        {segments
          .filter((s) => s.value > 0)
          .map((s) => (
            <span
              key={s.key}
              className="h-full min-w-1"
              style={{ flexGrow: s.value, flexBasis: 0, background: TONE_COLOR[s.tone] }}
            />
          ))}
      </div>
      <ChartLegend
        items={segments.map((s) => ({
          key: s.key,
          label: s.label,
          color: TONE_COLOR[s.tone],
          value: `${s.valueText ?? countText(s.value)}${showPercent ? ` · ${pctOf(s.value, total)}%` : ""}`,
        }))}
      />
    </div>
  );
}

export type ShareRow = {
  key: string;
  label: string;
  value: number;
  /** Formatted value, e.g. "4" or "4 · 1,000 ₾". The share in % is appended. */
  valueText: string;
  href?: string;
};

/**
 * One single-hue bar per category (e.g. where orders came from): a list, not a stack, so many or
 * long-named categories still read on a phone. Bar length is the category's share of `total`
 * (defaults to the sum of the rows).
 */
export function ShareRows({
  rows,
  empty = HOME_LABELS.common.empty,
  total,
  className,
}: {
  rows: ShareRow[];
  /** Shown when there is nothing to split; defaults to the dictionary's. */
  empty?: string;
  total?: number;
  className?: string;
}) {
  const sum = total ?? rows.reduce((acc, r) => acc + Math.max(0, r.value), 0);
  if (!rows.length || sum <= 0) return <p className={cn("text-sm text-foreground-muted", className)}>{empty}</p>;
  return (
    <ul className={cn("flex flex-col gap-2.5", className)}>
      {rows.map((r) => {
        const pct = pctOf(r.value, sum);
        return (
          <li key={r.key} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1">
            <span className="min-w-0 text-sm [overflow-wrap:anywhere]">
              {r.href ? (
                // -my-3 + min-h-10: a thumb-sized target without adding visual height (tablets too, up to lg).
                <Link href={r.href} className="-my-3 inline-flex min-h-10 items-center text-accent hover:underline lg:my-0 lg:min-h-0">
                  {r.label}
                </Link>
              ) : (
                r.label
              )}
            </span>
            <span className="text-xs whitespace-nowrap text-foreground-muted tabular-nums">
              <span className="font-medium text-foreground">{r.valueText}</span> · {pct}%
            </span>
            <div aria-hidden className="col-span-2 h-2 w-full rounded-full bg-border/40">
              <div
                className="h-2 rounded-full"
                style={{ width: `${Math.max(r.value > 0 ? 2 : 0, Math.min(100, (r.value / sum) * 100))}%`, background: TONE_COLOR.primary }}
              />
            </div>
          </li>
        );
      })}
    </ul>
  );
}
