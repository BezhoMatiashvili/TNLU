import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import type { LibrarySession } from "@/lib/competitors/adLibrary";
import { listAdvertisers, typeahead, type GraphqlGate, type GraphqlResult, type TypeaheadPage } from "@/lib/competitors/adLibraryGraphql";
import { ownPageId } from "@/lib/competitors/store";

/**
 * Advertiser-level collection that page loads cannot do:
 *
 * (a) Discovery — the Ad Library's advertiser filter for a keyword lists every page with a matching
 *     live ad, including the many a 30-ad results page never shows. Unknown pages become
 *     competitor_page candidates (discoveredVia `advertiser_list:<term>`); scan.ts then gives each
 *     one page load (firstWalkQueue) so Jev has ads to gate and classify it from.
 * (b) Details — the search box's typeahead knows a page's Instagram handle and followers, likes,
 *     verification, alias and category; refreshed weekly for competitors. Landing domains come from
 *     the competitor's own ads.
 */

/** competitor_page.details (contract shared with the intelligence pages). */
export type AdvertiserDetails = {
  igUsername?: string | null;
  igFollowers?: number | null;
  igVerified?: boolean | null;
  likes?: number | null;
  verification?: string | null;
  pageAlias?: string | null;
  category?: string | null;
  landingDomains?: string[];
};

export const DETAILS_EVERY_MS = 7 * 86_400_000;
export const DISCOVERED_VIA_LIST = "advertiser_list:";
const MAX_LANDING_DOMAINS = 10;

export type Discovery = {
  term: string;
  listed: number;
  truncated: boolean;
  /** Pages that were unknown until this list, biggest advertisers first. */
  newPages: { pageId: string; name: string; count: number | null }[];
};

/** Lists `keyword`'s advertisers and stores the unknown ones as candidates. */
export async function discoverFromAdvertiserList(
  session: LibrarySession,
  gate: GraphqlGate,
  keyword: { id: string; term: string },
  seenAt: Date,
): Promise<GraphqlResult<Discovery>> {
  const res = await listAdvertisers(session, keyword.term, gate);
  if (!res.ok) return res;
  const { advertisers, truncated } = res.value;
  await prisma.competitorKeyword.update({ where: { id: keyword.id }, data: { lastAdvertiserCount: advertisers.length } });
  const known = new Set(
    (await prisma.competitorPage.findMany({ where: { pageId: { in: advertisers.map((a) => a.pageId) } }, select: { pageId: true } })).map(
      (p) => p.pageId,
    ),
  );
  const own = ownPageId();
  const fresh = advertisers.filter((a) => !known.has(a.pageId)).sort((a, b) => (b.count ?? 0) - (a.count ?? 0));
  if (fresh.length) {
    await prisma.competitorPage.createMany({
      // firstSeenAt is staggered by a millisecond per rank so the first-walk queue (oldest first)
      // reaches the biggest advertisers of a list before its one-ad pages.
      data: fresh.map((a, rank) => ({
        pageId: a.pageId,
        name: a.name,
        discoveredVia: `${DISCOVERED_VIA_LIST}${keyword.term}`,
        firstSeenAt: new Date(seenAt.getTime() + rank),
        lastSeenAt: seenAt,
        ...(a.pageId === own ? { status: "self", statusSource: "manual" } : {}),
      })),
      skipDuplicates: true,
    });
  }
  return { ok: true, value: { term: keyword.term, listed: advertisers.length, truncated, newPages: fresh } };
}

/**
 * Advertisers found by an advertiser list that still have no ads at all: each needs one page load
 * before Jev can judge it. Pages whose ads arrived through keyword searches are already judgeable.
 * `discoveredBefore` leaves out today's finds: the same scan's keyword walks store most of their ads.
 */
const GEORGIAN = /[Ⴀ-ჿ]/;

/**
 * Likelihood that a listed advertiser is a Georgian seller, from what the list gives us: a Georgian
 * page name, or being found by a Georgian search term. A broad English term ("security camera")
 * lists dozens of foreign pages (drama apps, Chinese factories) that would otherwise take the first
 * reads away from local sellers for days. Exported for tests.
 */
export function firstWalkPriority(page: { name: string; discoveredVia: string | null }): number {
  const term = page.discoveredVia?.slice(DISCOVERED_VIA_LIST.length) ?? "";
  return (GEORGIAN.test(page.name) ? 2 : 0) + (GEORGIAN.test(term) ? 1 : 0);
}

export async function firstWalkQueue(limit: number, discoveredBefore?: Date): Promise<{ pageId: string; name: string }[]> {
  if (limit <= 0) return [];
  const waiting = await prisma.competitorPage.findMany({
    where: {
      lastPageScanAt: null,
      status: "candidate",
      discoveredVia: { startsWith: DISCOVERED_VIA_LIST },
      ads: { none: {} },
      ...(discoveredBefore ? { firstSeenAt: { lt: discoveredBefore } } : {}),
    },
    orderBy: { firstSeenAt: "asc" },
    select: { pageId: true, name: true, discoveredVia: true, firstSeenAt: true },
  });
  // Stable sort: most likely local sellers first, oldest discovery first within a priority.
  return waiting
    .map((page, i) => ({ page, i, p: firstWalkPriority(page) }))
    .sort((a, b) => b.p - a.p || a.i - b.i)
    .slice(0, limit)
    .map(({ page }) => ({ pageId: page.pageId, name: page.name }));
}

