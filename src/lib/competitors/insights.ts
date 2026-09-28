import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { WRITER_MODEL, generateStructured } from "@/lib/competitors/models";
import type { InsightReport as LegacyInsightReport } from "@/lib/competitors/schemas";
import { STATS_FEATURES, copyMetrics, mergedCutsPerTenSec, type StatsFeatureKey } from "@/lib/competitors/taxonomy";
import { medianOf } from "@/lib/competitors/scoring";
import { hookLine, loadMarketAds, ownTierBasis, summaryLine, v1ReadingOf, type MarketAd } from "@/lib/competitors/marketData";
import {
  ANGLE_LABEL, ARCHETYPE_LABEL, CHANNEL_LABEL, HOOK_DEVICE_LABEL, OBJECTION_LABEL, PRODUCT_LABEL, inSegment, labelOf, resolveSegment,
  type EvidenceGrade, type Segment,
} from "@/lib/competitors/labels";

/**
 * "What separates the ads that work from the ones that don't" — v2 (taxonomy §5).
 *
 * Code counts, the model explains, code re-checks. Every analysed ad is reduced to the 22 STATS yes/no
 * features (Jev v2 judgements + measured pixels and seconds only) plus a set of medians, then:
 *   1. ads are grouped into CREATIVE FAMILIES — one creative relaunched 5 times is one piece of
 *      evidence, not five (§5.3.1);
 *   2. winners are compared with losers (or with the rest when few losers exist) family by family;
 *   3. a feature is compared only when ≥ 80 % of both groups could be measured, and dropped when it
 *      never varies;
 *   4. each row carries a Fisher exact p, smoothed rates (k+1)/(n+2), and the number of DISTINCT
 *      advertisers behind the winners' side — 4 of today's 5 competitor winners are one shop's
 *      template, which no percentage reveals;
 *   5. an evidence grade (anecdotal / weak / moderate / strong) that caps whatever the writer claims.
 * The writer never supplies a number: it names the row (statKey) and code writes the evidence.
 */

/** Below this many families in either group a row is anecdotal, whatever the percentages. */
export const MIN_GROUP = 4;
/** A feature is compared only when at least this share of BOTH groups could be measured. */
export const COVERAGE = 0.8;
/** Winners' share minus the comparison's share below which a row shows no difference. */
export const MIN_DIFF_PTS = 20;

export const GRADE_RANK: Record<EvidenceGrade, number> = { anecdotal: 0, weak: 1, moderate: 2, strong: 3 };

// ─── Statistics primitives (pure, tested) ─────────────────────────────────────────────────

const logFactorials: number[] = [0];
function logFactorial(n: number): number {
  for (let i = logFactorials.length; i <= n; i++) logFactorials[i] = logFactorials[i - 1]! + Math.log(i);
  return logFactorials[n]!;
}

/**
 * Two-sided Fisher exact test of [[a, b], [c, d]] (a = winners with the feature, b = winners
 * without, c/d = the comparison group): the probability, under independence, of a table with the
 * same margins that is no more likely than the one observed. Exact at the tiny n this data has.
 */
export function fisherExactTwoSided(a: number, b: number, c: number, d: number): number {
  const r1 = a + b;
  const r2 = c + d;
  const c1 = a + c;
  const n = r1 + r2;
  if (n === 0 || r1 === 0 || r2 === 0 || c1 === 0 || c1 === n) return 1;
  const logP = (x: number) =>
    logFactorial(r1) + logFactorial(r2) + logFactorial(c1) + logFactorial(n - c1) - logFactorial(n) -
    logFactorial(x) - logFactorial(r1 - x) - logFactorial(c1 - x) - logFactorial(r2 - c1 + x);
  const observed = logP(a);
  let p = 0;
  for (let x = Math.max(0, c1 - r2); x <= Math.min(r1, c1); x++) {
    const lp = logP(x);
    if (lp <= observed + 1e-7) p += Math.exp(lp);
  }
  // Summing exp(log p) leaves float dust (0.9999999999999982): 10 significant digits is plenty.
  return Math.min(1, Number(p.toPrecision(10)));
}

/** Laplace-smoothed share: 0/2 reads 25 %, not a certain 0 %. */
export const smoothedRate = (k: number, n: number) => (k + 1) / (n + 2);

export type Direction = "more_in_winners" | "less_in_winners" | "no_difference";

/**
 * Evidence grade (taxonomy §5.3.4). Anecdotal: a group under MIN_GROUP families, fewer than two
 * distinct advertisers (families, for our own ads) behind the winners' side, or a difference under
 * MIN_DIFF_PTS (below "weak", so it backs no claim). Strong additionally
 * needs the competitor and our-own directions to agree — `otherSourceAgrees` null means unknown.
 */
export function gradeEvidence(r: { winnersN: number; othersN: number; diffPts: number; p: number; distinctSources: number; otherSourceAgrees: boolean | null }): EvidenceGrade {
  const minGroup = Math.min(r.winnersN, r.othersN);
  const diff = Math.abs(r.diffPts);
  // Below the "weak" threshold there is no difference to grade: it may not back any claim.
  if (minGroup < MIN_GROUP || r.distinctSources < 2 || diff < MIN_DIFF_PTS) return "anecdotal";
  if (minGroup >= 12 && diff >= 30 && r.p < 0.05 && r.otherSourceAgrees === true) return "strong";
  if (minGroup >= 8 && diff >= 25 && r.p < 0.1) return "moderate";
  return "weak";
}

export const minGrade = (a: EvidenceGrade, b: EvidenceGrade): EvidenceGrade => (GRADE_RANK[a] <= GRADE_RANK[b] ? a : b);

// ─── Medians worth comparing (§5.2) ───────────────────────────────────────────────────────

