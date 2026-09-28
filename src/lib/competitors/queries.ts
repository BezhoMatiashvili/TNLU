import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { RELEVANT_AT } from "@/lib/competitors/analyze";
import { lifetimeDays, type ScoreDetail, type Tier } from "@/lib/competitors/scoring";
import type { StoredAdAnalysis } from "@/lib/competitors/schemas";
import { analysisHookLine, parseStoredAnalysis } from "@/lib/competitors/adDetail";
import type { AdMedia } from "@/lib/competitors/adLibrary";
import type { KeyFrame, VideoMeasurements } from "@/lib/competitors/media";
import type { RealMetrics } from "@/lib/competitors/ownAds";

/** Read models for the /competitors pages. */

export const TIER_ORDER: Tier[] = ["winner", "average", "loser", "new"];

export type ScanRunView = {
  id: string;
  trigger: string;
  status: string;
  startedAt: Date;
  finishedAt: Date | null;
  requests: number;
  stats: Record<string, unknown> | null;
  log: { at: string; msg: string }[];
  error: string | null;
};

export function toRunView(run: Prisma.CompetitorScanRunGetPayload<object>): ScanRunView {
  return {
    id: run.id,
    trigger: run.trigger,
    status: run.status,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    requests: run.requests,
    stats: (run.stats as Record<string, unknown> | null) ?? null,
    log: (run.log as { at: string; msg: string }[] | null) ?? [],
    error: run.error,
  };
}

export async function latestRuns(take = 5): Promise<ScanRunView[]> {
  const runs = await prisma.competitorScanRun.findMany({ orderBy: { startedAt: "desc" }, take });
  return runs.map(toRunView);
}

const cameraAd = { relevance: { gte: RELEVANT_AT }, source: "ad_library" } satisfies Prisma.CompetitorAdWhereInput;

export type CompetitorRow = {
  pageId: string;
  name: string;
  profileUrl: string | null;
  likeCount: number | null;
  status: string;
  statusSource: string;
  focus: string | null;
  sells: string[];
  cameraAds: number;
  liveCameraAds: number;
  winners: number;
  losers: number;
  longestRunningDays: number | null;
  activeAdCount: number | null;
  lastSeenAt: Date;
  igUsername: string | null;
  igFollowers: number | null;
  /** Did the last page walk list every active ad (Ad Library has_next_page=false)? null = never walked. */
  coverageComplete: boolean | null;
  hasProfile: boolean;
};

export async function listCompetitors(statuses: string[] = ["competitor"]): Promise<CompetitorRow[]> {
  const pages = await prisma.competitorPage.findMany({
    where: { status: { in: statuses } },
    include: {
      ads: {
        where: cameraAd,
        select: { tier: true, isActive: true, startDate: true, lastSeenAt: true, lastDeliveryDate: true, stoppedAt: true, pageId: true, id: true, collationCount: true, platforms: true },
      },
    },
  });
  const now = new Date();
  return pages
    .map((p) => {
      const lifetimes = p.ads.filter((a) => a.isActive).map((a) => lifetimeDays({ ...a, platformCount: a.platforms.length }, now));
      return {
        pageId: p.pageId,
        name: p.name,
        profileUrl: p.profileUrl,
        likeCount: p.likeCount,
        status: p.status,
        statusSource: p.statusSource,
        focus: p.relevanceReason,
        sells: p.sells,
        cameraAds: p.ads.length,
        liveCameraAds: p.ads.filter((a) => a.isActive).length,
        winners: p.ads.filter((a) => a.tier === "winner").length,
        losers: p.ads.filter((a) => a.tier === "loser").length,
        longestRunningDays: lifetimes.length ? Math.max(...lifetimes) : null,
        activeAdCount: p.activeAdCount,
        lastSeenAt: p.lastSeenAt,
        igUsername: (p.details as { igUsername?: string | null } | null)?.igUsername ?? null,
        igFollowers: (p.details as { igFollowers?: number | null } | null)?.igFollowers ?? null,
        coverageComplete: (p.coverage as { complete?: boolean | null } | null)?.complete ?? null,
        hasProfile: p.profileAt !== null,
      };
    })
    .sort((a, b) => b.liveCameraAds - a.liveCameraAds || b.cameraAds - a.cameraAds);
}

