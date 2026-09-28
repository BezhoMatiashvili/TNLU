import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { libraryAdFromRaw, ptDay, type LibraryAd } from "@/lib/competitors/adLibrary";
import { RELEVANT_AT } from "@/lib/competitors/analyze";
import type { WalkResult } from "@/lib/competitors/collect";

/**
 * Writes Ad Library results into competitor_page / competitor_ad / competitor_page_day.
 *
 * Every sighting refreshes an ad's media URLs (Meta's CDN links expire), its last-delivery date and
 * duplicate count, and marks it active again — an ad we had wrongly presumed stopped comes back
 * cleanly. Stops are the opposite and much more dangerous: a fake stop is a fake "loser" that
 * poisons every winner-vs-loser statistic. So an ad is only marked switched off when an EXACT walk
 * (complete, every counted ad read) no longer lists it AND no other search of the same scan saw it —
 * candidates are collected during the scan and applied once at its end (applyStops).
 */

/** Our own Facebook page: its ads are stored (for comparison) but it is never a "competitor". */
export function ownPageId(): string | null {
  return process.env.META_PAGE_ID || null;
}

const jsonOrNull = (value: unknown[]): Prisma.InputJsonValue | typeof Prisma.DbNull =>
  value.length ? (value as Prisma.InputJsonValue) : Prisma.DbNull;

/** The v2 columns derived from a library ad (also used to backfill older rows from their raw snapshot). */
function derivedFields(ad: LibraryAd) {
  return {
    landingDomain: ad.landingDomain,
    cards: jsonOrNull(ad.cards),
    flags: ad.flags as Prisma.InputJsonValue,
  };
}

export async function upsertLibraryAds(
  ads: LibraryAd[],
  opts: { keyword?: string; seenAt: Date; discoveredVia?: string },
): Promise<{ newAds: number; newPageIds: string[] }> {
  if (ads.length === 0) return { newAds: 0, newPageIds: [] };
  const own = ownPageId();

  const pages = new Map<string, LibraryAd>();
  for (const ad of ads) if (!pages.has(ad.pageId)) pages.set(ad.pageId, ad);
  const existingPages = new Set(
    (await prisma.competitorPage.findMany({ where: { pageId: { in: [...pages.keys()] } }, select: { pageId: true } })).map(
      (p) => p.pageId,
    ),
  );
  const newPageIds: string[] = [];
  for (const [pageId, ad] of pages) {
    const data = {
      name: ad.pageName,
      profileUrl: ad.profileUrl,
      pictureUrl: ad.pictureUrl,
      likeCount: ad.likeCount,
      categories: ad.pageCategories,
      lastSeenAt: opts.seenAt,
    };
    if (existingPages.has(pageId)) {
      await prisma.competitorPage.update({ where: { pageId }, data });
    } else {
      await prisma.competitorPage.create({
        data: {
          pageId,
          ...data,
          discoveredVia: opts.discoveredVia ?? (opts.keyword ? `keyword:${opts.keyword}` : null),
          ...(pageId === own ? { status: "self", statusSource: "manual" } : {}),
        },
      });
      newPageIds.push(pageId);
    }
  }

  const existingAds = new Map(
    (
      await prisma.competitorAd.findMany({
        where: { adArchiveId: { in: ads.map((a) => a.adArchiveId) } },
        select: { adArchiveId: true, matchedKeywords: true },
      })
    ).map((a) => [a.adArchiveId, a.matchedKeywords]),
  );
  let newAds = 0;
  for (const ad of ads) {
    const fresh = {
      collationId: ad.collationId,
      collationCount: ad.collationCount,
      startDate: ad.startDate,
      lastDeliveryDate: ad.lastDeliveryDate,
      lastSeenAt: opts.seenAt,
      isActive: true,
      stoppedAt: null,
      platforms: ad.platforms,
      displayFormat: ad.displayFormat,
      ctaType: ad.ctaType,
      ctaText: ad.ctaText,
      title: ad.title,
      body: ad.body,
      linkUrl: ad.linkUrl,
      linkDescription: ad.linkDescription,
      ...derivedFields(ad),
      media: ad.media as Prisma.InputJsonValue,
      rawSnapshot: ad.raw as Prisma.InputJsonValue,
    };
    const keywords = existingAds.get(ad.adArchiveId);
    if (keywords) {
      await prisma.competitorAd.update({
        where: { adArchiveId: ad.adArchiveId },
        data: {
          ...fresh,
          ...(opts.keyword && !keywords.includes(opts.keyword) ? { matchedKeywords: { push: opts.keyword } } : {}),
        },
      });
    } else {
      await prisma.competitorAd.create({
        data: {
          adArchiveId: ad.adArchiveId,
          pageId: ad.pageId,
          firstSeenAt: opts.seenAt,
          matchedKeywords: opts.keyword ? [opts.keyword] : [],
          ...fresh,
        },
      });
      newAds++;
    }
  }
  return { newAds, newPageIds };
}