export const MEDIANS = {
  days_running: { label: "days running (longest in the family)", unit: "d", sources: ["ad_library"] },
  cost_index: { label: "cost index (1.0 = typical for its time; lower is better)", unit: "×", sources: ["own"] },
  cost_per_conversation: { label: "cost per conversation (raw, varies with the period)", unit: "USD", sources: ["own"] },
  hook_rate: { label: "hook rate: 3-second views / impressions", unit: "%", sources: ["own"] },
  hold_rate: { label: "hold rate: ThruPlays / 3-second views", unit: "%", sources: ["own"] },
  video_sec: { label: "video length", unit: "s", sources: ["ad_library", "own"] },
  product_first_sec: { label: "seconds to the physical product (v2 readings)", unit: "s", sources: ["ad_library", "own"] },
  price_first_sec: { label: "seconds to the first price", unit: "s", sources: ["ad_library", "own"] },
  cta_first_sec: { label: "seconds to the first call to action", unit: "s", sources: ["ad_library", "own"] },
  cuts_per_10s: { label: "cuts per 10 s (flurries merged, ffmpeg)", unit: "", sources: ["ad_library", "own"] },
  vo_words_per_min: { label: "voice-over words per minute", unit: "wpm", sources: ["ad_library", "own"] },
  copy_words: { label: "words of copy", unit: "", sources: ["ad_library", "own"] },
  first_line_words: { label: "words in the first line", unit: "", sources: ["ad_library", "own"] },
  price_gel: { label: "single-camera price stated", unit: "₾", sources: ["ad_library", "own"] },
  price_index: { label: "price ÷ competitor median for the same product type", unit: "×", sources: ["ad_library", "own"] },
  thumb_stop: { label: "thumb-stop (J1, 0-3)", unit: "", sources: ["ad_library", "own"] },
  hook_relevance: { label: "hook relevance (J1, 0-3)", unit: "", sources: ["ad_library", "own"] },
  demo_strength: { label: "demo strength (J1, 0-3)", unit: "", sources: ["ad_library", "own"] },
  native_georgian: { label: "native Georgian (J1, 0-3)", unit: "", sources: ["ad_library", "own"] },
  offer_strength: { label: "offer strength (J3, 0-3)", unit: "", sources: ["ad_library", "own"] },
  trust_signals: { label: "trust signals (J3, 0-3)", unit: "", sources: ["ad_library", "own"] },
  cta_clarity: { label: "CTA clarity (J3, 0-3)", unit: "", sources: ["ad_library", "own"] },
  proof_strength: { label: "proof strength (J2, 0-3)", unit: "", sources: ["ad_library", "own"] },
  audience_clarity: { label: "audience clarity (J2, 0-3)", unit: "", sources: ["ad_library", "own"] },
  demo_features: { label: "distinct capabilities demonstrated (v2 readings)", unit: "", sources: ["ad_library", "own"] },
  objections_addressed: { label: "distinct buyer doubts answered (v2 readings)", unit: "", sources: ["ad_library", "own"] },
} as const satisfies Record<string, { label: string; unit: string; sources: readonly ("ad_library" | "own")[] }>;
export type MedianKey = keyof typeof MEDIANS;

/** Per-type median single-camera price of competitor families — the denominator of price_index. */
export type PriceReference = Record<string, { medianGel: number; n: number }>;

const round = (v: number | null | undefined, dp = 1) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10 ** dp) / 10 ** dp);

/** The numeric facts of one ad. Reading-derived timings count only where a v2 reading exists (v1 conflated footage with the product). */
export function adNumbers(ad: MarketAd, prices: PriceReference): Partial<Record<MedianKey, number>> {
  const out: Partial<Record<MedianKey, number>> = {};
  const set = (k: MedianKey, v: number | null | undefined) => {
    if (v != null && Number.isFinite(v)) out[k] = v;
  };
  const jev = ad.jev;
  const creative = ad.analysis.v2?.creative ?? null;
  const offerCopy = ad.analysis.v2?.offerCopy ?? null;
  const v1 = v1ReadingOf(ad.analysis);
  const isVideo = ad.displayFormat === "VIDEO";
  const m = ad.measurements;

  if (ad.source === "ad_library") set("days_running", ad.lifetimeDays);
  if (ad.own) {
    set("cost_index", ad.own.costIndex);
    set("cost_per_conversation", ad.own.costPerConversation);
    set("hook_rate", ad.own.hookRate === null ? null : ad.own.hookRate * 100);
    set("hold_rate", ad.own.holdRate === null ? null : ad.own.holdRate * 100);
  }
  if (isVideo) {
    const duration = m?.durationSec ?? creative?.format.durationSec ?? v1?.timing.durationSec ?? null;
    set("video_sec", duration);
    set("product_first_sec", creative?.product.firstVisibleSec);
    set("price_first_sec", creative ? creative.moments.priceSec : v1?.timing.priceFirstShownSec);
    set("cta_first_sec", creative ? creative.moments.ctaSec : v1?.timing.callToActionSec);
    if (m) set("cuts_per_10s", mergedCutsPerTenSec(m.cuts, m.durationSec));
    const transcript = creative?.audio.transcript ?? v1?.audio.voiceoverTranscript ?? null;
    if (transcript && duration) set("vo_words_per_min", (transcript.split(/\s+/).filter(Boolean).length / duration) * 60);
  }
  const copy = ad.analysis.v2?.copyMetrics ?? copyMetrics(ad.body);
  set("copy_words", copy.words);
  set("first_line_words", copy.firstLineWords);
  set("price_gel", ad.price);
  const ref = ad.productType ? prices[ad.productType] : undefined;
  if (ad.price !== null && ref) set("price_index", ad.price / ref.medianGel);
  if (jev) {
    set("thumb_stop", jev.creative.thumbStop.score);
    set("hook_relevance", jev.creative.hookRelevance.score);
    set("demo_strength", jev.creative.demoStrength.score);
    set("native_georgian", jev.creative.nativeGeorgianQuality.score);
    set("offer_strength", jev.offer.offerStrength.score);
    set("trust_signals", jev.offer.trustSignals.score);
    set("cta_clarity", jev.offer.ctaClarity.score);
    set("proof_strength", jev.message.proofStrength.score);
    set("audience_clarity", jev.message.audienceClarity.score);
  }
  if (creative) set("demo_features", new Set(creative.demonstrations.map((d) => d.feature)).size);
  if (offerCopy) set("objections_addressed", new Set(offerCopy.objections.map((o) => o.objection)).size);
  return out;
}

// ─── Creative families (pure, tested) ─────────────────────────────────────────────────────

export type Tier3 = "winner" | "average" | "loser";

/** What a family is built from — a slice of MarketAd, so tests can build one by hand. */
export type StatsAd = {
  adArchiveId: string;
  pageId: string;
  pageName: string;
  familyKey: string;
  tier: string | null;
  /** B's concept-aware tier of the ad's concept, when there is one. */
  conceptTier: string | null;
  /** Representative weight: spend for our ads, score for competitors. */
  weight: number;
  spend: number | null;
  productType: string | null;
  features: Partial<Record<StatsFeatureKey, boolean>>;
  numbers: Partial<Record<MedianKey, number>>;
};

export type StatsUnit = {
  key: string;
  advertiser: string;
  advertiserName: string;
  tier: Tier3;
  adArchiveIds: string[];
  productType: string | null;
  features: Partial<Record<StatsFeatureKey, boolean>>;
  numbers: Partial<Record<MedianKey, number>>;
};

const isTier3 = (t: string | null | undefined): t is Tier3 => t === "winner" || t === "average" || t === "loser";