export async function firstWalkBacklog(): Promise<number> {
  return prisma.competitorPage.count({
    where: { lastPageScanAt: null, status: "candidate", discoveredVia: { startsWith: DISCOVERED_VIA_LIST }, ads: { none: {} } },
  });
}

const detailsOf = (value: Prisma.JsonValue | null): AdvertiserDetails =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as AdvertiserDetails) : {};

function fromTypeahead(p: TypeaheadPage): AdvertiserDetails {
  return {
    igUsername: p.igUsername,
    igFollowers: p.igFollowers,
    igVerified: p.igVerified,
    likes: p.likes,
    verification: p.verification,
    pageAlias: p.pageAlias,
    category: p.category,
  };
}

/** Search texts for a page name: as written, then the parts of a "Latin • ქართული" name. */
function lookupTexts(name: string): string[] {
  const parts = name.split("•").map((p) => p.trim()).filter((p) => p.length >= 2);
  return [...new Set([name.trim(), ...parts])];
}

/**
 * Typeahead details for competitors, stalest first (weekly), within `maxPosts` GraphQL requests.
 * `pageIds` restricts it to those pages (verification runs). A page the typeahead does not suggest
 * still gets detailsAt, so it is retried next week, not every scan; a failed request does not.
 */
export async function refreshAdvertiserDetails(args: {
  session: LibrarySession;
  gate: GraphqlGate;
  maxPosts: number;
  now: Date;
  pageIds?: string[];
}): Promise<{ looked: number; found: number; missing: string[]; posts: number; lines: string[] }> {
  const { session, gate, now } = args;
  const pages = await prisma.competitorPage.findMany({
    where: args.pageIds
      ? { pageId: { in: args.pageIds } }
      : { status: "competitor", OR: [{ detailsAt: null }, { detailsAt: { lt: new Date(now.getTime() - DETAILS_EVERY_MS) } }] },
    orderBy: [{ detailsAt: { sort: "asc", nulls: "first" } }],
    select: { pageId: true, name: true, details: true },
  });
  const startPosts = session.posts;
  const spent = () => session.posts - startPosts;
  let looked = 0;
  let found = 0;
  const missing: string[] = [];
  const lines: string[] = [];
  for (const page of pages) {
    if (gate.disabled || spent() >= args.maxPosts) break;
    looked++;
    let match: TypeaheadPage | null = null;
    let failed = false;
    for (const text of lookupTexts(page.name)) {
      if (spent() >= args.maxPosts) break;
      const res = await typeahead(session, text, gate);
      if (!res.ok) {
        failed = true;
        lines.push(`${page.name}: typeahead failed — ${res.reason}`);
        break;
      }
      match = res.value.find((p) => p.pageId === page.pageId) ?? null;
      if (match) break;
    }
    if (failed) continue;
    const details: AdvertiserDetails = { ...detailsOf(page.details), ...(match ? fromTypeahead(match) : {}) };
    await prisma.competitorPage.update({
      where: { pageId: page.pageId },
      data: { details: details as Prisma.InputJsonValue, detailsAt: now },
    });
    if (match) {
      found++;
      const ig = match.igUsername ? `@${match.igUsername}${match.igFollowers !== null ? ` (${match.igFollowers} followers)` : ""}` : "no Instagram";
      lines.push(`${page.name}: ${ig}, ${match.likes ?? "?"} page likes, ${match.verification ?? "verification unknown"}`);
    } else {
      missing.push(page.name);
    }
  }
  return { looked, found, missing, posts: spent(), lines };
}

/** Landing domains of each competitor's ads, most used first, merged into details. No network. */
export async function refreshLandingDomains(): Promise<number> {
  const rows = await prisma.competitorAd.groupBy({
    by: ["pageId", "landingDomain"],
    where: { source: "ad_library", landingDomain: { not: null }, page: { status: "competitor" } },
    _count: { _all: true },
  });
  const byPage = new Map<string, { domain: string; n: number }[]>();
  for (const row of rows) {
    const list = byPage.get(row.pageId) ?? [];
    list.push({ domain: row.landingDomain!, n: row._count._all });
    byPage.set(row.pageId, list);
  }
  if (byPage.size === 0) return 0;
  const pages = await prisma.competitorPage.findMany({ where: { pageId: { in: [...byPage.keys()] } }, select: { pageId: true, details: true } });
  let updated = 0;
  for (const page of pages) {
    const domains = byPage
      .get(page.pageId)!
      .sort((a, b) => b.n - a.n || a.domain.localeCompare(b.domain))
      .slice(0, MAX_LANDING_DOMAINS)
      .map((d) => d.domain);
    const current = detailsOf(page.details);
    if (JSON.stringify(current.landingDomains ?? []) === JSON.stringify(domains)) continue;
    await prisma.competitorPage.update({
      where: { pageId: page.pageId },
      data: { details: { ...current, landingDomains: domains } as Prisma.InputJsonValue },
    });
    updated++;
  }
  return updated;
}
