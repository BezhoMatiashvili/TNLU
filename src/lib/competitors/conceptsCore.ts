import { createHash } from "node:crypto";
import { hamming } from "@/lib/competitors/media";

/**
 * Creative concepts — one creative across many ads (pure logic; concepts.ts does the DB work).
 *
 * Advertisers scale a creative that works by launching it again as new ads: new ad sets, new days,
 * sometimes with new copy. The Ad Library shows each as a separate ad, so on its own every copy
 * looks young. Grouping the copies recovers what the advertiser actually did with the creative:
 * how long it has been alive and how often it was relaunched (taxonomy §5.3.1).
 *
 *   - Competitor ads: same advertiser AND the same picture (perceptual hash within 6 bits of 64);
 *     the Ad Library's own collation groups (identical ads) always stay together.
 *   - Our ads (creative families): the same video; ads without a video fall back to the same opening
 *     copy (first 80 normalised characters), then to the same picture. A video ad never joins
 *     another video by copy alone — "შესაძენად მოგვწერეთ…" (a contact line) opens several different videos.
 */

export const MAX_HASH_DISTANCE = 6;
const DAY_MS = 86_400_000;

export type ConceptAd = {
  id: string;
  pageId: string;
  visualHash: string | null;
  collationId: string | null;
  /** Our ads only: the Marketing API creative's video id. */
  videoId: string | null;
  body: string | null;
  startDate: Date;
  lastDeliveryDate: Date | null;
  lastSeenAt: Date;
  stoppedAt: Date | null;
  isActive: boolean;
  collationCount: number | null;
};

class UnionFind {
  private parent: number[];
  constructor(n: number) {
    this.parent = Array.from({ length: n }, (_, i) => i);
  }
  find(i: number): number {
    while (this.parent[i] !== i) {
      this.parent[i] = this.parent[this.parent[i]!]!;
      i = this.parent[i]!;
    }
    return i;
  }
  union(a: number, b: number) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent[Math.max(ra, rb)] = Math.min(ra, rb);
  }
  groups<T>(items: T[]): T[][] {
    const byRoot = new Map<number, T[]>();
    items.forEach((item, i) => {
      const root = this.find(i);
      byRoot.set(root, [...(byRoot.get(root) ?? []), item]);
    });
    return [...byRoot.values()];
  }
}

function joinByKey<T>(items: T[], uf: UnionFind, key: (item: T) => string | null) {
  const first = new Map<string, number>();
  items.forEach((item, i) => {
    const k = key(item);
    if (!k) return;
    const seen = first.get(k);
    if (seen === undefined) first.set(k, i);
    else uf.union(seen, i);
  });
}

function joinByPicture<T extends { visualHash: string | null }>(items: T[], uf: UnionFind, maxDistance: number, only?: (item: T) => boolean) {
  for (let i = 0; i < items.length; i++) {
    const a = items[i]!;
    if (!a.visualHash || (only && !only(a))) continue;
    for (let j = i + 1; j < items.length; j++) {
      const b = items[j]!;
      if (!b.visualHash || (only && !only(b))) continue;
      if (hamming(a.visualHash, b.visualHash) <= maxDistance) uf.union(i, j);
    }
  }
}

/** Competitor concepts, advertiser by advertiser. Every ad lands in exactly one group (possibly alone). */
export function groupCompetitorConcepts(ads: ConceptAd[], maxDistance = MAX_HASH_DISTANCE): ConceptAd[][] {
  const byPage = new Map<string, ConceptAd[]>();
  for (const ad of ads) byPage.set(ad.pageId, [...(byPage.get(ad.pageId) ?? []), ad]);
  const groups: ConceptAd[][] = [];
  for (const pageAds of byPage.values()) {
    const uf = new UnionFind(pageAds.length);
    joinByPicture(pageAds, uf, maxDistance);
    joinByKey(pageAds, uf, (a) => a.collationId);
    groups.push(...uf.groups(pageAds));
  }
  return groups;
}