/**
 * A competitor family's tier: its concept's (B's concept-aware scoring), else winner if the advertiser
 * kept any of its ads as a winner, loser only if every judged ad lost; null when nothing is judged yet.
 */
export function competitorFamilyTier(members: { tier: string | null; conceptTier: string | null }[]): Tier3 | null {
  const conceptTier = members.find((m) => isTier3(m.conceptTier))?.conceptTier;
  if (isTier3(conceptTier)) return conceptTier;
  const judged = members.filter((m) => isTier3(m.tier));
  if (!judged.length) return null;
  return judged.some((m) => m.tier === "winner") ? "winner" : judged.every((m) => m.tier === "loser") ? "loser" : "average";
}

/**
 * One unit per creative family. A family's feature is the majority value of its ads (ties: the
 * representative's); its tier is the concept's tier, else — competitors — winner if any ad won and
 * loser only if every judged ad lost, or — our ads — the tier holding the most spend. Families with
 * no judged ad (all "new") are left out. Exported for tests.
 */
export function familyUnits(ads: StatsAd[], source: "ad_library" | "own"): StatsUnit[] {
  const groups = new Map<string, StatsAd[]>();
  for (const ad of ads) groups.set(ad.familyKey, [...(groups.get(ad.familyKey) ?? []), ad]);
  const units: StatsUnit[] = [];
  for (const [key, members] of groups) {
    const judged = members.filter((m) => isTier3(m.tier));
    const conceptTier = members.find((m) => isTier3(m.conceptTier))?.conceptTier;
    if (!judged.length && !isTier3(conceptTier)) continue;
    const rep = [...members].sort((a, b) => b.weight - a.weight)[0]!;

    let tier: Tier3;
    if (isTier3(conceptTier)) tier = conceptTier;
    else if (source === "own") {
      const spendBy = new Map<Tier3, number>();
      for (const m of judged) spendBy.set(m.tier as Tier3, (spendBy.get(m.tier as Tier3) ?? 0) + (m.spend ?? 0));
      const best = Math.max(...spendBy.values());
      const leaders = [...spendBy.entries()].filter(([, s]) => s === best).map(([t]) => t);
      const repTier = [...judged].sort((a, b) => b.weight - a.weight)[0]!.tier as Tier3;
      tier = leaders.length === 1 ? leaders[0]! : leaders.includes(repTier) ? repTier : leaders[0]!;
    } else {
      tier = competitorFamilyTier(members)!;
    }

    const features: Partial<Record<StatsFeatureKey, boolean>> = {};
    for (const key of Object.keys(STATS_FEATURES) as StatsFeatureKey[]) {
      const measured = members.filter((m) => m.features[key] !== undefined);
      if (!measured.length) continue;
      const yes = measured.filter((m) => m.features[key]).length;
      const no = measured.length - yes;
      features[key] = yes === no ? (measured.sort((a, b) => b.weight - a.weight)[0]!.features[key] as boolean) : yes > no;
    }

    const numbers: Partial<Record<MedianKey, number>> = {};
    for (const key of Object.keys(MEDIANS) as MedianKey[]) {
      const withValue = members.filter((m) => m.numbers[key] !== undefined);
      if (!withValue.length) continue;
      const values = withValue.map((m) => m.numbers[key]!);
      if (key === "days_running") numbers[key] = Math.max(...values);
      else if (key === "cost_index" || key === "cost_per_conversation") {
        // Spend-weighted, so a 2-dollar test copy cannot outvote the copy that spent 80.
        const spent = withValue.filter((m) => (m.spend ?? 0) > 0);
        const total = spent.reduce((s, m) => s + m.spend!, 0);
        numbers[key] = total > 0 ? spent.reduce((s, m) => s + m.numbers[key]! * m.spend!, 0) / total : medianOf(values)!;
      } else numbers[key] = medianOf(values)!;
    }

    units.push({
      key,
      advertiser: rep.pageId,
      advertiserName: rep.pageName,
      tier,
      adArchiveIds: [...members].sort((a, b) => b.weight - a.weight).map((m) => m.adArchiveId),
      productType: rep.productType,
      features,
      numbers,
    });
  }
  return units;
}

// ─── The comparison (pure, tested) ────────────────────────────────────────────────────────

export type FeatureRow = {
  key: StatsFeatureKey;
  label: string;
  winnersK: number;
  winnersN: number;
  othersK: number;
  othersN: number;
  winnersPct: number;
  othersPct: number;
  /** Winners' share minus the comparison group's, in percentage points (raw shares). */
  diffPts: number;
  /** (k+1)/(n+2), shown next to the raw k/n. */
  winnersRate: number;
  othersRate: number;
  /** Fisher exact, two-sided. */
  p: number;
  direction: Direction;
  /** Distinct advertisers (competitors) or creative families (our ads) behind the winners' side of the finding. */
  distinctSources: number;
  grade: EvidenceGrade;
  /** Winning ads that show the finding (adArchiveIds). */
  examples: string[];
};

export type DroppedFeature = { key: StatsFeatureKey; label: string; reason: "coverage" | "zero_variance" | "not_measured"; winnersMeasured: number; othersMeasured: number };

export type MedianRow = { key: MedianKey; label: string; unit: string; winners: number | null; winnersN: number; others: number | null; othersN: number };

export type StatsCore = {
  comparison: "winners_vs_losers" | "winners_vs_rest";
  winnersN: number;
  othersN: number;
  advertisers: number;
  winnerAdvertisers: number;
  features: FeatureRow[];
  dropped: DroppedFeature[];
  medians: MedianRow[];
};

const pctOf = (k: number, n: number) => (n ? Math.round((k / n) * 100) : 0);

/**
 * Winners vs losers when at least MIN_GROUP loser families exist, else winners vs everything else.
 * `otherDirections` = the other source's row directions, for the "strong" agreement rule.
 */
