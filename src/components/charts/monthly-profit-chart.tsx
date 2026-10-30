"use client";

import { useMemo } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Rectangle,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
  type BarShapeProps,
  type TooltipContentProps,
} from "recharts";
import { cn } from "@/lib/utils";
import { HOME_LABELS } from "@/lib/dashboard/labels";
import { ChartLegend, TooltipCard, type LegendItem } from "@/components/charts/legend";
import {
  AXIS_LINE,
  AXIS_TICK,
  BAR_MAX,
  CHART_BOX,
  CURSOR_FILL,
  GRID,
  TONE_COLOR,
  edgeTick,
  gelText,
  gelTick,
  pickTicks,
} from "@/components/charts/theme";

/** One Tbilisi month of the P&L. Plain numbers and strings only: it crosses into the client. */
export type MonthlyProfitPoint = {
  key: string;
  /** Axis text, e.g. "ოქტ". */
  label: string;
  /** Tooltip heading; defaults to `label`. */
  title?: string;
  /** The current month, still running. */
  partial: boolean;
  revenueGel: number;
  /** null = can't be computed (e.g. no exchange rate for the ad spend). */
  profitGel: number | null;
  /** Some cost is unknown, so the real profit is at most this. */
  incomplete: boolean;
};

export type MonthlyProfitLabels = {
  revenue: string;
  profit: string;
  /** Legend/tooltip name for a month below zero. */
  loss: string;
  /** Legend key and tooltip note for a profit that is only an upper bound. */
  incomplete: string;
  /** Tooltip text when profit can't be computed. */
  unknown: string;
  /** Tooltip note on the running month. */
  partial: string;
};

const DEFAULT_LABELS: MonthlyProfitLabels = {
  revenue: HOME_LABELS.pnl.series.revenue,
  profit: HOME_LABELS.pnl.series.profit,
  loss: HOME_LABELS.pnl.loss,
  incomplete: HOME_LABELS.common.incomplete,
  unknown: HOME_LABELS.common.unknown,
  partial: HOME_LABELS.pnl.soFar,
};

type Row = { key: string; title: string; partial: boolean; incomplete: boolean; revenue: number; profit: number | null };

/** An upper-bound profit is drawn half-strength: it is a ceiling, not a measurement. */
const INCOMPLETE_OPACITY = 0.5;

function profitTone(profit: number | null) {
  return profit !== null && profit < 0 ? TONE_COLOR.negative : TONE_COLOR.secondary;
}

/** Rounds the data end of each bar: the top above zero, the bottom below it. */
function profitShape(props: BarShapeProps) {
  const row = props.payload as Row | undefined;
  const negative = (row?.profit ?? 0) < 0;
  return (
    <Rectangle
      x={props.x}
      y={props.y}
      width={props.width}
      height={props.height}
      fill={profitTone(row?.profit ?? null)}
      fillOpacity={row?.incomplete ? INCOMPLETE_OPACITY : 1}
      radius={negative ? [0, 0, 4, 4] : [4, 4, 0, 0]}
    />
  );
}

/**
 * Revenue next to profit per month, from the month orders started being tracked. Revenue is
 * chart-1; profit is chart-3, or chart-2 for a loss (a warm/cool pair reads as opposite), so
 * polarity never depends on a status colour. A missing profit draws no bar; the tooltip and
 * the figure's table say why.
 */
export function MonthlyProfitChart({
  points,
  labels = DEFAULT_LABELS,
}: {
  points: MonthlyProfitPoint[];
  /** Defaults to the Georgian dictionary (lib/dashboard/labels). */
  labels?: MonthlyProfitLabels;
}) {
  const rows = useMemo<Row[]>(
    () =>
      points.map((p) => ({
        key: p.key,
        title: p.title ?? p.label,
        partial: p.partial,
        incomplete: p.incomplete,
        revenue: p.revenueGel,
        profit: p.profitGel,
      })),
    [points],
  );
  const axisLabels = useMemo(() => new Map(points.map((p) => [p.key, p.label])), [points]);
  const ticks = useMemo(() => pickTicks(points.map((p) => p.key)), [points]);
  const Tick = useMemo(() => edgeTick(axisLabels), [axisLabels]);

  const anyLoss = rows.some((r) => r.profit !== null && r.profit < 0);
  const anyIncomplete = rows.some((r) => r.incomplete && r.profit !== null);
  const legend: LegendItem[] = [
    { key: "revenue", label: labels.revenue, color: TONE_COLOR.primary },
    { key: "profit", label: labels.profit, color: TONE_COLOR.secondary },
    ...(anyLoss ? [{ key: "loss", label: labels.loss, color: TONE_COLOR.negative }] : []),
    ...(anyIncomplete
      ? [{ key: "incomplete", label: labels.incomplete, color: TONE_COLOR.secondary, opacity: INCOMPLETE_OPACITY }]
      : []),
  ];

  function renderTooltip({ active, payload }: TooltipContentProps) {
    const row = active ? (payload?.[0]?.payload as Row | undefined) : undefined;
    if (!row) return null;
    const notes = [row.partial ? labels.partial : null, row.incomplete ? labels.incomplete : null].filter(Boolean);
    const profitValue =
      row.profit === null ? labels.unknown : row.incomplete ? HOME_LABELS.pnl.atMost(gelText(row.profit)) : gelText(row.profit);
    return (
      <TooltipCard
        title={row.title}
        note={notes.length ? notes.join(" · ") : undefined}
        rows={[
          { key: "revenue", label: labels.revenue, value: gelText(row.revenue), color: TONE_COLOR.primary },
          {
            key: "profit",
            label: row.profit !== null && row.profit < 0 ? labels.loss : labels.profit,
            value: profitValue,
            color: profitTone(row.profit),
            opacity: row.incomplete ? INCOMPLETE_OPACITY : undefined,
          },
        ]}
      />
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <ChartLegend items={legend} />
      <div className={cn(CHART_BOX.main, "w-full min-w-0")}>
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={rows} margin={{ top: 8, right: 8, left: 0, bottom: 0 }} barGap={2}>
            <CartesianGrid {...GRID} />
            <XAxis dataKey="key" ticks={ticks} interval={0} tick={Tick} tickLine={false} axisLine={AXIS_LINE} />
            <YAxis
              tick={AXIS_TICK}
              tickLine={false}
              axisLine={false}
              width={44}
              tickFormatter={gelTick}
              domain={[(dataMin: number) => Math.min(0, dataMin), (dataMax: number) => Math.max(dataMax, 100)]}
            />
            {anyLoss && <ReferenceLine y={0} stroke="var(--foreground-muted)" strokeOpacity={0.6} />}
            <Tooltip cursor={CURSOR_FILL} isAnimationActive={false} content={renderTooltip} />
            <Bar dataKey="revenue" name={labels.revenue} fill={TONE_COLOR.primary} radius={[4, 4, 0, 0]} maxBarSize={BAR_MAX} />
            <Bar dataKey="profit" name={labels.profit} fill={TONE_COLOR.secondary} maxBarSize={BAR_MAX} shape={profitShape} />
          </BarChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}
