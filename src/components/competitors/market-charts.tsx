"use client";

import {
  Area, AreaChart, Bar, BarChart, CartesianGrid, ReferenceArea, ReferenceLine, ResponsiveContainer, Scatter, ScatterChart, Tooltip, XAxis, YAxis,
} from "recharts";

/**
 * Market charts. Colours follow the app's validated chart tokens: --chart-1 for competitors, --chart-2
 * only for OUR price (the one mark the reader should find), series 3-5 for extra advertisers and a
 * muted grey for "Other". Grids are solid hairlines; marks are thin; tooltips enhance, the numbers
 * are always also in text next to the chart.
 */

const AXIS_TICK = { fontSize: 12, fill: "var(--foreground-muted)" };
const TOOLTIP_STYLE = { background: "var(--surface)", border: "1px solid var(--border)", borderRadius: 8, fontSize: 12 };

export type PricePoint = { name: string; price: number };

/** Every single-camera price per advertiser on one axis, with the middle half shaded and our price marked. */
export function PriceStripChart({
  points,
  advertisers,
  p25,
  median,
  p75,
  ours,
}: {
  points: PricePoint[];
  advertisers: string[];
  p25: number | null;
  median: number | null;
  p75: number | null;
  ours: { label: string; priceGel: number } | null;
}) {
  const values = [...points.map((p) => p.price), ...(ours ? [ours.priceGel] : [])];
  const lo = Math.max(0, Math.floor((Math.min(...values) * 0.85) / 10) * 10);
  const hi = Math.ceil((Math.max(...values) * 1.1) / 10) * 10;
  const height = 56 + advertisers.length * 34;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-foreground-muted">
        <span className="inline-flex items-center gap-1.5">
          <span className="size-2.5 rounded-full" style={{ background: "var(--chart-1)" }} aria-hidden /> Competitor price
        </span>
        {ours && (
          <span className="inline-flex items-center gap-1.5">
            <span className="h-3 w-0.5" style={{ background: "var(--chart-2)" }} aria-hidden /> Our price ({ours.priceGel} ₾)
          </span>
        )}
        {p25 !== null && p75 !== null && points.length >= 4 && (
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-4 rounded-sm" style={{ background: "var(--chart-1)", opacity: 0.12 }} aria-hidden /> Middle half of the market
          </span>
        )}
      </div>
      <ResponsiveContainer width="100%" height={height}>
        <ScatterChart margin={{ top: 8, right: 16, left: 0, bottom: 4 }}>
          <CartesianGrid stroke="var(--border)" horizontal={false} />
          <XAxis type="number" dataKey="price" domain={[lo, hi]} tick={AXIS_TICK} tickLine={false} axisLine={{ stroke: "var(--border)" }} unit=" ₾" />
          <YAxis
            type="category"
            dataKey="name"
            allowDuplicatedCategory={false}
            ticks={advertisers}
            tick={AXIS_TICK}
            tickLine={false}
            axisLine={false}
            width={112}
            tickFormatter={(v: string) => (v.length > 16 ? `${v.slice(0, 15)}…` : v)}
          />
          {p25 !== null && p75 !== null && points.length >= 4 && <ReferenceArea x1={p25} x2={p75} fill="var(--chart-1)" fillOpacity={0.08} />}
          {median !== null && points.length >= 3 && <ReferenceLine x={median} stroke="var(--foreground-muted)" strokeWidth={1} />}
          {ours && <ReferenceLine x={ours.priceGel} stroke="var(--chart-2)" strokeWidth={2} />}
          <Tooltip
            cursor={false}
            contentStyle={TOOLTIP_STYLE}
            labelStyle={{ color: "var(--foreground)" }}
            formatter={(value, name) => (name === "price" ? [`${Number(value)} ₾`, "Price"] : [String(value), "Advertiser"])}
          />
          <Scatter data={points} fill="var(--chart-1)" stroke="var(--surface)" strokeWidth={2} shape="circle" />
        </ScatterChart>
      </ResponsiveContainer>
    </div>
  );
}

const SERIES = ["var(--chart-1)", "var(--chart-3)", "var(--chart-4)", "var(--chart-5)"];
const OTHER = "color-mix(in srgb, var(--foreground-muted) 45%, transparent)";

/** Ads launched per week, stacked by advertiser (top 4 + Other). One series collapses to plain columns. */
export function LaunchesChart({ weeks, series }: { weeks: string[]; series: { name: string; perWeek: number[] }[] }) {
  const top = series.slice(0, 4);
  const rest = series.slice(4);
  const keys = [...top.map((s) => s.name), ...(rest.length ? ["Other"] : [])];
  const data = weeks.map((w, i) => ({
    week: new Date(`${w}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }),
    ...Object.fromEntries(top.map((s) => [s.name, s.perWeek[i] ?? 0])),
    ...(rest.length ? { Other: rest.reduce((sum, s) => sum + (s.perWeek[i] ?? 0), 0) } : {}),
  }));
  return (
    <div className="flex flex-col gap-2">
      {keys.length > 1 && (
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-foreground-muted">
          {keys.map((k, i) => (
            <span key={k} className="inline-flex min-w-0 items-center gap-1.5">
              <span className="size-2.5 shrink-0 rounded-sm" style={{ background: k === "Other" ? OTHER : SERIES[i] }} aria-hidden />
              <span className="truncate">{k}</span>
            </span>
          ))}
        </div>
      )}
      <ResponsiveContainer width="100%" height={200}>
        <BarChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
          <CartesianGrid stroke="var(--border)" vertical={false} />
          <XAxis dataKey="week" tick={AXIS_TICK} tickLine={false} axisLine={{ stroke: "var(--border)" }} minTickGap={8} />
          <YAxis tick={AXIS_TICK} tickLine={false} axisLine={false} width={28} allowDecimals={false} />
          <Tooltip contentStyle={TOOLTIP_STYLE} labelStyle={{ color: "var(--foreground)" }} cursor={{ fill: "var(--border)", opacity: 0.3 }} />
          {keys.map((k, i) => (
            <Bar
              key={k}
              dataKey={k}
              stackId="launches"
              fill={k === "Other" ? OTHER : SERIES[i]}
              stroke="var(--surface)"
              strokeWidth={keys.length > 1 ? 2 : 0}
              maxBarSize={24}
              radius={i === keys.length - 1 ? [4, 4, 0, 0] : 0}
            />
          ))}
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

/** Live ads per day from complete daily page walks. */
export function ActiveAdsChart({ days }: { days: { day: string; active: number }[] }) {
  return (
    <ResponsiveContainer width="100%" height={160}>
      <AreaChart data={days} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
        <CartesianGrid stroke="var(--border)" vertical={false} />
        <XAxis dataKey="day" tick={AXIS_TICK} tickLine={false} axisLine={{ stroke: "var(--border)" }} minTickGap={24} tickFormatter={(d: string) => d.slice(5)} />
        <YAxis tick={AXIS_TICK} tickLine={false} axisLine={false} width={28} allowDecimals={false} />
        <Tooltip contentStyle={TOOLTIP_STYLE} labelStyle={{ color: "var(--foreground)" }} formatter={(v) => [String(v), "Live ads"]} />
        <Area type="monotone" dataKey="active" stroke="var(--chart-1)" strokeWidth={2} fill="var(--chart-1)" fillOpacity={0.1} dot={false} />
      </AreaChart>
    </ResponsiveContainer>
  );
}