export function computeStats(units: StatsUnit[], source: "ad_library" | "own", otherDirections?: Map<StatsFeatureKey, Direction>): StatsCore {
  const winners = units.filter((u) => u.tier === "winner");
  const losers = units.filter((u) => u.tier === "loser");
  const comparison = losers.length >= MIN_GROUP ? "winners_vs_losers" : "winners_vs_rest";
  const others = comparison === "winners_vs_losers" ? losers : units.filter((u) => u.tier !== "winner");
  const features: FeatureRow[] = [];
  const dropped: DroppedFeature[] = [];

  for (const key of Object.keys(STATS_FEATURES) as StatsFeatureKey[]) {
    const label = STATS_FEATURES[key].label;
    const w = winners.filter((u) => u.features[key] !== undefined);
    const o = others.filter((u) => u.features[key] !== undefined);
    if (!w.length || !o.length) {
      dropped.push({ key, label, reason: "not_measured", winnersMeasured: w.length, othersMeasured: o.length });
      continue;
    }
    // Coverage rule: if only some ads could be measured, whichever ones happened to be would decide it.
    if (w.length < COVERAGE * winners.length || o.length < COVERAGE * others.length) {
      dropped.push({ key, label, reason: "coverage", winnersMeasured: w.length, othersMeasured: o.length });
      continue;
    }
    const wk = w.filter((u) => u.features[key]).length;
    const ok = o.filter((u) => u.features[key]).length;
    if ((wk === 0 && ok === 0) || (wk === w.length && ok === o.length)) {
      dropped.push({ key, label, reason: "zero_variance", winnersMeasured: w.length, othersMeasured: o.length });
      continue;
    }
    const diffPts = Math.round((wk / w.length - ok / o.length) * 100);
    const direction: Direction = Math.abs(diffPts) < MIN_DIFF_PTS ? "no_difference" : diffPts > 0 ? "more_in_winners" : "less_in_winners";
    // The winners that carry the finding: those WITH the feature when winners have more of it,
    // those WITHOUT it when winners avoid it — otherwise every "winners avoid X" row looks anecdotal.
    const carrying = w.filter((u) => Boolean(u.features[key]) === (direction !== "less_in_winners"));
    const distinctSources = source === "own" ? carrying.length : new Set(carrying.map((u) => u.advertiser)).size;
    const p = fisherExactTwoSided(wk, w.length - wk, ok, o.length - ok);
    const other = otherDirections?.get(key);
    const grade = gradeEvidence({
      winnersN: w.length,
      othersN: o.length,
      diffPts,
      p,
      distinctSources,
      otherSourceAgrees: other === undefined ? null : other === direction && direction !== "no_difference",
    });
    features.push({
      key,
      label,
      winnersK: wk,
      winnersN: w.length,
      othersK: ok,
      othersN: o.length,
      winnersPct: pctOf(wk, w.length),
      othersPct: pctOf(ok, o.length),
      diffPts,
      winnersRate: Math.round(smoothedRate(wk, w.length) * 100) / 100,
      othersRate: Math.round(smoothedRate(ok, o.length) * 100) / 100,
      p: Number(p.toPrecision(2)),
      direction,
      distinctSources,
      grade,
      examples: carrying.flatMap((u) => u.adArchiveIds.slice(0, 1)).slice(0, 3),
    });
  }
  features.sort((a, b) => GRADE_RANK[b.grade] - GRADE_RANK[a.grade] || Math.abs(b.diffPts) - Math.abs(a.diffPts));

  const medians: MedianRow[] = [];
  for (const key of Object.keys(MEDIANS) as MedianKey[]) {
    const spec = MEDIANS[key];
    if (!(spec.sources as readonly string[]).includes(source)) continue;
    const wv = winners.map((u) => u.numbers[key]).filter((v): v is number => v !== undefined);
    const ov = others.map((u) => u.numbers[key]).filter((v): v is number => v !== undefined);
    if (!wv.length && !ov.length) continue;
    const dp = key === "cost_per_conversation" || key === "cost_index" || key === "price_index" ? 2 : 1;
    medians.push({ key, label: spec.label, unit: spec.unit, winners: round(medianOf(wv), dp), winnersN: wv.length, others: round(medianOf(ov), dp), othersN: ov.length });
  }

  return {
    comparison,
    winnersN: winners.length,
    othersN: others.length,
    advertisers: new Set(units.map((u) => u.advertiser)).size,
    winnerAdvertisers: new Set(winners.map((u) => u.advertiser)).size,
    features,
    dropped,
    medians,
  };
}

// ─── Per segment, from the database ───────────────────────────────────────────────────────

export type InsightStats = StatsCore & {
  version: 2;
  source: "ad_library" | "own";
  segment: { key: string; label: string; productTypes: string[] | null };
  unit: "creative_family";
  /** How winners were decided: competitors by behaviour; our ads by B's cost index, or raw cost per conversation until it exists. */
  tierBasis: "behaviour" | "cost_index" | "raw_cpc";
  /** Ads in the segment with Jev v2 judgements, and those without (not analysed yet, or v1 only). */
  adsAnalysed: number;
  adsSkipped: number;
  /** Competitor median single-camera price per product type behind price_index. */
  priceReference: { productType: string; medianGel: number; n: number }[];
  notes: string[];
  computedAt: string;
};

/** Median single-camera price per product type over competitor creative families (one price per family). Exported for tests. */
export function priceReference(ads: Pick<MarketAd, "familyKey" | "productType" | "price">[]): PriceReference {
  const byType = new Map<string, Map<string, number>>();
  for (const ad of ads) {
    if (ad.price === null || !ad.productType) continue;
    const families = byType.get(ad.productType) ?? new Map<string, number>();
    families.set(ad.familyKey, Math.min(ad.price, families.get(ad.familyKey) ?? Infinity));
    byType.set(ad.productType, families);
  }
  const out: PriceReference = {};
  for (const [type, families] of byType) out[type] = { medianGel: medianOf([...families.values()])!, n: families.size };
  return out;
}

function toStatsAd(ad: MarketAd, prices: PriceReference): StatsAd {
  return {
    adArchiveId: ad.adArchiveId,
    pageId: ad.pageId,
    pageName: ad.pageName,
    familyKey: ad.familyKey,
    tier: ad.tier,
    conceptTier: ad.concept?.tier ?? null,
    weight: ad.own ? ad.own.spend : (ad.score ?? 0) + ad.lifetimeDays / 1_000,
    spend: ad.own?.spend ?? null,
    productType: ad.productType,
    features: ad.features,
    numbers: adNumbers(ad, prices),
  };
}

export type InsightStatsPair = { competitors: InsightStats; own: InsightStats };

