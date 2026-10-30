"use client";

import { useMemo, useState } from "react";
import {
  Bar,
  BarChart,
  BarStack,
  CartesianGrid,
  Rectangle,
  ReferenceArea,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
  type BarShapeProps,
  type TooltipContentProps,
} from "recharts";
import { cn } from "@/lib/utils";
import { HOME_LABELS } from "@/lib/dashboard/labels";
import { ChartLegend, TooltipCard } from "@/components/charts/legend";
import {
  AXIS_LINE,
  AXIS_TICK,
  BAR_MAX,
  CHART_BOX,
  CURSOR_FILL,
  GRID,
  OUTCOME_KEYS,
  OUTCOME_TONE,
  OUT_OF_PERIOD_OPACITY,
  SURFACE_GAP,
  TONE_COLOR,
  countText,
  countTick,
  edgeTick,
  gelText,
  gelTick,
  pickTicks,
  type OutcomeKey,
} from "@/components/charts/theme";

/** One day (or ISO week, for 90 days) of orders. Plain numbers and strings only: it crosses into the client. */
export type SalesTrendPoint = {
  key: string;
  /** Axis text, e.g. "30 ოქტ". */
  label: string;
  /** Tooltip heading; defaults to `label` (a week can spell out its range here). */
  title?: string;
  /** Today's (or this week's) bucket, still filling up. */
  partial: boolean;
  /** False for the context days before the chosen period; they are drawn faded. */
  inPeriod: boolean;
  /**
   * False before orders were recorded at all (the tracking start, 24 Oct 2026): no bar, a shaded
   * band instead, so an untracked day never reads as a day with no sales. Defaults to true.
   */
  tracked?: boolean;
  delivered: number;
  pending: number;
  cancelled: number;
  lost: number;
  deliveredGel: number;
  pendingGel: number;
  cancelledGel: number;
  lostGel: number;
};

/** Every word the chart shows; defaults come from the Georgian dictionary (lib/dashboard/labels). */
export type SalesTrendLabels = {
  series: Record<OutcomeKey, string>;
  /** Toggle buttons: order count vs money. */
  count: string;
  gel: string;
  /** aria-label of the toggle group. */
  modeLabel: string;
  /** Tooltip note on a bucket that is still filling up. */
  partial: string;
  /** Tooltip note on a faded context bucket. */
  outOfPeriod: string;
  /** Legend key for the shaded band and tooltip note on days before orders were recorded. */
  untracked: string;
};

const SALES = HOME_LABELS.sales;
const DAY_LABELS: SalesTrendLabels = {
  series: SALES.series,
  count: SALES.toggle.count,
  gel: SALES.toggle.gel,
  modeLabel: SALES.show,
  partial: SALES.todayPartial,
  outOfPeriod: SALES.outsidePeriod,
  untracked: SALES.beforeTracking,
};
// "today, not over yet" is wrong for a week; the generic "unfinished" fits.
const WEEK_LABELS: SalesTrendLabels = { ...DAY_LABELS, partial: HOME_LABELS.chart.partialBucket };

type Mode = "count" | "gel";
type Row = { key: string; title: string; partial: boolean; inPeriod: boolean; tracked: boolean } & Record<OutcomeKey, number>;

/** The "not recorded yet" band: background, not a mark, so a light see-through grey is right. */
const UNTRACKED_FILL = "var(--border)";
const UNTRACKED_OPACITY = 0.5;

const GEL_FIELD: Record<OutcomeKey, "deliveredGel" | "pendingGel" | "lostGel" | "cancelledGel"> = {
  delivered: "deliveredGel",
  pending: "pendingGel",
  lost: "lostGel",
  cancelled: "cancelledGel",
};

/** Faded fill for context days; the stack's rounded top comes from BarStack's clip, not from here. */
function fadedOutsidePeriod(props: BarShapeProps) {
  const row = props.payload as Row | undefined;
  return (
    <Rectangle
      x={props.x}
      y={props.y}
      width={props.width}
      height={props.height}
      fill={props.fill}
      stroke={props.stroke}
      strokeWidth={props.strokeWidth}
      fillOpacity={row && !row.inPeriod ? OUT_OF_PERIOD_OPACITY : 1}
    />
  );
}

/**
 * Orders per Tbilisi day, stacked by outcome, with a count ↔ ₾ switch. Stack order and colours
 * are fixed (delivered, pending, lost, cancelled = chart-1, chart-3, chart-2, grey) so a missing
 * outcome never repaints the others, and only validated colour pairs ever touch.
 *
 * Wrap it in ChartFigure: the figure carries the takeaway and the full table (both count and ₾),
 * which is also what makes the paler hues legal (relief for <3:1 marks in light mode).
 */
