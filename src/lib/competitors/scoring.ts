/**
 * How well a competitor ad is doing, inferred from what Meta lets anyone observe.
 *
 * Meta publishes no spend, impressions or engagement for Georgian commercial ads, and hides an ad the
 * moment it stops. What remains are behaviours advertisers only show for ads that pay off:
 *   - they keep them running (lifetime);
 *   - they duplicate them into more ad sets (the Ad Library's collation count);
 *   - they widen them to more placements;
 *   - they relaunch the same creative as new ads, again and again (concepts.ts: one creative across
 *     many ads, found by its perceptual hash). A creative relaunched and kept alive past twice the
 *     judge-after mark is the strongest winner signal Meta lets us observe.
 * And the one strong negative signal, which only our own repeated scans can see: an ad switched off
 * within days of launch.
 *
 * Nothing here is a tuned constant the owner has to guess:
 *   - "too new to judge" is learned from the data — the median lifetime of the ads we have actually
 *     seen switched off. Until enough stops have been observed it falls back to 7 days, roughly Meta's
 *     ad learning phase, before which advertisers rarely judge an ad.
 *   - ads are ranked against the SAME advertiser's other ads when it has enough of them, because some
 *     sellers leave everything running for months and others rotate weekly.
 * The weights below only set how much each observable counts toward one sortable number; the tiers
 * come from where an ad lands relative to the others.
 */

export type Tier = "winner" | "average" | "loser" | "new";

export type ScoringInput = {
  id: string;
  pageId: string;
  startDate: Date;
  lastSeenAt: Date;
  lastDeliveryDate: Date | null;
  stoppedAt: Date | null;
  isActive: boolean;
  collationCount: number | null;
  platformCount: number;
  /** The ad's creative concept (concepts.ts): days from its first launch to its last delivery. */
  conceptSpanDays?: number | null;
  /** Distinct days the concept was (re)launched as a new ad. */
  conceptLaunches?: number | null;
  /** Whether any ad of the concept is still running. */
  conceptActive?: boolean | null;
};

export type ScoreDetail = {
  lifetimeDays: number;
  stillRunning: boolean;
  judgeAfterDays: number;
  lifetimePct: number | null;
  duplicationPct: number | null;
  placementPct: number | null;
  /** "page" when ranked against the advertiser's own ads, "all" when it had too few. */
  cohort: "page" | "all" | null;
  /** Concept evidence (null when the ad is its creative's only copy we know of). */
  conceptSpanDays?: number | null;
  conceptLaunches?: number | null;
  conceptSpanPct?: number | null;
  launchesPct?: number | null;
  reason: string;
};

export type ScoreResult = { id: string; score: number | null; tier: Tier; detail: ScoreDetail };

export const DEFAULT_JUDGE_AFTER_DAYS = 7;
/** Stops observed before the learned "judge after" replaces the default. */
export const MIN_STOPS_TO_LEARN = 8;
/** Judged ads an advertiser needs before it is ranked against itself. */
export const MIN_PAGE_COHORT = 4;
/**
 * Without concept evidence in a cohort the blend is the original lifetime/duplication/placement one.
 * With it, concept span takes part of lifetime's weight and relaunches part of duplication's: the
 * same two behaviours (keeping a creative alive, multiplying it), seen across ads instead of in one.
 */
const WEIGHTS = { lifetime: 0.6, duplication: 0.25, placement: 0.15 } as const;
const CONCEPT_WEIGHTS = { lifetime: 0.35, span: 0.25, duplication: 0.15, launches: 0.1, placement: 0.15 } as const;

const DAY_MS = 86_400_000;

export function lifetimeDays(ad: ScoringInput, now: Date): number {
  const end = ad.stoppedAt ? (ad.lastDeliveryDate ?? ad.lastSeenAt) : (ad.lastDeliveryDate ?? now);
  return Math.max(0, Math.round(((end.getTime() - ad.startDate.getTime()) / DAY_MS) * 10) / 10);
}

