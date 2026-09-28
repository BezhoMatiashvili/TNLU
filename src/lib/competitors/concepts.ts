import { prisma } from "@/lib/db";
import { RELEVANT_AT } from "@/lib/competitors/analyze";
import { visualHash } from "@/lib/competitors/media";
import {
  conceptKey,
  conceptStats,
  groupCompetitorConcepts,
  groupOwnFamilies,
  type ConceptAd,
} from "@/lib/competitors/conceptsCore";

/**
 * Rebuilds competitor_concept from the ads (grouping rules in conceptsCore.ts) and points every ad
 * at its concept. Runs after analysis (which stores each ad's thumbnail and perceptual hash) and
 * before scoring, which reads a concept's span and relaunches.
 */

const ownVideoId = (raw: unknown): string | null => {
  const creative = (raw as { creative?: { video_id?: unknown } } | null)?.creative;
  return typeof creative?.video_id === "string" ? creative.video_id : null;
};

/** Hashes stored thumbnails that do not have a perceptual hash yet (v1-era ads). */
async function fillMissingHashes(): Promise<number> {
  const missing = await prisma.competitorAd.findMany({ where: { visualHash: null, thumb: { not: null } }, select: { id: true, thumb: true } });
  let filled = 0;
  for (const ad of missing) {
    const hash = ad.thumb ? await visualHash(Buffer.from(ad.thumb)) : null;
    if (!hash) continue;
    await prisma.competitorAd.update({ where: { id: ad.id }, data: { visualHash: hash } });
    filled++;
  }
  return filled;
}

export async function refreshConcepts(now = new Date()): Promise<{ concepts: number; multiLaunch: number }> {
  await fillMissingHashes();
  const rows = await prisma.competitorAd.findMany({
    where: { OR: [{ source: "ad_library", relevance: { gte: RELEVANT_AT } }, { source: "own" }] },
    select: {
      id: true, pageId: true, source: true, visualHash: true, collationId: true, body: true, startDate: true,
      lastDeliveryDate: true, lastSeenAt: true, stoppedAt: true, isActive: true, collationCount: true, rawSnapshot: true,
    },
  });
  const toConceptAd = (r: (typeof rows)[number]): ConceptAd => ({
    id: r.id,
    pageId: r.pageId,
    visualHash: r.visualHash,
    collationId: r.collationId,
    videoId: r.source === "own" ? ownVideoId(r.rawSnapshot) : null,
    body: r.body,
    startDate: r.startDate,
    lastDeliveryDate: r.lastDeliveryDate,
    lastSeenAt: r.lastSeenAt,
    stoppedAt: r.stoppedAt,
    isActive: r.isActive,
    collationCount: r.collationCount,
  });
  const groups = [
    ...groupCompetitorConcepts(rows.filter((r) => r.source === "ad_library").map(toConceptAd)).map((g) => ({ source: "ad_library" as const, g })),
    ...groupOwnFamilies(rows.filter((r) => r.source === "own").map(toConceptAd)).map((g) => ({ source: "own" as const, g })),
  ];

  let concepts = 0;
  let multiLaunch = 0;
  const assigned: string[] = [];
  for (const { source, g } of groups) {
    const key = conceptKey(g, source);
    if (!key) continue;
    const stats = conceptStats(g, now);
    // Our families span ad sets on one page; a competitor concept never crosses advertisers.
    const pageId = g[0]!.pageId;
    const concept = await prisma.competitorConcept.upsert({
      where: { pageId_visualHash: { pageId, visualHash: key } },
      create: { pageId, visualHash: key, source, ...stats },
      update: { source, ...stats },
      select: { id: true },
    });
    const ids = g.map((a) => a.id);
    await prisma.competitorAd.updateMany({ where: { id: { in: ids } }, data: { conceptId: concept.id } });
    assigned.push(...ids);
    concepts++;
    if (stats.launches >= 2) multiLaunch++;
  }
  await prisma.competitorAd.updateMany({ where: { conceptId: { not: null }, id: { notIn: assigned } }, data: { conceptId: null } });
  await prisma.competitorConcept.deleteMany({ where: { ads: { none: {} } } });
  return { concepts, multiLaunch };
}
