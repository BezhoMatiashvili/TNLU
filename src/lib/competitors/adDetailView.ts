import { prisma } from "@/lib/db";
import { parseArchive } from "@/lib/competitors/archive";
import { parseStoredAnalysis } from "@/lib/competitors/adDetail";
import { lifetimeDays, type ScoreDetail } from "@/lib/competitors/scoring";
import type { OwnScoreDetail } from "@/lib/competitors/ownScoringCore";
import { parseStoredTeardown } from "@/lib/competitors/teardown";
import { thumbAspect, type KeyFrame, type VideoMeasurements } from "@/lib/competitors/media";
import type { RealMetrics } from "@/lib/competitors/ownAds";

/** Everything the ad page (/competitors/ads/[adId]) shows, with every JSON column parsed version-aware. */

export type AdDetailView = NonNullable<Awaited<ReturnType<typeof getAdDetailView>>>;

export async function getAdDetailView(id: string) {
  const ad = await prisma.competitorAd.findUnique({
    where: { id },
    include: {
      page: { select: { name: true, pageId: true, profileUrl: true, likeCount: true, relevanceReason: true, status: true } },
      concept: { select: { id: true, adCount: true, activeAdCount: true, launches: true, spanDays: true, firstStart: true, lastSeenAt: true, maxCollation: true, tier: true } },
    },
  });
  if (!ad) return null;
  const [thumbRow, siblings] = await Promise.all([
    prisma.competitorAd.findUnique({ where: { id }, select: { thumb: true } }),
    ad.conceptId
      ? prisma.competitorAd.findMany({
          where: { conceptId: ad.conceptId, id: { not: id } },
          select: { id: true, adArchiveId: true, startDate: true, isActive: true, tier: true, displayFormat: true },
          orderBy: { startDate: "asc" },
          take: 12,
        })
      : Promise.resolve([]),
  ]);
  const siblingThumbs = new Set(
    siblings.length
      ? (await prisma.competitorAd.findMany({ where: { id: { in: siblings.map((s) => s.id) }, thumb: { not: null } }, select: { id: true } })).map((s) => s.id)
      : [],
  );
  const archive = parseArchive(ad.archive);
  const detail = ad.scoreDetail as (ScoreDetail & { kind?: undefined }) | OwnScoreDetail | null;
  return {
    ...ad,
    hasThumb: Boolean(thumbRow?.thumb),
    thumbAspect: thumbRow?.thumb ? await thumbAspect(Buffer.from(thumbRow.thumb)) : null,
    parsed: parseStoredAnalysis(ad.analysis, ad.analysisVersion),
    measurements: (ad.measurements as VideoMeasurements | null) ?? null,
    frames: (ad.frames as KeyFrame[] | null) ?? [],
    realMetrics: (ad.realMetrics as RealMetrics | null) ?? null,
    competitorScore: detail && detail.kind !== "own_cost_index" ? (detail as ScoreDetail) : null,
    ownScore: detail?.kind === "own_cost_index" ? (detail as OwnScoreDetail) : null,
    teardownState: parseStoredTeardown(ad.teardown),
    archivedVideo: archive.some((e) => e.kind === "video"),
    archivedImage: archive.some((e) => e.kind === "image"),
    lifetime: lifetimeDays({ ...ad, platformCount: ad.platforms.length }, new Date()),
    siblings: siblings.map((s) => ({ ...s, hasThumb: siblingThumbs.has(s.id) })),
  };
}