export function medianOf(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Mid-rank percentile of `value` within `values` (0..1); ties share the middle. */
export function percentile(value: number, values: number[]): number {
  if (values.length <= 1) return 0.5;
  let below = 0;
  let equal = 0;
  for (const v of values) {
    if (v < value) below++;
    else if (v === value) equal++;
  }
  return (below + 0.5 * equal) / values.length;
}

export function learnJudgeAfterDays(ads: ScoringInput[], now: Date): { days: number; learned: boolean; stops: number } {
  const stopped = ads.filter((a) => a.stoppedAt).map((a) => lifetimeDays(a, now));
  if (stopped.length < MIN_STOPS_TO_LEARN) return { days: DEFAULT_JUDGE_AFTER_DAYS, learned: false, stops: stopped.length };
  const median = medianOf(stopped)!;
  return { days: Math.min(30, Math.max(3, Math.round(median))), learned: true, stops: stopped.length };
}

export function scoreAds(ads: ScoringInput[], now: Date): { results: ScoreResult[]; judgeAfterDays: number; learned: boolean; stops: number } {
  const judge = learnJudgeAfterDays(ads, now);
  const K = judge.days;

  const rows = ads.map((ad) => {
    const life = lifetimeDays(ad, now);
    const stopped = Boolean(ad.stoppedAt) && !ad.isActive;
    // Without concept data an ad is its creative's only known copy: its own lifetime, one launch.
    const hasConcept = ad.conceptSpanDays != null || ad.conceptLaunches != null;
    const span = Math.max(life, ad.conceptSpanDays ?? 0);
    const launches = Math.max(1, ad.conceptLaunches ?? 1);
    const conceptAlive = ad.conceptActive ?? !stopped;
    // A copy relaunched today of a creative that has run for weeks is judged on the creative's record.
    return { ad, life, stopped, span, launches, conceptAlive, hasConcept, judged: stopped || life >= K || span >= K };
  });

  const judged = rows.filter((r) => r.judged);
  const byPage = new Map<string, typeof judged>();
  for (const r of judged) byPage.set(r.ad.pageId, [...(byPage.get(r.ad.pageId) ?? []), r]);

  type Scored = { score: number; cohort: "page" | "all"; lp: number; dp: number; pp: number; sp: number | null; lnp: number | null };
  const scored = new Map<string, Scored>();
  for (const r of judged) {
    const pageRows = byPage.get(r.ad.pageId)!;
    const cohortRows = pageRows.length >= MIN_PAGE_COHORT ? pageRows : judged;
    const lp = percentile(r.life, cohortRows.map((c) => c.life));
    const dp = percentile(r.ad.collationCount ?? 1, cohortRows.map((c) => c.ad.collationCount ?? 1));
    const pp = percentile(r.ad.platformCount, cohortRows.map((c) => c.ad.platformCount));
    // Concept terms only carry information when some creative in the cohort outlived or relaunched
    // beyond a single ad; otherwise they would just repeat lifetime and flatten duplication.
    const conceptEvidence = cohortRows.some((c) => c.launches > 1 || c.span > c.life + 0.5);
    let score: number;
    let sp: number | null = null;
    let lnp: number | null = null;
    if (conceptEvidence) {
      sp = percentile(r.span, cohortRows.map((c) => c.span));
      lnp = percentile(r.launches, cohortRows.map((c) => c.launches));
      const w = CONCEPT_WEIGHTS;
      score = Math.round(100 * (w.lifetime * lp + w.span * sp + w.duplication * dp + w.launches * lnp + w.placement * pp));
    } else {
      score = Math.round(100 * (WEIGHTS.lifetime * lp + WEIGHTS.duplication * dp + WEIGHTS.placement * pp));
    }
    scored.set(r.ad.id, { score, cohort: pageRows.length >= MIN_PAGE_COHORT ? "page" : "all", lp, dp, pp, sp, lnp });
  }

  // Winners: the top third of judged ads by score, among those still running or that ran well past
  // the judge-after mark — or a creative relaunched and kept alive past twice that mark (scoring in
  // the upper half). Losers: switched off before the mark, or the bottom third of the stopped ones —
  // unless the same creative is still running in other ads (then only this copy was retired).
  const scores = [...scored.values()].map((s) => s.score).sort((a, b) => a - b);
  const topCut = scores.length ? scores[Math.floor(scores.length * (2 / 3))]! : Infinity;
  const medianScore = scores.length ? scores[Math.floor(scores.length / 2)]! : Infinity;
  const stoppedScores = judged.filter((r) => r.stopped).map((r) => scored.get(r.ad.id)!.score).sort((a, b) => a - b);
  const bottomStoppedCut = stoppedScores.length >= 3 ? stoppedScores[Math.floor(stoppedScores.length / 3)]! : -Infinity;

  const results: ScoreResult[] = rows.map(({ ad, life, stopped, span, launches, conceptAlive, hasConcept, judged: isJudged }) => {
    const concept = hasConcept ? { conceptSpanDays: span, conceptLaunches: launches } : { conceptSpanDays: null, conceptLaunches: null };
    const base = { lifetimeDays: life, stillRunning: !stopped, judgeAfterDays: K, ...concept };
    if (!isJudged) {
      return {
        id: ad.id,
        score: null,
        tier: "new" as const,
        detail: {
          ...base, lifetimePct: null, duplicationPct: null, placementPct: null, cohort: null, conceptSpanPct: null, launchesPct: null,
          reason: `Running ${life} days — too new to judge (competitors usually decide by day ${K}).`,
        },
      };
    }
    const s = scored.get(ad.id)!;
    const detail = {
      ...base, lifetimePct: s.lp, duplicationPct: s.dp, placementPct: s.pp, cohort: s.cohort, conceptSpanPct: s.sp, launchesPct: s.lnp,
    };
    const relaunched = launches >= 2 && span >= 2 * K && conceptAlive;
    const retiredCopy = launches >= 2 && conceptAlive;
    const dup = (ad.collationCount ?? 1) > 1 ? `, duplicated ${ad.collationCount}×` : "";
    let tier: Tier = "average";
    let reason: string;
    if (stopped && life < K && !retiredCopy) {
      tier = "loser";
      reason = `Switched off after ${life} days, before the usual ${K}-day mark.`;
    } else if (stopped && s.score < bottomStoppedCut && !retiredCopy) {
      tier = "loser";
      reason = `Switched off after ${life} days, among the weakest of the stopped ads.`;
    } else if (relaunched && s.score >= medianScore) {
      tier = "winner";
      reason = `The advertiser relaunched this creative on ${launches} different days over ${span} days and it is still running${dup} — the strongest sign an ad pays off.`;
    } else if (s.score >= topCut && (!stopped || life >= 2 * K || span >= 2 * K)) {
      tier = "winner";
      reason = stopped
        ? `Ran ${life} days before stopping, longer than most${dup}.`
        : `Still running after ${life} days${span > life + 0.5 ? ` (the creative ${span} days)` : ""}${dup} — the advertiser keeps paying for it.`;
    } else if (stopped && retiredCopy) {
      reason = `This copy was switched off after ${life} days, but the same creative is still running in other ads (${launches} launches).`;
    } else {
      reason = stopped ? `Ran ${life} days, then stopped.` : `Running ${life} days${launches > 1 ? ` (creative relaunched ${launches}× over ${span} days)` : ""}.`;
    }
    return { id: ad.id, score: s.score, tier, detail: { ...detail, reason } };
  });

  return { results, judgeAfterDays: K, learned: judge.learned, stops: judge.stops };
}

// ─── Our own ads: real money instead of behaviour ────────────────────────────────────────

export type OwnScoringInput = { id: string; spend: number; conversations: number };

/**
 * Our ads come with what competitors' never do: spend and results. Tier by cost per started
 * Messenger conversation (how TNLU sells), best third = winner, worst third = loser.
 *
 * An ad has to have spent enough to be judged. "Enough" is learned from our own spend
 * distribution — the lower quartile — so a 0.40 test ad with no conversation is "new", not a loser.
 */
export function scoreOwnAds(ads: OwnScoringInput[]): { results: { id: string; tier: Tier; score: number | null; costPerResult: number | null; reason: string }[]; minSpend: number } {
  const spends = ads.map((a) => a.spend).filter((s) => s > 0).sort((a, b) => a - b);
  const minSpend = spends.length ? spends[Math.floor(spends.length / 4)]! : 0;
  const judged = ads.filter((a) => a.spend > 0 && a.spend >= minSpend);
  // No conversations at all = infinitely expensive, ranked last.
  const cost = (a: OwnScoringInput) => (a.conversations > 0 ? a.spend / a.conversations : Number.POSITIVE_INFINITY);
  const ranked = [...judged].sort((a, b) => cost(a) - cost(b));
  const rank = new Map(ranked.map((a, i) => [a.id, i]));
  const n = ranked.length;

  const results = ads.map((a) => {
    const cpr = a.conversations > 0 ? Math.round((a.spend / a.conversations) * 100) / 100 : null;
    if (!rank.has(a.id)) {
      return { id: a.id, tier: "new" as Tier, score: null, costPerResult: cpr, reason: `Spent ${a.spend.toFixed(2)} — too little to judge (our ads are judged from ${minSpend.toFixed(2)}).` };
    }
    const r = rank.get(a.id)!;
    const score = n > 1 ? Math.round(100 * (1 - r / (n - 1))) : 50;
    const tier: Tier = r < n / 3 ? "winner" : r >= (2 * n) / 3 ? "loser" : "average";
    const reason =
      cpr === null
        ? `Spent ${a.spend.toFixed(2)} with no Messenger conversation started.`
        : `${cpr.toFixed(2)} per started conversation (${a.conversations} from ${a.spend.toFixed(2)} spend) — ${tier === "winner" ? "among our cheapest" : tier === "loser" ? "among our most expensive" : "middle of our ads"}.`;
    return { id: a.id, tier, score, costPerResult: cpr, reason };
  });
  return { results, minSpend };
}
