import { computeSegmentStatsPair, type InsightStats } from "@/lib/competitors/insights";
import type { StatRow } from "@/lib/competitors/advisor/evidence";

/**
 * Adapters from the insights module (agent D) to what the advisor and the checker consume. Kept in
 * one file so a change in D's shapes is fixed here once.
 */

export function statRows(stats: InsightStats | null | undefined): StatRow[] {
  return (stats?.features ?? []).map((f) => ({
    key: f.key,
    label: f.label,
    winnersK: f.winnersK,
    winnersN: f.winnersN,
    othersK: f.othersK,
    othersN: f.othersN,
    diffPts: f.diffPts,
    distinct: f.distinctSources,
    grade: f.grade,
  }));
}

export type SegmentEvidence = { competitors: InsightStats; own: InsightStats; rows: { competitors: StatRow[]; own: StatRow[] } };

/** Both comparisons for one product segment (competitors by behaviour, our ads by real cost). */
export async function segmentEvidence(productType: string | null): Promise<SegmentEvidence> {
  const pair = await computeSegmentStatsPair(productType);
  return { ...pair, rows: { competitors: statRows(pair.competitors), own: statRows(pair.own) } };
}

/** InsightStats trimmed for a model: every row keeps its k/n, grade and distinct sources. */
export function compactStats(s: InsightStats) {
  return {
    segment: s.segment.label,
    source: s.source,
    comparison: s.comparison,
    tierBasis: s.tierBasis,
    unit: "creative family (copies of one creative count once)",
    winnersN: s.winnersN,
    othersN: s.othersN,
    advertisers: s.advertisers,
    winnerAdvertisers: s.winnerAdvertisers,
    adsAnalysed: s.adsAnalysed,
    adsSkipped: s.adsSkipped,
    features: s.features.map((f) => ({
      key: f.key,
      label: f.label,
      winners: `${f.winnersK}/${f.winnersN}`,
      others: `${f.othersK}/${f.othersN}`,
      diffPts: f.diffPts,
      p: Math.round(f.p * 100) / 100,
      distinctSources: f.distinctSources,
      grade: f.grade,
      examples: f.examples.slice(0, 3),
    })),
    notMeasurable: s.dropped.map((d) => `${d.key} (${d.reason})`),
    medians: s.medians.filter((m) => m.winners !== null || m.others !== null).map((m) => ({ label: m.label, unit: m.unit, winners: m.winners, winnersN: m.winnersN, others: m.others, othersN: m.othersN })),
    notes: s.notes,
  };
}

// ─── market and advertiser profiles (D's market.ts / profiles.ts) ─────────────────────────

export { getMarketOverview as marketOverview } from "@/lib/competitors/market";
export { getCompetitorProfile as competitorProfile } from "@/lib/competitors/profiles";
