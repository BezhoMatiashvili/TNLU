import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import type { LibraryAd } from "@/lib/competitors/adLibrary";

/**
 * Writes Ad Library results into competitor_page / competitor_ad. Every sighting refreshes an ad's
 * media URLs (Meta's CDN links expire), its last-delivery date and duplicate count, and marks it
 * active again — an ad we had wrongly presumed stopped comes back cleanly.
 */

/** Our own Facebook page: its ads are stored (for comparison) but it is never a "competitor". */
export function ownPageId(): string | null {
  return process.env.META_PAGE_ID || null;
}

export async function upsertLibraryAds(
  ads: LibraryAd[],
  opts: { keyword?: string; seenAt: Date },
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
        data: { pageId, ...data, ...(pageId === own ? { status: "self", statusSource: "manual" } : {}) },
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
 * After a COMPLETE page-scoped fetch (the library listed every active ad of the page), any of that
 * page's ads we had as active but did not see this time has been switched off. `lastSeenAt` stays as
 * the last day we saw it, so its lifetime is measured to then.
 */
export async function markUnseenAdsStopped(pageId: string, seenArchiveIds: string[], at: Date): Promise<number> {
  const res = await prisma.competitorAd.updateMany({
    where: { pageId, source: "ad_library", isActive: true, adArchiveId: { notIn: seenArchiveIds } },
    data: { isActive: false, stoppedAt: at },
  });
  return res.count;
}
