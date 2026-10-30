"use client";

import { useMemo } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Rectangle,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
  type BarShapeProps,
  type TooltipContentProps,
} from "recharts";
import { cn } from "@/lib/utils";
import { HOME_LABELS } from "@/lib/dashboard/labels";
import { TooltipCard } from "@/components/charts/legend";
import {
  AXIS_LINE,
  AXIS_TICK,
  BAR_MAX,
  CHART_BOX,
  CURSOR_FILL,
  GRID,
  OUT_OF_PERIOD_OPACITY,
  TONE_COLOR,
  countText,
  countTick,
  edgeTick,
  gelText,
  gelTick,
  nativeText,
  pickTicks,
} from "@/components/charts/theme";

/** One ad-account day. Plain numbers and strings only: it crosses into the client. */
export type AdsDailyPoint = {
  key: string;
  /** Axis text, e.g. "30 ოქტ". */
  label: string;
  /** Tooltip heading; defaults to `label`. */
  title?: string;
  /** False for faded context days before the chosen period. Defaults to true. */
  inPeriod?: boolean;
  /** Spend converted to lari; null when that day has no exchange rate. */
  spendGel: number | null;
  /** Spend in the ad account's own currency. */
  spendNative: number;
  /** Meta's "messaging conversations started". */
  metaChats: number;
};

export type AdsDailyLabels = {
  /** Panel titles. */
  spend: string;
  chats: string;
  /** Shown when some day has no rate, so the spend panel falls back to the account currency. */
  noRate: string;
};

const DEFAULT_LABELS: AdsDailyLabels = {
  spend: HOME_LABELS.ads.series.spend,
  chats: HOME_LABELS.ads.series.metaChats,
  noRate: HOME_LABELS.ads.noRate,
};

const SPEND_COLOR = TONE_COLOR.primary;
const CHATS_COLOR = TONE_COLOR.secondary;
const Y_WIDTH = 40; // same on both panels so their bars line up

type Row = { key: string; title: string; inPeriod: boolean; spend: number; chats: number };

function fadedOutsidePeriod(props: BarShapeProps) {
  const row = props.payload as Row | undefined;
  return (
    <Rectangle
      x={props.x}
      y={props.y}
      width={props.width}
      height={props.height}
      fill={props.fill}
      fillOpacity={row && !row.inPeriod ? OUT_OF_PERIOD_OPACITY : 1}
      radius={[4, 4, 0, 0]}
    />
  );
}

/**
 * Daily ad spend and Meta chats as two small charts sharing one x-axis and one hover (syncId),
 * never one chart with two y-scales: two scales on one plot invent a correlation.
 *
 * Spend is in lari when every day with spend has a rate; otherwise the whole panel switches to
 * the account currency, because lari and dollars must never share an axis or a sum.
 */
export function AdsDailyChart({
  points,
  currency,
  labels = DEFAULT_LABELS,
}: {
  points: AdsDailyPoint[];
  /** ISO code of the ad account's currency, e.g. "USD" (used only when a day has no lari rate). */
  currency: string;
  /** Defaults to the Georgian dictionary (lib/dashboard/labels). */
  labels?: AdsDailyLabels;
}) {
  const inGel = points.every((p) => p.spendGel !== null || p.spendNative === 0);
  const rows = useMemo<Row[]>(
    () =>
      points.map((p) => ({
        key: p.key,
        title: p.title ?? p.label,
        inPeriod: p.inPeriod ?? true,
        spend: inGel ? (p.spendGel ?? 0) : p.spendNative,
        chats: p.metaChats,
      })),
    [points, inGel],
  );
  const axisLabels = useMemo(() => new Map(points.map((p) => [p.key, p.label])), [points]);
  const ticks = useMemo(() => pickTicks(points.map((p) => p.key)), [points]);
  const Tick = useMemo(() => edgeTick(axisLabels), [axisLabels]);

  const money = (v: number) => (inGel ? gelText(v) : nativeText(v, currency));
  const moneyTick = (v: number) => (inGel ? gelTick(v) : nativeText(v, currency, true));
  const spendTotal = rows.reduce((sum, r) => (r.inPeriod ? sum + r.spend : sum), 0);
  const chatsTotal = rows.reduce((sum, r) => (r.inPeriod ? sum + r.chats : sum), 0);

  // Both values in the top panel's card; the bottom panel only shows its cursor (same index).
  function renderTooltip({ active, payload }: TooltipContentProps) {
    const row = active ? (payload?.[0]?.payload as Row | undefined) : undefined;
    if (!row) return null;
    return (
      <TooltipCard
        title={row.title}
        rows={[
          { key: "spend", label: labels.spend, value: money(row.spend), color: SPEND_COLOR },
          { key: "chats", label: labels.chats, value: countText(row.chats), color: CHATS_COLOR },
        ]}
      />
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-col gap-1">
        <p className="flex flex-wrap items-baseline justify-between gap-x-3 text-xs text-foreground-muted">
          <span className="min-w-0 [overflow-wrap:anywhere]">{labels.spend}</span>
          <span className="font-medium whitespace-nowrap text-foreground tabular-nums">{money(spendTotal)}</span>
        </p>
        {!inGel && <p className="text-xs text-foreground-muted [overflow-wrap:anywhere]">{labels.noRate}</p>}
        <div className={cn(CHART_BOX.small, "w-full min-w-0")}>
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={rows} syncId="home-ads-daily" margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
              <CartesianGrid {...GRID} />
              <XAxis dataKey="key" hide />
              <YAxis
                tick={AXIS_TICK}
                tickLine={false}
                axisLine={false}
                width={Y_WIDTH}
                tickCount={3}
                tickFormatter={moneyTick}
                domain={[0, (dataMax: number) => Math.max(dataMax, 1)]}
              />
              <Tooltip cursor={CURSOR_FILL} isAnimationActive={false} content={renderTooltip} />
              <Bar dataKey="spend" name={labels.spend} fill={SPEND_COLOR} maxBarSize={BAR_MAX} shape={fadedOutsidePeriod} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </div>
      <div className="flex flex-col gap-1">
        <p className="flex flex-wrap items-baseline justify-between gap-x-3 text-xs text-foreground-muted">
          <span className="min-w-0 [overflow-wrap:anywhere]">{labels.chats}</span>
          <span className="font-medium whitespace-nowrap text-foreground tabular-nums">{countText(chatsTotal)}</span>
        </p>
        <div className={cn(CHART_BOX.small, "w-full min-w-0")}>
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={rows} syncId="home-ads-daily" margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
              <CartesianGrid {...GRID} />
              <XAxis dataKey="key" ticks={ticks} interval={0} tick={Tick} tickLine={false} axisLine={AXIS_LINE} />
              <YAxis
                tick={AXIS_TICK}
                tickLine={false}
                axisLine={false}
                width={Y_WIDTH}
                tickCount={3}
                allowDecimals={false}
                tickFormatter={countTick}
                domain={[0, (dataMax: number) => Math.max(dataMax, 2)]}
              />
              <Tooltip cursor={CURSOR_FILL} isAnimationActive={false} content={() => null} />
              <Bar dataKey="chats" name={labels.chats} fill={CHATS_COLOR} maxBarSize={BAR_MAX} shape={fadedOutsidePeriod} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </div>
    </div>
  );
}