/** Both sources for one segment; each one's "strong" grade checks the other's direction. */
export async function computeSegmentStatsPair(productType?: string | null): Promise<InsightStatsPair> {
  const segment = resolveSegment(productType);
  const [comp, own] = await Promise.all([loadMarketAds("ad_library"), loadMarketAds("own")]);
  const prices = priceReference(comp.filter((a) => a.jev));
  const pick = (ads: MarketAd[]) => ads.filter((a) => inSegment(segment, a.productType));
  const compAds = pick(comp);
  const ownAds = pick(own);
  const compUnits = familyUnits(compAds.filter((a) => a.jev).map((a) => toStatsAd(a, prices)), "ad_library");
  const ownUnits = familyUnits(ownAds.filter((a) => a.jev).map((a) => toStatsAd(a, prices)), "own");
  const directions = (core: StatsCore) => new Map(core.features.map((f) => [f.key, f.direction]));
  const compFirst = computeStats(compUnits, "ad_library");
  const ownFirst = computeStats(ownUnits, "own");
  const basis = ownTierBasis(ownAds);

  const wrap = (core: StatsCore, source: "ad_library" | "own", ads: MarketAd[], units: StatsUnit[]): InsightStats => {
    const notes: string[] = [];
    const analysed = ads.filter((a) => a.jev).length;
    if (!analysed) notes.push("No ad in this segment has Jev v2 judgements yet.");
    if (core.comparison === "winners_vs_rest" && core.winnersN) notes.push(`Fewer than ${MIN_GROUP} loser families: winners are compared with every other family.`);
    const winnerUnits = units.filter((u) => u.tier === "winner");
    const top = [...new Set(winnerUnits.map((u) => u.advertiser))]
      .map((id) => ({ id, n: winnerUnits.filter((u) => u.advertiser === id).length, name: winnerUnits.find((u) => u.advertiser === id)!.advertiserName }))
      .sort((a, b) => b.n - a.n)[0];
    if (source === "ad_library" && top && winnerUnits.length >= 2 && top.n / winnerUnits.length > 0.5) {
      notes.push(`${top.n} of ${winnerUnits.length} winning families are ${top.name}'s — a pattern only they use can look like "what wins".`);
    }
    if (source === "own" && basis === "raw_cpc") {
      notes.push("Our ads are tiered on raw cost per conversation, which also measures WHEN an ad ran (Dec 2024 was cheap), until the period-relative cost index exists.");
    }
    return {
      version: 2,
      source,
      segment: { key: segment.key, label: segment.label, productTypes: segment.types },
      unit: "creative_family",
      tierBasis: source === "ad_library" ? "behaviour" : basis,
      adsAnalysed: analysed,
      adsSkipped: ads.length - analysed,
      priceReference: Object.entries(prices)
        .filter(([type]) => inSegment(segment, type))
        .map(([productType, v]) => ({ productType, medianGel: v.medianGel, n: v.n })),
      notes,
      computedAt: new Date().toISOString(),
      ...core,
    };
  };

  return {
    competitors: wrap(computeStats(compUnits, "ad_library", directions(ownFirst)), "ad_library", compAds, compUnits),
    own: wrap(computeStats(ownUnits, "own", directions(compFirst)), "own", ownAds, ownUnits),
  };
}

/** The contract entry point (advisor, checker): one source's statistics for a product type, family key or everything. */
export async function computeSegmentStats({ productType, source }: { productType?: string | null; source: "ad_library" | "own" }): Promise<InsightStats> {
  const pair = await computeSegmentStatsPair(productType);
  return source === "own" ? pair.own : pair.competitors;
}

// ─── The written report (v2) ──────────────────────────────────────────────────────────────

const STRENGTHS = ["strong", "moderate", "weak", "anecdotal"] as const;

/**
 * What the writer returns. No numeric fields and no array bounds on purpose: every count is attached
 * by code from the row the finding names, and caps are applied in code (strict structured output
 * differs across providers on maxItems).
 */
export const InsightReportDraft = z.object({
  headline: z.string().describe("One sentence: the single most useful thing to do (or avoid) in our next ad for this segment, honest about the evidence grades."),
  differentiators: z
    .array(
      z.object({
        statKey: z
          .string()
          .describe("The key of the table row this finding rests on: a STATS feature key (e.g. price_on_request) or 'median:<key>' for a median row (e.g. median:video_sec)."),
        source: z.enum(["competitors", "own_ads", "both"]).describe("Which table the row comes from; 'both' only when both tables have the row."),
        finding: z.string().describe("Plain English: what winners do differently and why it plausibly works. No numbers — code attaches the counts."),
        strength: z.enum(STRENGTHS).describe("Your honest strength; code caps it at the row's evidence grade."),
        exampleAdIds: z.array(z.string()).describe("Up to 4 adArchiveIds from the examples that show it."),
      }),
    )
    .describe("3-7 findings, best-evidenced first, each resting on one table row."),
  copyThis: z.array(z.string()).describe("Up to 6 concrete things our next ad should do, one sentence each."),
  avoidThis: z.array(z.string()).describe("Up to 6 concrete things to avoid, one sentence each."),
  opportunities: z.array(z.string()).describe("Up to 5 angles, offers or proofs competitors under-use that TNLU can truthfully own (use the customer objections)."),
  pricing: z.string().describe("Two or three sentences: how competitors price and package this segment and where our price sits. Only the price facts given; say when the sample is tiny."),
  competitors: z
    .array(z.object({ name: z.string().describe("Advertiser name as given."), positioning: z.string().describe("One line."), standoutTactic: z.string().describe("One line.") }))
    .describe("Up to 6 most important competitors in this segment."),
  caveats: z.array(z.string()).describe("Up to 5 limits of this evidence: sample sizes, one advertiser dominating, proxy metrics."),
});
export type InsightReportDraft = z.infer<typeof InsightReportDraft>;

export type InsightDifferentiator = InsightReportDraft["differentiators"][number] & {
  /** Written by code from the row — never by the model. */
  evidence: string;
  grade: EvidenceGrade;
  /** False when statKey names no row in the tables (the finding is then anecdotal at most). */
  known: boolean;
  winnersK: number | null;
  winnersN: number | null;
  othersK: number | null;
  othersN: number | null;
  distinctAdvertisers: number | null;
  p: number | null;
};

export type PriceFact = { productType: string; label: string; n: number; minGel: number | null; medianGel: number | null; maxGel: number | null };

export type InsightReportV2 = Omit<InsightReportDraft, "differentiators"> & {
  version: 2;
  status: "done";
  segment: { key: string; label: string; productTypes: string[] | null };
  differentiators: InsightDifferentiator[];
  priceFacts: PriceFact[];
  cappedCount: number;
  /** What the writer call cost (USD), when the provider reported it. */
  costUsd?: number | null;
};

function rowEvidence(row: FeatureRow, who: string): string {
  const others = "others";
  return `${who}: winners ${row.winnersK}/${row.winnersN} (${row.winnersPct}%) vs ${others} ${row.othersK}/${row.othersN} (${row.othersPct}%), ${row.diffPts > 0 ? "+" : ""}${row.diffPts} pts, p=${row.p}, ${row.distinctSources} ${who === "Competitors" ? "advertiser" : "ad famil"}${row.distinctSources === 1 ? (who === "Competitors" ? "" : "y") : who === "Competitors" ? "s" : "ies"} behind it — ${row.grade}`;
}

