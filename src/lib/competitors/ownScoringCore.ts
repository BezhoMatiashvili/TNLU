import { medianOf, type Tier } from "@/lib/competitors/scoring";

/**
 * Our own ads, tiered on a period-relative cost index (taxonomy §5.3.3) — pure logic; ownScoring.ts
 * does the DB work.
 *
 * Raw cost per conversation mostly measures WHEN an ad ran: the same SIM-camera announcement cost
 * $0.10–0.19 a conversation in Dec 2024–Jan 2025 and $0.45–0.58 in May–Aug 2025. So each ad is
 * compared with what our OTHER creatives cost around the same time:
 *
 *   cpc*       = spend / (conversations + 0.5)      — the +0.5 keeps zero-conversation ads finite, ranked last
 *   costIndex  = cpc* / median cpc* of our camera ads from other creative families that spent within
 *                ±45 days of this ad's spend-weighted midpoint; widened to ±90 days, then all time,
 *                until at least 3 other families are in the comparison
 *
 * Excluding the ad's own family matters: a family that dominates its window (the SIM announcement in
 * Dec 2024) would otherwise be compared with itself, land near 1.0 and have its real effect erased.
 * Best third by index = winner, worst third = loser. Nothing here is a constant to tune: the spend an
 * ad needs before it is judged is learned from our spend distribution (its lower quartile).
 */

export type OwnAdCost = {
  id: string;
  /** Creative family key (conceptsCore groupOwnFamilies). */
  family: string;
  spend: number;
  conversations: number;
  /** First and last day with spend, and the spend-weighted mean day (epoch ms); null without daily data. */
  firstDay: number | null;
  lastDay: number | null;
  midpoint: number | null;
};

export type OwnScoreDetail = {
  kind: "own_cost_index";
  costIndex: number | null;
  cpcStar: number;
  /** Median cpc* of the comparison ads. */
  referenceCpcStar: number | null;
  window: "±45 days" | "±90 days" | "all time" | null;
  windowFrom: string | null;
  windowTo: string | null;
  referenceAds: number;
  referenceFamilies: number;
  family: string;
  spend: number;
  conversations: number;
  /** Plain spend ÷ conversations (null with none) — what the Ads Manager shows. */
  costPerResult: number | null;
  currency: string;
  minSpend: number;
  midpoint: string | null;
  definition: string;
  reason: string;
};

export type OwnCostScore = { id: string; tier: Tier; score: number | null; detail: OwnScoreDetail };

const DAY_MS = 86_400_000;
export const MIN_REFERENCE_FAMILIES = 3;
const WINDOWS = [
  { label: "±45 days", days: 45 },
  { label: "±90 days", days: 90 },
  { label: "all time", days: null },
] as const;

export const DEFINITION =
  "cost index = (spend ÷ (conversations + 0.5)) ÷ the median of the same for our camera ads from OTHER creative families that spent within ±45 days of this ad's spend-weighted midpoint — widened to ±90 days, then all time, until at least 3 other families are compared. Only ads that spent at least the learned floor (the lower quartile of our ad spends) are judged or used as comparison. Best third by index = winner, worst third = loser.";

export const cpcStar = (spend: number, conversations: number) => spend / (conversations + 0.5);
const round2 = (n: number) => Math.round(n * 100) / 100;
const isoDay = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString().slice(0, 10));

/** Spend-weighted mean day and spend span of an ad's daily rows. */
export function spendTiming(days: { date: Date; spend: number }[]): { firstDay: number | null; lastDay: number | null; midpoint: number | null } {
  const spent = days.filter((d) => d.spend > 0);
  if (!spent.length) return { firstDay: null, lastDay: null, midpoint: null };
  const total = spent.reduce((s, d) => s + d.spend, 0);
  const times = spent.map((d) => d.date.getTime());
  return {
    firstDay: Math.min(...times),
    lastDay: Math.max(...times),
    midpoint: Math.round(spent.reduce((s, d) => s + d.date.getTime() * d.spend, 0) / total),
  };
}

export type Reference = {
  window: OwnScoreDetail["window"];
  from: number | null;
  to: number | null;
  cpcStars: number[];
  families: number;
};

