import { HOME_LABELS } from "./labels";

/**
 * A KPI tile's change vs the prior window, with a tone that knows which way is good: rising
 * revenue is good, rising cost per sale is bad, rising ad spend is neither (the owner's
 * call). The existing StatTile paints every rise green; `tone` is what fixes that.
 *
 * Reimplemented rather than reusing analytics/metrics computeDelta, which (a) pulls Prisma
 * into this pure module and (b) divides by the signed prior, flipping the direction of any
 * change from a negative base — and profit can be negative.
 */

export type Polarity = "up-good" | "up-bad" | "neutral";
export type DeltaDirection = "up" | "down" | "flat";
export type DeltaTone = "good" | "bad" | "neutral";
export type TileDelta = { value: string; direction: DeltaDirection; tone: DeltaTone; srLabel: string };

/** Under half a percent reads as "no change". */
const FLAT_BELOW = 0.005;

/**
 * The delta, or null when there is nothing honest to show: unknown current or prior, both
 * zero, or `priorClipped` — the prior window reaches before order tracking started
 * (ResolvedPeriod.priorClipped), so it would compare against months of zeros. Callers can
 * equally pass prior = null for that case (and for day-family deltas on "today").
 *
 * From a prior of 0 the change is "new", neutral: a first sale is not "+∞%, good".
 */
export function toneDelta(
  cur: number | null | undefined,
  prior: number | null | undefined,
  polarity: Polarity,
  vsLabel: string,
  priorClipped = false,
): TileDelta | null {
  if (priorClipped) return null;
  if (cur == null || prior == null || !Number.isFinite(cur) || !Number.isFinite(prior)) return null;
  const t = HOME_LABELS.delta;

  if (prior === 0) {
    if (cur === 0) return null;
    return { value: t.new, direction: cur > 0 ? "up" : "down", tone: "neutral", srLabel: t.srNew };
  }

  const change = (cur - prior) / Math.abs(prior);
  if (Math.abs(change) < FLAT_BELOW) {
    return { value: "0%", direction: "flat", tone: "neutral", srLabel: t.srFlat(vsLabel) };
  }

  const direction: DeltaDirection = change > 0 ? "up" : "down";
  const value = `${Math.max(1, Math.round(Math.abs(change) * 100))}%`;
  const tone: DeltaTone =
    polarity === "neutral" ? "neutral" : (direction === "up") === (polarity === "up-good") ? "good" : "bad";
  const said = direction === "up" ? t.srUp(value, vsLabel) : t.srDown(value, vsLabel);
  return {
    value,
    direction,
    tone,
    srLabel: tone === "neutral" ? said : `${said} — ${tone === "good" ? t.good : t.bad}`,
  };
}
