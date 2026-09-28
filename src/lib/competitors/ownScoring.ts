import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { RELEVANT_AT } from "@/lib/competitors/analyze";
import { parseStoredAnalysis } from "@/lib/competitors/adDetail";
import { conceptKey, groupOwnFamilies, type ConceptAd } from "@/lib/competitors/conceptsCore";
import { scoreOwnByCostIndex, spendTiming, type OwnAdCost } from "@/lib/competitors/ownScoringCore";
import type { RealMetrics } from "@/lib/competitors/ownAds";

/**
 * Tiers our own ads on the family-excluded, period-relative cost index (ownScoringCore.ts). Replaces
 * the raw cost-per-conversation tiers of ownAds.ts, which measured the calendar more than the creative.
 * Only our camera ads count: the ad account is shared with other businesses, whose ads are left unranked.
 */

const CONVERSATION = "onsite_conversion.messaging_conversation_started_7d";
const TIER_RANK: Record<string, number> = { winner: 3, average: 2, loser: 1, new: 0 };

function conversationsOf(actions: unknown): number {
  let total = 0;
  for (const a of (actions as { action_type?: string; value?: string }[] | null) ?? []) {
    if (a.action_type === CONVERSATION) total += Number(a.value) || 0;
  }
  return total;
}

export async function rescoreOwnAds(): Promise<{ judged: number }> {
  const own = await prisma.competitorAd.findMany({
    where: { source: "own" },
    select: {
      id: true, adArchiveId: true, pageId: true, relevance: true, analysis: true, analysisVersion: true, rawSnapshot: true, body: true,
      visualHash: true, collationId: true, startDate: true, lastDeliveryDate: true, lastSeenAt: true, stoppedAt: true, isActive: true,
      collationCount: true, realMetrics: true, conceptId: true,
    },
  });
  // The v2 judgement of an analysed ad wins over the row's relevance (the sync marks every own ad relevant).
  const isCamera = (a: (typeof own)[number]) => {
    const parsed = parseStoredAnalysis(a.analysis, a.analysisVersion);
    const judged = parsed?.version === 2 ? parsed.v2.decisions.offer.relevant.noul : null;
    return (judged ?? a.relevance ?? 0) >= RELEVANT_AT;
  };
  const camera = own.filter(isCamera);
  const others = own.filter((a) => !isCamera(a));

  const conceptAds: ConceptAd[] = camera.map((a) => {
    const creative = (a.rawSnapshot as { creative?: { video_id?: unknown } } | null)?.creative;
    return {
      id: a.id, pageId: a.pageId, visualHash: a.visualHash, collationId: a.collationId,
      videoId: typeof creative?.video_id === "string" ? creative.video_id : null,
      body: a.body, startDate: a.startDate, lastDeliveryDate: a.lastDeliveryDate, lastSeenAt: a.lastSeenAt,
      stoppedAt: a.stoppedAt, isActive: a.isActive, collationCount: a.collationCount,
    };
  });
  const familyOf = new Map<string, string>();
  for (const group of groupOwnFamilies(conceptAds)) {
    const key = conceptKey(group, "own")!;
    for (const ad of group) familyOf.set(ad.id, key);
  }

  const metaIds = camera.map((a) => a.adArchiveId.replace(/^own:/, ""));
  const daily = await prisma.adInsightDaily.findMany({
    where: { adId: { in: metaIds } },
    select: { adId: true, date: true, spend: true, actionsJson: true },
  });
  const byAd = new Map<string, { date: Date; spend: number; conversations: number }[]>();
  for (const d of daily) {
    byAd.set(d.adId, [...(byAd.get(d.adId) ?? []), { date: d.date, spend: Number(d.spend), conversations: conversationsOf(d.actionsJson) }]);
  }

  let currency = "USD";
  const inputs: OwnAdCost[] = camera.map((a) => {
    const metrics = a.realMetrics as RealMetrics | null;
    if (metrics?.currency) currency = metrics.currency;
    const days = byAd.get(a.adArchiveId.replace(/^own:/, "")) ?? [];
    const timing = spendTiming(days);
    return {
      id: a.id,
      family: familyOf.get(a.id)!,
      spend: days.length ? days.reduce((s, d) => s + d.spend, 0) : (metrics?.spend ?? 0),
      conversations: days.length ? days.reduce((s, d) => s + d.conversations, 0) : (metrics?.conversations ?? 0),
      ...timing,
    };
  });
  const { results } = scoreOwnByCostIndex(inputs, currency);

  const bestByConcept = new Map<string, { tier: string; score: number | null }>();
  const conceptOf = new Map(camera.map((a) => [a.id, a.conceptId]));
  for (const r of results) {
    await prisma.competitorAd.update({
      where: { id: r.id },
      data: { tier: r.tier, score: r.score, scoreDetail: r.detail as unknown as Prisma.InputJsonValue },
    });
    const conceptId = conceptOf.get(r.id);
    if (!conceptId) continue;
    const best = bestByConcept.get(conceptId);
    if (!best || TIER_RANK[r.tier]! > TIER_RANK[best.tier]! || (r.tier === best.tier && (r.score ?? -1) > (best.score ?? -1))) {
      bestByConcept.set(conceptId, { tier: r.tier, score: r.score });
    }
  }
  for (const [conceptId, best] of bestByConcept) {
    await prisma.competitorConcept.update({ where: { id: conceptId }, data: { tier: best.tier, score: best.score } }).catch(() => {});
  }
  if (others.length) {
    await prisma.competitorAd.updateMany({
      where: { id: { in: others.map((a) => a.id) } },
      data: { tier: null, score: null, scoreDetail: { kind: "own_cost_index", reason: "Not a camera ad (another business in the shared ad account) — not ranked." } },
    });
  }
  return { judged: results.filter((r) => r.tier !== "new").length };
}