/** The comparison set for one ad: other families' ads with spend in the narrowest window holding ≥ 3 families. */
export function referenceFor(ad: OwnAdCost, pool: OwnAdCost[]): Reference {
  const others = pool.filter((o) => o.family !== ad.family && o.firstDay !== null && o.lastDay !== null);
  for (const w of WINDOWS) {
    const from = w.days === null || ad.midpoint === null ? null : ad.midpoint - w.days * DAY_MS;
    const to = w.days === null || ad.midpoint === null ? null : ad.midpoint + w.days * DAY_MS;
    const inWindow = from === null || to === null ? others : others.filter((o) => o.firstDay! <= to && o.lastDay! >= from);
    const families = new Set(inWindow.map((o) => o.family)).size;
    if (families >= MIN_REFERENCE_FAMILIES || w.days === null) {
      return { window: w.label, from, to, cpcStars: inWindow.map((o) => cpcStar(o.spend, o.conversations)), families };
    }
  }
  return { window: null, from: null, to: null, cpcStars: [], families: 0 };
}

export function scoreOwnByCostIndex(ads: OwnAdCost[], currency = "USD"): { results: OwnCostScore[]; minSpend: number } {
  const spends = ads.map((a) => a.spend).filter((s) => s > 0).sort((a, b) => a - b);
  const minSpend = spends.length ? spends[Math.floor(spends.length / 4)]! : 0;
  const judged = ads.filter((a) => a.spend > 0 && a.spend >= minSpend && a.midpoint !== null);
  const money = (n: number) => `${n.toFixed(2)} ${currency}`;

  const indexed = new Map<string, { ref: Reference; index: number | null; median: number | null }>();
  for (const ad of judged) {
    const ref = referenceFor(ad, judged);
    const median = medianOf(ref.cpcStars);
    indexed.set(ad.id, { ref, median, index: median ? cpcStar(ad.spend, ad.conversations) / median : null });
  }
  const ranked = judged.filter((a) => indexed.get(a.id)!.index !== null).sort((a, b) => indexed.get(a.id)!.index! - indexed.get(b.id)!.index!);
  const rank = new Map(ranked.map((a, i) => [a.id, i]));
  const n = ranked.length;

  const results = ads.map((ad): OwnCostScore => {
    const star = cpcStar(ad.spend, ad.conversations);
    const cpr = ad.conversations > 0 ? round2(ad.spend / ad.conversations) : null;
    const entry = indexed.get(ad.id);
    const detail: OwnScoreDetail = {
      kind: "own_cost_index",
      costIndex: entry?.index != null ? round2(entry.index) : null,
      cpcStar: round2(star),
      referenceCpcStar: entry?.median != null ? round2(entry.median) : null,
      window: entry?.ref.window ?? null,
      windowFrom: isoDay(entry?.ref.from ?? null),
      windowTo: isoDay(entry?.ref.to ?? null),
      referenceAds: entry?.ref.cpcStars.length ?? 0,
      referenceFamilies: entry?.ref.families ?? 0,
      family: ad.family,
      spend: round2(ad.spend),
      conversations: ad.conversations,
      costPerResult: cpr,
      currency,
      minSpend: round2(minSpend),
      midpoint: isoDay(ad.midpoint),
      definition: DEFINITION,
      reason: "",
    };
    if (!entry) {
      detail.reason =
        ad.midpoint === null && ad.spend > 0
          ? `No daily spend data to place this ad in time, so it is not ranked.`
          : `Spent ${money(ad.spend)} — too little to judge (our ads are judged from ${money(minSpend)}).`;
      return { id: ad.id, tier: "new", score: null, detail };
    }
    if (entry.index === null) {
      detail.reason = `No other creative family of ours ran to compare it with, so it is not ranked.`;
      return { id: ad.id, tier: "new", score: null, detail };
    }
    const r = rank.get(ad.id)!;
    const tier: Tier = r < n / 3 ? "winner" : r >= (2 * n) / 3 ? "loser" : "average";
    const cost = ad.conversations > 0 ? `${money(cpr!)} per conversation (${ad.conversations} from ${money(ad.spend)})` : `${money(ad.spend)} spent with no Messenger conversation`;
    const around = entry.ref.window === "all time" ? "over all time" : `within ${entry.ref.window} of ${detail.midpoint}`;
    detail.reason =
      `${cost} — ${detail.costIndex}× the typical cost of our other creatives then ` +
      `(${money(entry.median!)} median cpc* of ${entry.ref.cpcStars.length} ads from ${entry.ref.families} other families, ${around}). ` +
      (tier === "winner" ? "Among our cheapest for its time." : tier === "loser" ? "Among our most expensive for its time." : "Middle of our ads for its time.");
    return { id: ad.id, tier, score: n > 1 ? Math.round(100 * (1 - r / (n - 1))) : 50, detail };
  });
  return { results, minSpend };
}