/**
 * Ads we hold as live for this page (or keyword) that an exact walk of it did not list: stop
 * candidates, applied at the end of the scan by applyStops.
 */
export async function unseenLiveAds(scope: { pageId: string } | { keyword: string }, seenArchiveIds: string[]): Promise<string[]> {
  const rows = await prisma.competitorAd.findMany({
    where: {
      source: "ad_library",
      isActive: true,
      adArchiveId: { notIn: seenArchiveIds },
      ...("pageId" in scope ? { pageId: scope.pageId } : { matchedKeywords: { has: scope.keyword } }),
    },
    select: { adArchiveId: true },
  });
  return rows.map((r) => r.adArchiveId);
}

/**
 * Marks stop candidates switched off — only those no search of this scan saw (every sighting stamps
 * lastSeenAt = scanStart). `lastSeenAt` stays the last day we saw the ad, so its lifetime is measured
 * to then. Returns the stops per page.
 */
export async function applyStops(candidateIds: string[], scanStart: Date): Promise<Map<string, number>> {
  const byPage = new Map<string, number>();
  if (candidateIds.length === 0) return byPage;
  const due = await prisma.competitorAd.findMany({
    where: { adArchiveId: { in: candidateIds }, source: "ad_library", isActive: true, lastSeenAt: { lt: scanStart } },
    select: { adArchiveId: true, pageId: true },
  });
  if (due.length === 0) return byPage;
  await prisma.competitorAd.updateMany({
    where: { adArchiveId: { in: due.map((d) => d.adArchiveId) } },
    data: { isActive: false, stoppedAt: scanStart },
  });
  for (const d of due) byPage.set(d.pageId, (byPage.get(d.pageId) ?? 0) + 1);
  return byPage;
}

/** competitor_page.coverage — the last page walk. */
export type PageCoverage = { total: number | null; read: number; complete: boolean; loads: number; shortfall: number; at: string };

export async function recordPageCoverage(pageId: string, walk: WalkResult, at: Date, loads: number): Promise<void> {
  const coverage: PageCoverage = {
    total: walk.total,
    read: walk.ads.length,
    complete: walk.complete,
    loads,
    shortfall: walk.shortfall,
    at: at.toISOString(),
  };
  await prisma.competitorPage.update({
    where: { pageId },
    data: {
      coverage,
      lastPageScanAt: at,
      activeAdCount: walk.total ?? walk.ads.length,
      ...(walk.complete ? { lastCompleteAt: at } : {}),
    },
  });
}

/**
 * One competitor_page_day row from an EXACT page walk (so every count is exact), written after the
 * Jev gate (cameraAds) and after stops are applied (stoppedAds). `newAds` counts launches since the
 * page's previous row — not just on the scan's own day, which would miss every ad launched after
 * that day's scan.
 */
export async function recordPageDay(
  pageId: string,
  input: { at: Date; walk: WalkResult; stoppedAds: number; likeCount: number | null },
): Promise<void> {
  const day = ptDay(input.at);
  const dayDate = new Date(`${day}T00:00:00Z`);
  const previous = await prisma.competitorPageDay.findFirst({
    where: { pageId, day: { lt: dayDate } },
    orderBy: { day: "desc" },
    select: { day: true },
  });
  const since = previous ? previous.day.toISOString().slice(0, 10) : null;
  const newAds = input.walk.ads.filter((ad) => {
    const started = ptDay(ad.startDate);
    return started <= day && (since ? started > since : started === day);
  }).length;
  const cameraAds = await prisma.competitorAd.count({
    where: { adArchiveId: { in: input.walk.ads.map((a) => a.adArchiveId) }, relevance: { gte: RELEVANT_AT } },
  });
  const activeAds = input.walk.total ?? input.walk.ads.length;
  await prisma.competitorPageDay.upsert({
    where: { pageId_day: { pageId, day: dayDate } },
    create: { pageId, day: dayDate, activeAds, cameraAds, newAds, stoppedAds: input.stoppedAds, likeCount: input.likeCount },
    // A second scan on the same day adds its own stops to the first one's.
    update: { activeAds, cameraAds, newAds, stoppedAds: { increment: input.stoppedAds }, likeCount: input.likeCount },
  });
}

/**
 * Fills landingDomain / cards / flags for ads stored before those columns existed, from their raw
 * snapshot. Idempotent (only rows without flags) and needs no network.
 */
export async function backfillAdFields(limit = 2_000): Promise<number> {
  const rows = await prisma.competitorAd.findMany({
    where: { source: "ad_library", flags: { equals: Prisma.DbNull } },
    select: { id: true, rawSnapshot: true },
    take: limit,
  });
  let filled = 0;
  for (const row of rows) {
    const ad = libraryAdFromRaw(row.rawSnapshot);
    if (!ad) continue;
    await prisma.competitorAd.update({ where: { id: row.id }, data: derivedFields(ad) });
    filled++;
  }
  return filled;
}
