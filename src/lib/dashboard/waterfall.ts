/**
 * Geometry for the profit waterfall (Revenue − goods − delivery − COD fee − storage − ads
 * = profit), drawn as server-rendered HTML bars: each bar is a left offset and a width in
 * percent of one shared scale, so the UI only sets two inline styles per row.
 *
 * The scale spans from min(0, lowest running total) to max(0, highest), so a loss draws
 * to the left of a visible zero line instead of off the edge. A step whose amount is
 * unknown (null) draws nothing and leaves the running total where it was — the profit row
 * is then the caller's "≤ X / incomplete" figure, not something this module invents.
 */

export type WaterfallKind = "start" | "subtract" | "total";
/** start: revenue (from 0); subtract: a cost, as a positive amount; total: the result (from 0). */
export type WaterfallStep = { key: string; kind: WaterfallKind; amountGel: number | null };

export type WaterfallBar = {
  key: string;
  kind: WaterfallKind;
  amountGel: number | null;
  /** Running total before and after this step; null when the amount is unknown. */
  fromGel: number | null;
  toGel: number | null;
  /** Position on the shared scale, 0-100. */
  leftPct: number;
  widthPct: number;
  /** A start/total bar below zero: a loss (the UI colours it, with text-critical). */
  negative: boolean;
  /** Unknown amount: no bar. */
  missing: boolean;
  /** |amount| as a share of the first start (revenue), or null without positive revenue. */
  pctOfRevenue: number | null;
};

export type WaterfallGeometry = { bars: WaterfallBar[]; zeroPct: number; minGel: number; maxGel: number };

function isNum(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

const round2 = (value: number) => Math.round(value * 100) / 100;

/**
 * @param minWidthPct a non-zero amount is drawn at least this wide (default 1%), so a 7 ₾
 *   fee next to 250 ₾ of revenue is still visible; it never pushes a bar past 100%.
 */
export function waterfallGeometry(
  steps: readonly WaterfallStep[],
  opts: { minWidthPct?: number } = {},
): WaterfallGeometry {
  const minWidth = Math.max(0, Math.min(100, opts.minWidthPct ?? 1));
  let running = 0;
  let revenue: number | null = null;
  const spans: ({ from: number; to: number } | null)[] = [];

  for (const step of steps) {
    if (!isNum(step.amountGel)) {
      spans.push(null);
      continue;
    }
    const amount = step.amountGel;
    if (step.kind === "subtract") {
      spans.push({ from: running, to: running - amount });
      running -= amount;
    } else {
      if (step.kind === "start" && revenue === null) revenue = amount;
      spans.push({ from: 0, to: amount });
      running = amount;
    }
  }

  let minGel = 0;
  let maxGel = 0;
  for (const span of spans) {
    if (!span) continue;
    minGel = Math.min(minGel, span.from, span.to);
    maxGel = Math.max(maxGel, span.from, span.to);
  }
  const scale = maxGel - minGel || 1;
  const pctOf = (gel: number) => ((gel - minGel) / scale) * 100;

  const bars = steps.map((step, i): WaterfallBar => {
    const span = spans[i];
    if (!span) {
      return {
        key: step.key,
        kind: step.kind,
        amountGel: null,
        fromGel: null,
        toGel: null,
        leftPct: 0,
        widthPct: 0,
        negative: false,
        missing: true,
        pctOfRevenue: null,
      };
    }
    let left = pctOf(Math.min(span.from, span.to));
    let width = pctOf(Math.max(span.from, span.to)) - left;
    if (span.from !== span.to && width < minWidth) {
      width = minWidth;
      left = Math.min(left, 100 - minWidth);
    }
    const amount = step.amountGel as number;
    return {
      key: step.key,
      kind: step.kind,
      amountGel: amount,
      fromGel: round2(span.from),
      toGel: round2(span.to),
      leftPct: round2(left),
      widthPct: round2(width),
      negative: step.kind !== "subtract" && span.to < 0,
      missing: false,
      pctOfRevenue: revenue !== null && revenue > 0 ? Math.abs(amount) / revenue : null,
    };
  });

  return { bars, zeroPct: round2(pctOf(0)), minGel: round2(minGel), maxGel: round2(maxGel) };
}