function medianEvidence(row: MedianRow, who: string): string {
  return `${who}: median ${row.label} ${row.winners ?? "—"}${row.unit ? ` ${row.unit}` : ""} for winners vs ${row.others ?? "—"} for others (n ${row.winnersN} vs ${row.othersN})`;
}

/**
 * The model explains; code decides how much to trust it. Every differentiator's numbers come from
 * the row it names, its strength is capped at that row's grade (medians have no test: weak at most),
 * example ids must be real, and list lengths are capped. Exported for tests.
 */
export function finalizeReport(
  draft: InsightReportDraft,
  pair: { competitors: StatsCore | null; own: StatsCore | null },
  ctx: { segment: InsightReportV2["segment"]; knownAdIds: Set<string>; priceFacts: PriceFact[]; notes: string[] },
): InsightReportV2 {
  let cappedCount = 0;
  const differentiators: InsightDifferentiator[] = draft.differentiators.slice(0, 7).map((d) => {
    const exampleAdIds = d.exampleAdIds.filter((id) => ctx.knownAdIds.has(id)).slice(0, 4);
    const base = { ...d, exampleAdIds, winnersK: null, winnersN: null, othersK: null, othersN: null, distinctAdvertisers: null, p: null };
    const cap = (grade: EvidenceGrade, evidence: string, known: boolean, extra: Partial<InsightDifferentiator> = {}): InsightDifferentiator => {
      const strength = minGrade(d.strength, grade);
      if (strength !== d.strength) cappedCount++;
      return { ...base, ...extra, strength, grade, evidence, known };
    };

    if (d.statKey.startsWith("median:")) {
      const key = d.statKey.slice("median:".length);
      const rows = [
        d.source !== "own_ads" ? pair.competitors?.medians.find((m) => m.key === key) : undefined,
        d.source !== "competitors" ? pair.own?.medians.find((m) => m.key === key) : undefined,
      ];
      const found = rows.filter((r): r is MedianRow => Boolean(r));
      if (!found.length) return cap("anecdotal", "No such median in the tables.", false);
      const evidence = rows.map((r, i) => (r ? medianEvidence(r, i === 0 ? "Competitors" : "Our ads") : null)).filter(Boolean).join(" · ");
      const small = found.every((r) => Math.min(r.winnersN, r.othersN) < MIN_GROUP);
      return cap(small ? "anecdotal" : "weak", evidence, true);
    }

    const comp = pair.competitors?.features.find((f) => f.key === d.statKey);
    const own = pair.own?.features.find((f) => f.key === d.statKey);
    const rows =
      d.source === "competitors" ? { comp, own: undefined } : d.source === "own_ads" ? { comp: undefined, own } : { comp, own };
    if (!rows.comp && !rows.own) return cap("anecdotal", "Not in the counted table (not measured enough, or it never varied).", false);
    const primary = (rows.comp ?? rows.own)!;
    let grade: EvidenceGrade;
    if (rows.comp && rows.own) {
      const agree = rows.comp.direction === rows.own.direction && rows.comp.direction !== "no_difference";
      grade = agree ? (GRADE_RANK[rows.comp.grade] >= GRADE_RANK[rows.own.grade] ? rows.comp.grade : rows.own.grade) : "anecdotal";
    } else grade = primary.grade;
    const evidence = [rows.comp ? rowEvidence(rows.comp, "Competitors") : null, rows.own ? rowEvidence(rows.own, "Our ads") : null]
      .filter(Boolean)
      .join(" · ");
    return cap(grade, rows.comp && rows.own && grade === "anecdotal" ? `${evidence} · the two sources disagree` : evidence, true, {
      winnersK: primary.winnersK,
      winnersN: primary.winnersN,
      othersK: primary.othersK,
      othersN: primary.othersN,
      distinctAdvertisers: primary.distinctSources,
      p: primary.p,
    });
  });

  const caveats = [...draft.caveats.slice(0, 5), ...ctx.notes];
  if (cappedCount) caveats.push(`${cappedCount} finding${cappedCount === 1 ? " was" : "s were"} capped at the evidence grade of its table row.`);
  return {
    version: 2,
    status: "done",
    segment: ctx.segment,
    headline: draft.headline,
    differentiators,
    copyThis: draft.copyThis.slice(0, 6),
    avoidThis: draft.avoidThis.slice(0, 6),
    opportunities: draft.opportunities.slice(0, 5),
    pricing: draft.pricing,
    competitors: draft.competitors.slice(0, 6),
    caveats,
    priceFacts: ctx.priceFacts,
    cappedCount,
  };
}

function tableBlock(title: string, s: InsightStats): string {
  if (!s.adsAnalysed) return `${title}: no analysed ads in this segment.`;
  const others = s.comparison === "winners_vs_losers" ? "losers" : "all other families";
  const rows = s.features.map(
    (f) =>
      `- ${f.key} (${f.label}): winners ${f.winnersK}/${f.winnersN}, ${others} ${f.othersK}/${f.othersN}, ${f.diffPts > 0 ? "+" : ""}${f.diffPts} pts, p=${f.p}, distinct ${s.source === "own" ? "families" : "advertisers"} ${f.distinctSources} → grade ${f.grade}`,
  );
  const medians = s.medians.map((m) => `- median:${m.key} (${m.label}): winners ${m.winners ?? "—"} (n ${m.winnersN}) vs ${m.others ?? "—"} (n ${m.othersN})`);
  const dropped = s.dropped.map((d) => `${d.key} (${d.reason})`).join(", ");
  return `${title} — unit = creative family; ${s.winnersN} winner families (${s.winnerAdvertisers} advertisers) vs ${s.othersN} ${others}; tiers: ${s.tierBasis}.
${rows.join("\n") || "(no feature passed the coverage and variance rules)"}
Medians:
${medians.join("\n") || "(none)"}
Not compared: ${dropped || "none"}
Notes: ${s.notes.join(" ") || "none"}`;
}

function exampleLine(a: MarketAd): string {
  const j = a.jev;
  return JSON.stringify({
    adArchiveId: a.adArchiveId,
    advertiser: a.pageName,
    tier: a.tier,
    ...(a.own
      ? { spendUsd: a.own.spend, conversations: a.own.conversations, costPerConversation: a.own.costPerConversation, costIndex: a.own.costIndex }
      : { daysRunning: a.lifetimeDays, copies: a.collationCount }),
    format: a.displayFormat,
    product: a.productType,
    hookDevice: j ? labelOf(HOOK_DEVICE_LABEL, j.creative.hookDevice.choice) : null,
    archetype: j ? labelOf(ARCHETYPE_LABEL, j.creative.creativeArchetype.choice) : null,
    angle: j ? labelOf(ANGLE_LABEL, j.message.primaryAngle.choice) : null,
    channel: j ? labelOf(CHANNEL_LABEL, j.offer.conversionChannel.choice) : null,
    hook: hookLine(a.analysis),
    price: a.price,
    summary: summaryLine(a.analysis),
  });
}