export async function overviewCounts() {
  const [competitors, candidates, ignored, cameraAds, analysed, winners, keywords, analysedV2, liveCameraAds] = await Promise.all([
    prisma.competitorPage.count({ where: { status: "competitor" } }),
    prisma.competitorPage.count({ where: { status: "candidate" } }),
    prisma.competitorPage.count({ where: { status: "ignored" } }),
    prisma.competitorAd.count({ where: { ...cameraAd, page: { status: "competitor" } } }),
    prisma.competitorAd.count({ where: { ...cameraAd, page: { status: "competitor" }, analysisError: null, analyzedAt: { not: null } } }),
    prisma.competitorAd.count({ where: { ...cameraAd, page: { status: "competitor" }, tier: "winner" } }),
    prisma.competitorKeyword.count(),
    prisma.competitorAd.count({ where: { ...cameraAd, page: { status: "competitor" }, analysisError: null, analysisVersion: 2 } }),
    prisma.competitorAd.count({ where: { ...cameraAd, page: { status: "competitor" }, isActive: true } }),
  ]);
  return { competitors, candidates, ignored, cameraAds, analysed, winners, keywords, analysedV2, liveCameraAds };
}

export type AdCard = {
  id: string;
  adArchiveId: string;
  pageName: string;
  pageId: string;
  tier: Tier | null;
  score: number | null;
  lifetimeDays: number;
  isActive: boolean;
  collationCount: number | null;
  platforms: string[];
  displayFormat: string | null;
  productType: string | null;
  hasThumb: boolean;
  hook: string | null;
  body: string | null;
  analysed: boolean;
  /** Our own ads only. */
  realMetrics: RealMetrics | null;
  source: string;
  startDate: Date;
  analysisVersion: number | null;
  /** Jev v2 judgements (null for v1-only or unanalysed ads). */
  hookDevice: string | null;
  archetype: string | null;
  angle: string | null;
  channel: string | null;
  /** How often the advertiser (re)launched this creative, from B's concepts. */
  conceptLaunches: number | null;
};

export type AdSort = "score" | "newest" | "longest";
export type AdFilters = {
  tier?: string;
  pageId?: string;
  productType?: string;
  format?: string;
  q?: string;
  source?: string;
  hookDevice?: string;
  archetype?: string;
  angle?: string;
  channel?: string;
  sort?: AdSort;
};

/** Filters on Jev v2's stored choices (JSON path), so they only ever match v2-judged ads. */
const choiceFilter = (path: string[], value: string | undefined): Prisma.CompetitorAdWhereInput[] =>
  value ? [{ analysis: { path: [...path, "choice"], equals: value } }] : [];

export async function listAdCards(filters: AdFilters, take = 60): Promise<AdCard[]> {
  const own = filters.source === "own";
  const and: Prisma.CompetitorAdWhereInput[] = [
    ...choiceFilter(["decisions", "creative", "hookDevice"], filters.hookDevice),
    ...choiceFilter(["decisions", "creative", "creativeArchetype"], filters.archetype),
    ...choiceFilter(["decisions", "message", "primaryAngle"], filters.angle),
    ...choiceFilter(["decisions", "offer", "conversionChannel"], filters.channel),
    // Jev v2's type knows solar_wifi; the gate's column does not — match either.
    ...(filters.productType
      ? [{ OR: [{ productType: filters.productType }, { analysis: { path: ["decisions", "offer", "productType", "choice"], equals: filters.productType } }] }]
      : []),
  ];
  const where: Prisma.CompetitorAdWhereInput = {
    ...(own ? { source: "own" } : cameraAd),
    page: { status: own ? "self" : "competitor" },
    ...(filters.tier ? { tier: filters.tier } : {}),
    ...(filters.pageId ? { pageId: filters.pageId } : {}),
    ...(filters.format ? { displayFormat: filters.format } : {}),
    ...(filters.q ? { body: { contains: filters.q, mode: "insensitive" } } : {}),
    ...(and.length ? { AND: and } : {}),
  };
  const sort = filters.sort ?? "score";
  // "Longest running" is computed from dates, so it sorts a wider slice in memory.
  const orderBy: Prisma.CompetitorAdOrderByWithRelationInput[] =
    sort === "newest" ? [{ startDate: "desc" }, { lastSeenAt: "desc" }] : [{ score: { sort: "desc", nulls: "last" } }, { lastSeenAt: "desc" }];
  const [ads, withThumb] = await Promise.all([
    prisma.competitorAd.findMany({
      where,
      orderBy,
      take: sort === "longest" ? Math.max(take, 500) : take,
      select: {
        id: true, adArchiveId: true, pageId: true, tier: true, score: true, isActive: true, collationCount: true,
        platforms: true, displayFormat: true, productType: true, body: true, analysis: true, analysisVersion: true, analyzedAt: true,
        analysisError: true, startDate: true, lastSeenAt: true, lastDeliveryDate: true, stoppedAt: true, realMetrics: true, source: true,
        page: { select: { name: true } },
        concept: { select: { launches: true } },
      },
    }),
    prisma.competitorAd.findMany({ where: { ...where, thumb: { not: null } }, select: { id: true }, take: 1000 }),
  ]);
  const thumbs = new Set(withThumb.map((t) => t.id));
  const now = new Date();
  const cards = ads.map((a) => {
    const parsed = a.analysisError ? null : parseStoredAnalysis(a.analysis, a.analysisVersion);
    const jev = parsed?.version === 2 ? parsed.v2.decisions : null;
    return {
      id: a.id,
      adArchiveId: a.adArchiveId,
      pageId: a.pageId,
      pageName: a.page.name,
      tier: (a.tier as Tier | null) ?? null,
      score: a.score,
      lifetimeDays: lifetimeDays({ ...a, platformCount: a.platforms.length }, now),
      isActive: a.isActive,
      collationCount: a.collationCount,
      platforms: a.platforms,
      displayFormat: a.displayFormat,
      productType: jev?.offer.productType.choice ?? a.productType,
      hasThumb: thumbs.has(a.id),
      hook: analysisHookLine(parsed),
      body: a.body,
      analysed: Boolean(parsed),
      realMetrics: (a.realMetrics as RealMetrics | null) ?? null,
      source: a.source,
      startDate: a.startDate,
      analysisVersion: parsed?.version ?? null,
      hookDevice: jev?.creative.hookDevice.choice ?? null,
      archetype: jev?.creative.creativeArchetype.choice ?? null,
      angle: jev?.message.primaryAngle.choice ?? null,
      channel: jev?.offer.conversionChannel.choice ?? null,
      conceptLaunches: a.concept?.launches ?? null,
    };
  });
  return sort === "longest" ? cards.sort((a, b) => b.lifetimeDays - a.lifetimeDays).slice(0, take) : cards;
}