/** Opening copy, normalised: lower case, links and punctuation/emoji dropped. Null when too short to identify a creative. */
export function normalizeBody80(body: string | null): string | null {
  if (!body) return null;
  const norm = body
    .normalize("NFC")
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .slice(0, 80)
    .trim();
  return norm.length >= 20 ? norm : null;
}

/** Our creative families (taxonomy §5.3.1): video id, else opening copy, else picture. */
export function groupOwnFamilies(ads: ConceptAd[], maxDistance = MAX_HASH_DISTANCE): ConceptAd[][] {
  const uf = new UnionFind(ads.length);
  joinByKey(ads, uf, (a) => (a.videoId ? `video:${a.videoId}` : null));
  joinByKey(ads, uf, (a) => (a.videoId ? null : normalizeBody80(a.body) ? `body:${normalizeBody80(a.body)}` : null));
  joinByPicture(ads, uf, maxDistance, (a) => !a.videoId && !normalizeBody80(a.body));
  return uf.groups(ads);
}

const sha16 = (text: string) => createHash("sha1").update(text).digest("hex").slice(0, 16);

/**
 * The concept's stable key (stored in competitor_concept.visualHash, unique per advertiser). A
 * competitor concept is keyed by the picture of its earliest ad; our families by their video id or
 * opening copy (hashed to the same 16-hex shape), since their thumbnails can change between syncs.
 * Null for a lone competitor ad that has no picture yet.
 */
export function conceptKey(group: ConceptAd[], source: "ad_library" | "own"): string | null {
  const earliestHashed = [...group]
    .filter((a) => a.visualHash)
    .sort((a, b) => a.startDate.getTime() - b.startDate.getTime() || a.id.localeCompare(b.id))[0];
  if (source === "ad_library") {
    if (earliestHashed) return earliestHashed.visualHash;
    const collation = group.find((a) => a.collationId)?.collationId;
    return group.length > 1 && collation ? sha16(`collation:${collation}`) : null;
  }
  const video = group.map((a) => a.videoId).filter((v): v is string => Boolean(v)).sort()[0];
  if (video) return sha16(`video:${video}`);
  const body = group.map((a) => normalizeBody80(a.body)).filter((b): b is string => Boolean(b)).sort()[0];
  if (body) return sha16(`body:${body}`);
  if (earliestHashed) return earliestHashed.visualHash;
  return sha16(`ad:${[...group].map((a) => a.id).sort()[0]}`);
}

/** Until when an ad delivered — the same rule as scoring.ts lifetimeDays. */
export function activeUntil(ad: Pick<ConceptAd, "stoppedAt" | "lastDeliveryDate" | "lastSeenAt">, now: Date): Date {
  return ad.stoppedAt ? (ad.lastDeliveryDate ?? ad.lastSeenAt) : (ad.lastDeliveryDate ?? now);
}

export type ConceptStats = {
  adCount: number;
  activeAdCount: number;
  /** Distinct days an ad of the concept started: each is a (re)launch. */
  launches: number;
  firstStart: Date;
  lastSeenAt: Date;
  spanDays: number;
  maxCollation: number | null;
};

export function conceptStats(group: ConceptAd[], now: Date): ConceptStats {
  const firstStart = new Date(Math.min(...group.map((a) => a.startDate.getTime())));
  const lastSeenAt = new Date(Math.max(...group.map((a) => activeUntil(a, now).getTime())));
  const collations = group.map((a) => a.collationCount).filter((c): c is number => c !== null);
  return {
    adCount: group.length,
    activeAdCount: group.filter((a) => a.isActive).length,
    launches: new Set(group.map((a) => a.startDate.toISOString().slice(0, 10))).size,
    firstStart,
    lastSeenAt,
    spanDays: Math.max(0, Math.round(((lastSeenAt.getTime() - firstStart.getTime()) / DAY_MS) * 10) / 10),
    maxCollation: collations.length ? Math.max(...collations) : null,
  };
}