/** Single-camera price landscape per product type in the segment (competitor families). Exported for the market page too. */
export function priceFactsFor(segment: Segment, comp: MarketAd[]): PriceFact[] {
  const byType = new Map<string, Map<string, number>>();
  for (const ad of comp) {
    if (ad.price === null || !ad.productType || !inSegment(segment, ad.productType)) continue;
    const fam = byType.get(ad.productType) ?? new Map<string, number>();
    fam.set(ad.familyKey, Math.min(ad.price, fam.get(ad.familyKey) ?? Infinity));
    byType.set(ad.productType, fam);
  }
  return [...byType.entries()]
    .map(([type, fam]) => {
      const values = [...fam.values()];
      return { productType: type, label: labelOf(PRODUCT_LABEL, type), n: values.length, minGel: Math.min(...values), medianGel: medianOf(values), maxGel: Math.max(...values) };
    })
    .sort((a, b) => (a.productType === segment.focusType ? -1 : b.productType === segment.focusType ? 1 : b.n - a.n));
}

type JobLog = { at: string; msg: string }[];
type StoredJob = { version: 2; status: "running" | "error"; segment: InsightReportV2["segment"]; startedAt: string; steps: JobLog; error?: string };

/** A report job older than this is treated as dead (the process restarted or the call hung). */
const STALE_JOB_MS = 10 * 60_000;

async function logStep(jobId: string | undefined, job: StoredJob | null, msg: string) {
  if (!jobId || !job) return;
  job.steps.push({ at: new Date().toISOString(), msg });
  await prisma.competitorInsight.update({ where: { id: jobId }, data: { report: job as unknown as Prisma.InputJsonValue } }).catch(() => undefined);
}

/**
 * Counts, has WRITER_MODEL explain, re-checks. With `jobId` it fills that running row (the API's
 * background job); without, it creates a row (scripts). Refuses only when no ad in the segment has Jev
 * v2 judgements — small groups are handled by the grades, not by refusing.
 */
export async function generateInsight(opts: { productType?: string | null; jobId?: string } = {}): Promise<{ id: string; costUsd: number | null } | { error: string }> {
  const segment = resolveSegment(opts.productType);
  const seg = { key: segment.key, label: segment.label, productTypes: segment.types };
  const job: StoredJob | null = opts.jobId ? { version: 2, status: "running", segment: seg, startedAt: new Date().toISOString(), steps: [] } : null;
  await logStep(opts.jobId, job, "Counting creative families, features and medians…");

  const pair = await computeSegmentStatsPair(segment.key);
  if (!pair.competitors.adsAnalysed && !pair.own.adsAnalysed) {
    return { error: `No ad in "${segment.label}" has Jev v2 judgements yet — they are added after each scan.` };
  }
  const [comp, own, products, voice] = await Promise.all([
    loadMarketAds("ad_library"),
    loadMarketAds("own"),
    prisma.product.findMany({ where: { isActive: true, archivedAt: null }, select: { name: true, nameKa: true, salePriceGel: true, kind: true } }),
    prisma.competitorCustomerVoice.findMany({ select: { productType: true, objections: true } }),
  ]);
  const inSeg = (a: MarketAd) => a.jev !== null && inSegment(segment, a.productType);
  const compAds = comp.filter(inSeg);
  const ownAds = own.filter(inSeg);
  const priceFacts = priceFactsFor(segment, comp);
  const voiceRows = voice.filter((v) => (segment.types === null ? v.productType !== "not_camera" : inSegment(segment, v.productType)));
  const objectionCounts = new Map<string, number>();
  for (const v of voiceRows) for (const o of v.objections) objectionCounts.set(o, (objectionCounts.get(o) ?? 0) + 1);
  const topObjections = [...objectionCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);

  const pickExamples = (ads: MarketAd[], winners: boolean) =>
    ads
      .filter((a) => (winners ? a.tier === "winner" : a.tier === "loser" || a.tier === "average"))
      .filter((a, i, all) => all.findIndex((b) => b.familyKey === a.familyKey) === i)
      .slice(0, 8);
  const examples = [...pickExamples(compAds, true), ...pickExamples(compAds, false), ...pickExamples(ownAds, true), ...pickExamples(ownAds, false)];
  const advertisers = [...new Set(compAds.map((a) => a.pageName))].map((name) => ({
    name,
    ads: compAds.filter((a) => a.pageName === name).length,
    winners: compAds.filter((a) => a.pageName === name && a.tier === "winner").length,
  }));

  await logStep(opts.jobId, job, `Writing the report with ${WRITER_MODEL()}…`);
  const res = await generateStructured({
    schema: InsightReportDraft,
    schemaName: "insight_report_v2",
    model: WRITER_MODEL(),
    maxTokens: 8_000,
    temperature: 0.3,
    system: `You are a direct-response ad strategist advising TNLU Security, a small Georgian seller of security cameras that sells through Facebook/Instagram ads and closes sales in Messenger (cash on delivery).
You get COUNTED statistics for one product segment, computed by code:
1. COMPETITOR ads (Meta Ad Library): "winner" is inferred from behaviour — kept running, relaunched, duplicated — because Meta publishes no spend for Georgian ads.
2. TNLU's OWN ads: judged by real cost per started Messenger conversation (tier basis given).
The unit is the creative FAMILY (one creative relaunched many times counts once). Each feature row has k/n per group, a Fisher p, the number of distinct advertisers behind it, and a GRADE computed by code: anecdotal < weak < moderate < strong.
Rules:
- Every differentiator must name ONE row by its key (statKey), exactly as listed. Never invent statistics and never write numbers in "finding" — code attaches the counts.
- Your strength may not exceed the row's grade; anecdotal rows are hints, say so.
- A pattern carried by one advertiser is that advertiser's template, not a market rule.
- Website/landing-page funnels differ from TNLU's Messenger funnel: do not recommend copying them blindly.
- Customer objections are what TNLU's buyers raised in real chats — use them for opportunities.
- Never claim features or terms for TNLU's products; you only describe patterns.`,
    user: `SEGMENT: ${segment.label}

${tableBlock("COMPETITOR ADS", pair.competitors)}

${tableBlock("TNLU'S OWN ADS", pair.own)}

PRICE FACTS (single-camera current prices, one per competitor creative family): ${JSON.stringify(priceFacts)}
TNLU products and prices (GEL): ${products.map((p) => `${p.nameKa ?? p.name} ${Number(p.salePriceGel)}${p.kind === "bundle" ? " (offer)" : ""}`).join("; ")}
COMPETITORS IN THIS SEGMENT (analysed ads, winners): ${JSON.stringify(advertisers)}
CUSTOMER OBJECTIONS in ${voiceRows.length} of TNLU's Messenger chats for this segment (chats raising each): ${topObjections.map(([k, n]) => `${labelOf(OBJECTION_LABEL, k)} ${n}`).join("; ") || "none labelled"}

EXAMPLE ADS (winners first, then others; competitors, then ours):
${examples.map(exampleLine).join("\n")}`,
  });

  await logStep(opts.jobId, job, "Checking every number and grade against the tables…");
  const report = finalizeReport(res.data, pair, {
    segment: seg,
    knownAdIds: new Set([...compAds, ...ownAds].map((a) => a.adArchiveId)),
    priceFacts,
    notes: [...new Set([...pair.competitors.notes, ...pair.own.notes])],
  });
  const data = {
    model: res.model,
    adCount: pair.competitors.adsAnalysed + pair.own.adsAnalysed,
    stats: { version: 2, competitors: pair.competitors, own: pair.own } as unknown as Prisma.InputJsonValue,
    report: { ...report, costUsd: res.cost } as unknown as Prisma.InputJsonValue,
  };
  const row = opts.jobId
    ? await prisma.competitorInsight.update({ where: { id: opts.jobId }, data })
    : await prisma.competitorInsight.create({ data });
  return { id: row.id, costUsd: res.cost };
}