export type AdDetail = Awaited<ReturnType<typeof getAdDetail>>;

export async function getAdDetail(id: string) {
  const ad = await prisma.competitorAd.findUnique({
    where: { id },
    include: { page: { select: { name: true, pageId: true, profileUrl: true, likeCount: true, relevanceReason: true, status: true } } },
  });
  if (!ad) return null;
  const hasThumb = (await prisma.competitorAd.count({ where: { id, thumb: { not: null } } })) > 0;
  return {
    ...ad,
    hasThumb,
    media: (ad.media as AdMedia[] | null) ?? [],
    /** Raw stored JSON — v1 OR v2 at runtime; read it through `parsed` (version-aware). */
    analysis: (ad.analysis as StoredAdAnalysis | null) ?? null,
    parsed: ad.analysisError ? null : parseStoredAnalysis(ad.analysis, ad.analysisVersion),
    scoreDetail: (ad.scoreDetail as ScoreDetail | null) ?? null,
    measurements: (ad.measurements as VideoMeasurements | null) ?? null,
    frames: (ad.frames as KeyFrame[] | null) ?? [],
    realMetrics: (ad.realMetrics as RealMetrics | null) ?? null,
    lifetime: lifetimeDays({ ...ad, platformCount: ad.platforms.length }, new Date()),
  };
}

export async function listKeywords() {
  return prisma.competitorKeyword.findMany({ orderBy: [{ competitorHits: "desc" }, { lastResultCount: { sort: "desc", nulls: "last" } }, { term: "asc" }] });
}

export async function adFilterOptions() {
  const [pages, types, formats, v2types] = await Promise.all([
    prisma.competitorPage.findMany({ where: { status: "competitor" }, select: { pageId: true, name: true }, orderBy: { name: "asc" } }),
    prisma.competitorAd.findMany({ where: { ...cameraAd, productType: { not: null } }, distinct: ["productType"], select: { productType: true } }),
    prisma.competitorAd.findMany({ where: { ...cameraAd, displayFormat: { not: null } }, distinct: ["displayFormat"], select: { displayFormat: true } }),
    prisma.$queryRaw<{ t: string }[]>`SELECT DISTINCT analysis #>> '{decisions,offer,productType,choice}' AS t FROM competitor_ad WHERE "analysisVersion" = 2 AND analysis #>> '{decisions,offer,productType,choice}' IS NOT NULL`,
  ]);
  return {
    pages,
    productTypes: [...new Set([...types.map((t) => t.productType!), ...v2types.map((t) => t.t)])].filter((t) => t !== "not_camera").sort(),
    formats: formats.map((f) => f.displayFormat!).sort(),
  };
}