export function SalesTrendChart({
  points,
  unit = "day",
  labels: labelsProp,
}: {
  points: SalesTrendPoint[];
  /** "week" for the 90-day view: tooltips then read "26 ოქტ-ის კვირა" unless a point has its own title. */
  unit?: "day" | "week";
  labels?: SalesTrendLabels;
}) {
  const labels = labelsProp ?? (unit === "week" ? WEEK_LABELS : DAY_LABELS);
  const [mode, setMode] = useState<Mode>("count");

  const rows = useMemo<Row[]>(
    () =>
      points.map((p) => {
        const tracked = p.tracked ?? true;
        const value = (k: OutcomeKey) => (!tracked ? 0 : mode === "count" ? p[k] : p[GEL_FIELD[k]]);
        return {
          key: p.key,
          title: p.title ?? (unit === "week" ? SALES.weekOf(p.label) : p.label),
          partial: p.partial,
          inPeriod: p.inPeriod,
          tracked,
          delivered: value("delivered"),
          pending: value("pending"),
          lost: value("lost"),
          cancelled: value("cancelled"),
        };
      }),
    [points, mode, unit],
  );
  const axisLabels = useMemo(() => new Map(points.map((p) => [p.key, p.label])), [points]);
  const ticks = useMemo(() => pickTicks(points.map((p) => p.key)), [points]);
  const Tick = useMemo(() => edgeTick(axisLabels), [axisLabels]);

  // Tracking starts once, so the untracked buckets are one run at the start of the chart.
  const untracked = rows.filter((r) => !r.tracked);

  const valueText = mode === "count" ? countText : gelText;
  // Legend totals cover the chosen period only, so they agree with the figures above the chart.
  const totals = OUTCOME_KEYS.map((k) => rows.reduce((sum, r) => (r.inPeriod ? sum + r[k] : sum), 0));

  function renderTooltip({ active, payload }: TooltipContentProps) {
    const row = active ? (payload?.[0]?.payload as Row | undefined) : undefined;
    if (!row) return null;
    // Before tracking there is nothing to list: zeros would claim "no sales".
    if (!row.tracked) return <TooltipCard title={row.title} note={labels.untracked} rows={[]} />;
    const notes = [row.partial ? labels.partial : null, row.inPeriod ? null : labels.outOfPeriod].filter(Boolean);
    return (
      <TooltipCard
        title={row.title}
        note={notes.length ? notes.join(" · ") : undefined}
        rows={OUTCOME_KEYS.map((k) => ({
          key: k,
          label: labels.series[k],
          value: valueText(row[k]),
          color: TONE_COLOR[OUTCOME_TONE[k]],
        }))}
      />
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <ChartLegend
          items={[
            ...OUTCOME_KEYS.map((k, i) => ({
              key: k,
              label: labels.series[k],
              color: TONE_COLOR[OUTCOME_TONE[k]],
              value: valueText(totals[i]),
            })),
            ...(untracked.length
              ? [{ key: "untracked", label: labels.untracked, color: UNTRACKED_FILL, opacity: UNTRACKED_OPACITY }]
              : []),
          ]}
        />
        <div role="group" aria-label={labels.modeLabel} className="inline-flex shrink-0 rounded-md border border-border bg-surface p-0.5">
          {(["count", "gel"] as const).map((m) => (
            <button
              key={m}
              type="button"
              aria-pressed={mode === m}
              onClick={() => setMode(m)}
              className={cn(
                // 40px tall on touch screens, tablets included; compact only from lg.
                "min-h-10 rounded px-3 text-sm font-medium lg:min-h-0 lg:py-1 lg:text-xs",
                mode === m
                  ? "bg-accent text-accent-foreground"
                  : "text-foreground-muted hover:bg-border/40 hover:text-foreground active:bg-border/40",
              )}
            >
              {m === "count" ? labels.count : labels.gel}
            </button>
          ))}
        </div>
      </div>
      <div className={cn(CHART_BOX.main, "w-full min-w-0")}>
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={rows} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
            <CartesianGrid {...GRID} />
            <XAxis
              dataKey="key"
              ticks={ticks}
              interval={0}
              tick={Tick}
              tickLine={false}
              axisLine={AXIS_LINE}
            />
            <YAxis
              tick={AXIS_TICK}
              tickLine={false}
              axisLine={false}
              width={mode === "count" ? 28 : 44}
              allowDecimals={mode !== "count"}
              tickFormatter={mode === "count" ? countTick : gelTick}
              // A floor for the axis so one order doesn't fill the whole height, and an empty
              // period still draws a sensible scale.
              domain={[0, (dataMax: number) => Math.max(dataMax, mode === "count" ? 4 : 100)]}
            />
            {untracked.length > 0 && (
              <ReferenceArea
                x1={untracked[0].key}
                x2={untracked[untracked.length - 1].key}
                fill={UNTRACKED_FILL}
                fillOpacity={UNTRACKED_OPACITY}
                ifOverflow="hidden"
              />
            )}
            <Tooltip cursor={CURSOR_FILL} isAnimationActive={false} content={renderTooltip} />
            <BarStack radius={[4, 4, 0, 0]}>
              {OUTCOME_KEYS.map((k) => (
                <Bar
                  key={k}
                  dataKey={k}
                  name={labels.series[k]}
                  fill={TONE_COLOR[OUTCOME_TONE[k]]}
                  stroke={SURFACE_GAP.stroke}
                  strokeWidth={SURFACE_GAP.strokeWidth}
                  maxBarSize={BAR_MAX}
                  shape={fadedOutsidePeriod}
                />
              ))}
            </BarStack>
          </BarChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}