/** Starts a report job row (the API runs it with after()); refuses a second job for the same segment. */
export async function startInsightJob(productType?: string | null): Promise<{ id: string; busy: boolean }> {
  const segment = resolveSegment(productType);
  const running = await prisma.competitorInsight.findMany({
    where: { model: "pending" },
    select: { id: true, createdAt: true, report: true },
  });
  for (const r of running) {
    const job = r.report as StoredJob | null;
    if (job?.status !== "running") continue;
    if (Date.now() - r.createdAt.getTime() > STALE_JOB_MS) {
      await prisma.competitorInsight.update({
        where: { id: r.id },
        data: { report: { ...job, status: "error", error: "The report job stopped without finishing." } as unknown as Prisma.InputJsonValue },
      });
    } else if (job.segment?.key === segment.key) return { id: r.id, busy: true };
  }
  const job: StoredJob = { version: 2, status: "running", segment: { key: segment.key, label: segment.label, productTypes: segment.types }, startedAt: new Date().toISOString(), steps: [] };
  const row = await prisma.competitorInsight.create({ data: { model: "pending", adCount: 0, stats: {}, report: job as unknown as Prisma.InputJsonValue } });
  return { id: row.id, busy: false };
}

/** Runs a started job to done | error. Never throws. */
export async function runInsightJob(id: string): Promise<void> {
  const row = await prisma.competitorInsight.findUnique({ where: { id }, select: { report: true } });
  const job = row?.report as StoredJob | null;
  if (!job) return;
  try {
    const res = await generateInsight({ productType: job.segment.key, jobId: id });
    if ("error" in res) {
      await prisma.competitorInsight.update({ where: { id }, data: { report: { ...job, status: "error", error: res.error } as unknown as Prisma.InputJsonValue } });
    }
  } catch (err) {
    console.error("[competitors] insight report failed:", err instanceof Error ? err.message : err);
    const current = (await prisma.competitorInsight.findUnique({ where: { id }, select: { report: true } }))?.report as StoredJob | null;
    await prisma.competitorInsight.update({
      where: { id },
      data: { report: { ...(current ?? job), status: "error", error: "The writer model failed — try again in a minute." } as unknown as Prisma.InputJsonValue },
    });
  }
}

export type InsightJobStatus = { id: string; status: "running" | "done" | "error"; steps: JobLog; error: string | null };

export async function insightJobStatus(id: string): Promise<InsightJobStatus | null> {
  const row = await prisma.competitorInsight.findUnique({ where: { id }, select: { id: true, createdAt: true, report: true } });
  if (!row) return null;
  const r = row.report as { status?: string; steps?: JobLog; error?: string } | null;
  if (r?.status === "running" && Date.now() - row.createdAt.getTime() > STALE_JOB_MS) {
    return { id, status: "error", steps: r.steps ?? [], error: "The report job stopped without finishing." };
  }
  const status = r?.status === "running" ? "running" : r?.status === "error" ? "error" : "done";
  return { id, status, steps: r?.steps ?? [], error: r?.error ?? null };
}

// ─── Reading reports back (v1 rows keep rendering) ────────────────────────────────────────

/** v1 statistics, as stored by the first version of this module. */
export type LegacyInsightStats = {
  comparison: "winners_vs_losers" | "winners_vs_rest";
  winnersN: number;
  othersN: number;
  features: { feature: string; label: string; winners: number; winnersN: number; others: number; othersN: number; diffPts: number }[];
  medians: { label: string; winners: number | null; others: number | null }[];
};

export type InsightView =
  | { version: 1; id: string; createdAt: Date; model: string; adCount: number; stats: { competitors: LegacyInsightStats; own: LegacyInsightStats | null }; report: LegacyInsightReport }
  | { version: 2; id: string; createdAt: Date; model: string; adCount: number; stats: { competitors: InsightStats; own: InsightStats }; report: InsightReportV2 };

/**
 * The newest finished report — for one segment when given (v1 reports covered all cameras). Running
 * and failed job rows are skipped, so callers always get a complete report or null.
 */
export async function latestInsight(segmentKey?: string | null): Promise<InsightView | null> {
  const wanted = segmentKey ? resolveSegment(segmentKey).key : null;
  const rows = await prisma.competitorInsight.findMany({ where: { model: { not: "pending" } }, orderBy: { createdAt: "desc" }, take: 50 });
  for (const row of rows) {
    const report = row.report as { version?: number; status?: string; segment?: { key?: string } } | null;
    if (!report) continue;
    if (report.version === 2) {
      if (report.status !== "done") continue;
      if (wanted && report.segment?.key !== wanted) continue;
      return { version: 2, id: row.id, createdAt: row.createdAt, model: row.model, adCount: row.adCount, stats: row.stats as unknown as { competitors: InsightStats; own: InsightStats }, report: row.report as unknown as InsightReportV2 };
    }
    if (wanted && wanted !== "all") continue;
    return {
      version: 1,
      id: row.id,
      createdAt: row.createdAt,
      model: row.model,
      adCount: row.adCount,
      stats: row.stats as unknown as { competitors: LegacyInsightStats; own: LegacyInsightStats | null },
      report: row.report as unknown as LegacyInsightReport,
    };
  }
  return null;
}
