import { createElement } from "react";

/**
 * One look for the Home charts, server HTML and recharts alike. No "use client" and no server
 * imports, so both kinds of chart can use it. Every visible word comes from the caller (the
 * Georgian dictionary); this file holds only colours, sizes and number formats.
 *
 * Colours were checked with the dataviz validator against this app's real surfaces (light
 * #ffffff, dark #14171c). Only chart-1/2/3 stay apart in EVERY pairing in both modes; with 4+
 * hues some pair fails, e.g. chart-3 next to chart-5 is ΔE 1.6 for deutan readers in dark mode.
 * Segments of zero drop out of a stack, so any two tones can end up touching. That is why there
 * are three hue roles plus one grey, and why --success/--warning/--critical never appear here:
 * those mean state, not series.
 */

export type SeriesTone = "primary" | "secondary" | "negative" | "muted";

/** De-emphasis grey. Opaque on purpose: a see-through fill lets gridlines show through a bar. */
export const MUTED_FILL = "color-mix(in srgb, var(--foreground-muted) 55%, var(--surface))";
/** The same grey for thin lines (sparklines): a 1.5px stroke needs ≥3:1 to be seen (3.2 light, 4.0 dark). */
export const MUTED_LINE = "color-mix(in srgb, var(--foreground-muted) 70%, var(--surface))";

/** chart-1 = the main measure, chart-3 = the second positive one, chart-2 = loss/lost, grey = context. */
export const TONE_COLOR: Record<SeriesTone, string> = {
  primary: "var(--chart-1)",
  secondary: "var(--chart-3)",
  negative: "var(--chart-2)",
  muted: MUTED_FILL,
};

/** Order outcomes stack in, bottom to top, and the legend order (it mirrors the stack). */
export const OUTCOME_KEYS = ["delivered", "pending", "lost", "cancelled"] as const;
export type OutcomeKey = (typeof OUTCOME_KEYS)[number];
export const OUTCOME_TONE: Record<OutcomeKey, SeriesTone> = {
  delivered: "primary",
  pending: "secondary",
  lost: "negative",
  cancelled: "muted",
};

/**
 * Plot boxes. A fixed height (the x-axis band included) keeps the page from jumping while a
 * chart measures itself, and the skeletons use the same classes so the two can't drift apart.
 */
export const CHART_BOX = {
  main: "h-[200px] lg:h-[240px]",
  small: "h-[110px]",
} as const;
export type ChartSize = keyof typeof CHART_BOX;
export const CHART_HEIGHT = { phone: 200, desktop: 240, small: 110 } as const;

/** A 360px phone fits about five Georgian date labels ("30 ოქტ") without overlap. */
export const MAX_X_TICKS = 5;
/** Thin bars: never fill the slot, cap the thickness. */
export const BAR_MAX = 24;
/** Gap between touching bars and stack segments, drawn in the surface colour. */
export const SURFACE_GAP = { stroke: "var(--surface)", strokeWidth: 2 } as const;

export const AXIS_TICK = { fontSize: 12, fill: "var(--foreground-muted)" } as const;
export const AXIS_LINE = { stroke: "var(--border)" } as const;
/** Solid hairline, horizontal only: dashes read as a threshold or a forecast. */
export const GRID = { stroke: "var(--border)", vertical: false } as const;
export const TOOLTIP_STYLE = {
  background: "var(--surface)",
  border: "1px solid var(--border)",
  borderRadius: 8,
  fontSize: 12,
  color: "var(--foreground)",
} as const;
export const CURSOR_FILL = { fill: "var(--border)", opacity: 0.35 } as const;
/** Days outside the chosen period stay as context, dimmed. */
export const OUT_OF_PERIOD_OPACITY = 0.35;

/**
 * At most `max` evenly spread keys, always keeping the first and the last so the reader sees
 * the span the chart covers. Fewer keys than `max` come back unchanged.
 */
export function pickTicks<T>(keys: readonly T[], max: number = MAX_X_TICKS): T[] {
  const n = keys.length;
  if (n <= max) return [...keys];
  if (max <= 1) return n ? [keys[n - 1]] : [];
  const picked: T[] = [];
  let last = -1;
  for (let i = 0; i < max; i++) {
    const index = Math.round((i * (n - 1)) / (max - 1));
    if (index !== last) picked.push(keys[index]);
    last = index;
  }
  return picked;
}

// en-US grouping and a ₾ sign, as everywhere else in the app; built once, they are not cheap.
const GEL_COMPACT = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "GEL",
  currencyDisplay: "narrowSymbol",
  notation: "compact",
  minimumFractionDigits: 0,
  maximumFractionDigits: 1,
});
const COUNT_COMPACT = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const COUNT_FULL = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const AMOUNT_WHOLE = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const AMOUNT_CENTS = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Y-axis money tick: "₾950", "₾1.2K". Compact keeps the axis narrow on a phone. */
export function gelTick(value: number): string {
  return GEL_COMPACT.format(value);
}

/** Y-axis count tick: "12", "1.2K". */
export function countTick(value: number): string {
  return COUNT_COMPACT.format(value);
}

/** Tooltip/legend count: "1,250". */
export function countText(value: number): string {
  return COUNT_FULL.format(value);
}

/** Tooltip money: "1,250 ₾", "7.50 ₾" (cents only when there are any). */
export function gelText(value: number): string {
  return `${Number.isInteger(value) ? AMOUNT_WHOLE.format(value) : AMOUNT_CENTS.format(value)} ₾`;
}

/** Money in an ad account's own currency ("$12.30"); falls back to "12.30 XYZ" for a code Intl rejects. */
export function nativeText(value: number, currency: string, compact = false): string {
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency,
      currencyDisplay: "narrowSymbol",
      ...(compact ? { notation: "compact", maximumFractionDigits: 1 } : {}),
    }).format(value);
  } catch {
    return `${compact ? COUNT_COMPACT.format(value) : AMOUNT_CENTS.format(value)} ${currency}`;
  }
}

type EdgeTickProps = {
  x: number | string;
  y: number | string;
  index: number;
  visibleTicksCount: number;
  payload: { value: unknown };
};

/**
 * X-axis tick renderer for category axes whose ticks come from `pickTicks`: the first label is
 * anchored at its start and the last at its end, so neither spills past the plot and gets cut
 * off on a narrow phone. `labels` maps a bucket key to its display text.
 */
export function edgeTick(labels: ReadonlyMap<string, string>) {
  return function EdgeTick(props: EdgeTickProps) {
    const key = String(props.payload.value);
    const anchor = props.index === 0 ? "start" : props.index === props.visibleTicksCount - 1 ? "end" : "middle";
    return createElement(
      "text",
      // dy 0.71em puts the text's top at y, as recharts' own tick (verticalAnchor "start") does.
      { x: props.x, y: props.y, dy: "0.71em", textAnchor: anchor, fontSize: AXIS_TICK.fontSize, fill: AXIS_TICK.fill },
      labels.get(key) ?? key,
    );
  };
}
