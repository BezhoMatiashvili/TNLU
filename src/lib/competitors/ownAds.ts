import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { getPageAccessToken } from "@/lib/meta/client";
import { graphGetMany, graphPages } from "@/lib/meta/sources";
import {
  CONVERSATION_ACTION,
  creativeMetricsFrom,
  promotedPageId,
  type CreativeMetrics,
  type CreativeStatLike,
} from "@/lib/meta/creativeStats";
import type { AdMedia } from "@/lib/competitors/adLibrary";

/**
 * Our own ads — the one set with REAL performance: spend, impressions, clicks, Messenger
 * conversations and post engagement, from the Marketing API data the app already syncs, plus the
 * creative funnel (hook, hold, completion, retention curve, placements) from lib/meta/creativeStats.ts.
 *
 * They go through the same Gemini + Jev analysis as competitor ads, so the same features can be
 * checked against true cost per result — the ground truth the competitor side can only infer.
 *
 * Pulled from the Marketing API, not the Ad Library: outside the EU the library hides stopped ads,
 * and our stopped ads are exactly the expensive losers worth learning from. Creatives and post
 * engagement need the PAGE token — the system-user token gets no video `source` and no reactions
 * (verified 2026-09-27).
 *
 * Only ads promoting the TNLU page count. The ad account is shared with other businesses, and their
 * ads must not teach the advisor what works for TNLU.
 */

const OWN_PREFIX = "own:";
/** Post engagement only moves while an ad delivers; older posts are re-read only if never read. */
const RECENT_MS = 30 * 86_400_000;

/**
 * Base fields come from ad_insight_daily and the post; the optional ones from ad_creative_stat
 * (see CreativeMetrics for units — rates are percentages like `ctr`). Tiering uses only
 * spend ÷ conversations.
 */
export type RealMetrics = {
  currency: string;
  spend: number;
  impressions: number;
  clicks: number;
  ctr: number | null;
  conversations: number;
  costPerConversation: number | null;
  linkClicks: number;
  /** 3-second video views. */
  videoViews: number;
  reactions: number | null;
  comments: number | null;
  shares: number | null;
  firstDay: string | null;
  lastDay: string | null;
} & Partial<CreativeMetrics>;

const CREATIVE_FIELDS =
  "id,body,title,image_url,thumbnail_url,video_id,call_to_action_type,effective_object_story_id,object_story_id";
const CreativeSchema = z.object({
  id: z.string().optional(),
  body: z.string().optional(),
  title: z.string().optional(),
  image_url: z.string().optional(),
  thumbnail_url: z.string().optional(),
  video_id: z.string().optional(),
  call_to_action_type: z.string().optional(),
  effective_object_story_id: z.string().optional(),
  object_story_id: z.string().optional(),
});
type Creative = z.infer<typeof CreativeSchema>;
const AdRowSchema = z.object({ id: z.string(), creative: CreativeSchema.optional() });
const VideoSchema = z.object({ source: z.string().optional(), picture: z.string().optional() });
const EngagementSchema = z.object({
  reactions: z.object({ summary: z.object({ total_count: z.number().optional() }).optional() }).optional(),
  comments: z.object({ summary: z.object({ total_count: z.number().optional() }).optional() }).optional(),
  shares: z.object({ count: z.number().optional() }).optional(),
});

function actionCount(rows: { actionsJson: unknown }[], type: string): number {
  let total = 0;
  for (const row of rows) {
    for (const action of (row.actionsJson as { action_type?: string; value?: string }[] | null) ?? []) {
      if (action.action_type === type) total += Number(action.value) || 0;
    }
  }
  return total;
}

const adIdOf = (adArchiveId: string) => adArchiveId.slice(OWN_PREFIX.length);

function snapshotStory(rawSnapshot: unknown): string | null {
  const story = (rawSnapshot as { creative?: { effective_object_story_id?: unknown } } | null)?.creative?.effective_object_story_id;
  return typeof story === "string" ? story : null;
}

/**
 * Deletes own-ad rows whose ad promotes another business's page. Only positive evidence counts (a
 * story id or creative-stat page that names another page) — an ad we can't attribute is kept.
 */
async function removeForeignOwnAds(pageId: string): Promise<number> {
  const own = await prisma.competitorAd.findMany({ where: { source: "own" }, select: { id: true, adArchiveId: true, rawSnapshot: true } });
  if (!own.length) return 0;
  const adIds = own.map((a) => adIdOf(a.adArchiveId));
  const [ads, stats] = await Promise.all([
    prisma.ad.findMany({ where: { adId: { in: adIds } }, select: { adId: true, postId: true } }),
    prisma.adCreativeStat.findMany({ where: { adId: { in: adIds } }, select: { adId: true, pageId: true } }),
  ]);
  const postOf = new Map(ads.map((a) => [a.adId, a.postId]));
  const statPageOf = new Map(stats.map((s) => [s.adId, s.pageId]));
  const foreign = own.filter((row) => {
    const adId = adIdOf(row.adArchiveId);
    const page = promotedPageId(postOf.get(adId), snapshotStory(row.rawSnapshot)) ?? statPageOf.get(adId) ?? null;
    return page !== null && page !== pageId;
  });
  if (!foreign.length) return 0;
  await prisma.competitorAd.deleteMany({ where: { id: { in: foreign.map((f) => f.id) } } });
  console.log(`[competitors] removed ${foreign.length} own-ad row(s) promoting other pages: ${foreign.map((f) => f.adArchiveId).join(", ")}`);
  return foreign.length;
}

/**
 * Creatives for our ads in one call per ad account (the /ads edge with `creative{…}` expanded) instead
 * of one creative read per ad; ads the edge no longer lists are read by creative id, 50 per call.
 */
async function fetchCreatives(ads: { adId: string; creativeId: string | null }[]): Promise<Map<string, Creative>> {
  const byAd = new Map<string, Creative>();
  const accountIds = (process.env.META_AD_ACCOUNT_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  for (const accountId of accountIds) {
    try {
      for await (const page of graphPages<unknown>(`${accountId}/ads`, {
        params: { fields: `id,creative{${CREATIVE_FIELDS}}`, limit: "100" },
        retries: 1,
      })) {
        for (const item of page.rows) {
          const parsed = AdRowSchema.safeParse(item);
          if (parsed.success && parsed.data.creative) byAd.set(parsed.data.id, parsed.data.creative);
        }
      }
    } catch (err) {
      console.error(`[competitors] creatives of ${accountId} failed:`, err instanceof Error ? err.message : err);
    }
  }
  const missing = ads.filter((a) => !byAd.has(a.adId) && a.creativeId);
  if (missing.length) {
    const { found } = await graphGetMany<unknown>(missing.map((a) => a.creativeId), { fields: CREATIVE_FIELDS, maxCalls: 6 });
    for (const ad of missing) {
      const parsed = CreativeSchema.safeParse(found.get(ad.creativeId!));
      if (parsed.success) byAd.set(ad.adId, parsed.data);
    }
  }
  return byAd;
}

async function creativeStatsByAd(adIds: string[]): Promise<Map<string, CreativeStatLike>> {
  const rows = await prisma.adCreativeStat.findMany({ where: { adId: { in: adIds } } });
  return new Map(rows.map((r) => [r.adId, r]));
}

export async function syncOwnAds(): Promise<{ synced: number; failed: number; removed: number }> {
  const pageId = process.env.META_PAGE_ID;
  if (!pageId) return { synced: 0, failed: 0, removed: 0 };
  const fbPage = await prisma.fbPage.findUnique({ where: { pageId }, select: { name: true, fanCount: true } });
  await prisma.competitorPage.upsert({
    where: { pageId },
    create: { pageId, name: fbPage?.name ?? "TNLU Security", likeCount: fbPage?.fanCount ?? null, status: "self", statusSource: "manual" },
    update: { status: "self", statusSource: "manual", likeCount: fbPage?.fanCount ?? undefined },
  });
  const removed = await removeForeignOwnAds(pageId);
  const pageToken = await getPageAccessToken(pageId);
  const account = await prisma.adAccount.findFirst({ select: { currency: true } });

  // The story id's prefix is the promoted page: an ad without one can't be attributed and is left out.
  const ads = await prisma.ad.findMany({
    where: { postId: { startsWith: `${pageId}_` } },
    select: { adId: true, name: true, status: true, creativeId: true, postId: true, insights: { select: { date: true, spend: true, impressions: true, clicks: true, actionsJson: true } } },
  });
  const spentAds = ads.filter((ad) => ad.creativeId && ad.insights.some((i) => Number(i.spend) > 0));

  // Creatives come from one /ads-edge call. Video files and post engagement are one GET each (Meta
  // retired multi-id reads in v26), so only what can have changed is read: a video file when the
  // creative isn't archived on disk yet (analysis reads the archive, lib/competitors/archive.ts), and
  // engagement for ads that delivered in the last 30 days or were never read. The rest carries over.
  const creatives = spentAds.length ? await fetchCreatives(spentAds) : new Map<string, Creative>();
  const previous = new Map(
    (
      await prisma.competitorAd.findMany({
        where: { adArchiveId: { in: spentAds.map((a) => `${OWN_PREFIX}${a.adId}`) } },
        select: { adArchiveId: true, media: true, archive: true, realMetrics: true },
      })
    ).map((row) => [adIdOf(row.adArchiveId), row]),
  );
  const hasArchivedVideo = (adId: string) => {
    const archive = previous.get(adId)?.archive;
    return Array.isArray(archive) && archive.some((entry) => (entry as { kind?: unknown } | null)?.kind === "video");
  };
  const lastSpend = (ad: (typeof spentAds)[number]) => Math.max(...ad.insights.filter((i) => Number(i.spend) > 0).map((i) => i.date.getTime()));
  const engagementDue = (ad: (typeof spentAds)[number]) =>
    lastSpend(ad) > Date.now() - RECENT_MS || (previous.get(ad.adId)?.realMetrics as RealMetrics | null)?.reactions == null;
  const [videos, posts, stats] = await Promise.all([
    graphGetMany<unknown>(
      spentAds.filter((a) => !hasArchivedVideo(a.adId)).map((a) => creatives.get(a.adId)?.video_id),
      { fields: "source,picture", accessToken: pageToken, maxCalls: 10 },
    ),
    graphGetMany<unknown>(
      spentAds.filter(engagementDue).map((a) => creatives.get(a.adId)?.effective_object_story_id ?? a.postId),
      { fields: "reactions.summary(true).limit(0),comments.summary(true).limit(0),shares", accessToken: pageToken, maxCalls: 15 },
    ),
    creativeStatsByAd(spentAds.map((a) => a.adId)),
  ]);
  for (const [what, res] of [["video files", videos], ["post engagement", posts]] as const) {
    if (res.failed.size) console.warn(`[competitors] ${res.failed.size} own-ad ${what} unreadable: ${[...res.failed.values()][0]}`);
  }

  let synced = 0;
  let failed = 0;
  for (const ad of spentAds) {
    const spent = ad.insights.filter((i) => Number(i.spend) > 0);
    try {
      const creative = creatives.get(ad.adId);
      if (!creative) throw new Error("creative not readable");
      // The creative is fresher than the ads sync: if it now points at another page, it isn't ours.
      if (promotedPageId(creative.effective_object_story_id, creative.object_story_id, ad.postId) !== pageId) continue;

      const before = previous.get(ad.adId);
      const beforeMetrics = (before?.realMetrics as RealMetrics | null) ?? null;
      let media: AdMedia[] = [];
      if (creative.video_id) {
        const video = VideoSchema.safeParse(videos.found.get(creative.video_id));
        if (video.success && video.data.source) {
          media.push({ kind: "video", url: video.data.source, posterUrl: creative.thumbnail_url ?? video.data.picture });
        } else if (hasArchivedVideo(ad.adId) && Array.isArray(before?.media)) {
          media = before.media as AdMedia[]; // archived on disk: the stored links are only a fallback
        }
      }
      if (!media.length && (creative.image_url || creative.thumbnail_url)) media.push({ kind: "image", url: (creative.image_url ?? creative.thumbnail_url)! });

      const postId = creative.effective_object_story_id ?? ad.postId;
      const read = postId && posts.found.has(postId) ? EngagementSchema.safeParse(posts.found.get(postId)) : null;
      const engagement = read?.success ? read.data : null;
      // Not re-read this run (stopped long ago): keep what the last read found.
      const carried = !read && !engagementDue(ad) ? beforeMetrics : null;

      const spend = spent.reduce((s, i) => s + Number(i.spend), 0);
      const impressions = spent.reduce((s, i) => s + i.impressions, 0);
      const clicks = spent.reduce((s, i) => s + i.clicks, 0);
      const conversations = actionCount(spent, CONVERSATION_ACTION);
      const days = spent.map((i) => i.date.getTime()).sort((a, b) => a - b);
      const stat = stats.get(ad.adId);
      const metrics: RealMetrics = {
        currency: account?.currency ?? "USD",
        spend: Math.round(spend * 100) / 100,
        impressions,
        clicks,
        ctr: impressions ? Math.round((clicks / impressions) * 10_000) / 100 : null,
        conversations,
        costPerConversation: conversations ? Math.round((spend / conversations) * 100) / 100 : null,
        linkClicks: actionCount(spent, "link_click"),
        videoViews: actionCount(spent, "video_view"),
        reactions: engagement?.reactions?.summary?.total_count ?? carried?.reactions ?? null,
        comments: engagement?.comments?.summary?.total_count ?? carried?.comments ?? null,
        // Meta omits `shares` on a post nobody shared (a real 0); a failed read stays unknown.
        shares: engagement ? (engagement.shares?.count ?? 0) : (carried?.shares ?? null),
        firstDay: new Date(days[0]!).toISOString().slice(0, 10),
        lastDay: new Date(days[days.length - 1]!).toISOString().slice(0, 10),
        ...(stat ? creativeMetricsFrom(stat) : {}),
      };

      const data = {
        pageId,
        source: "own",
        startDate: new Date(days[0]!),
        lastDeliveryDate: new Date(days[days.length - 1]!),
        lastSeenAt: new Date(),
        isActive: ad.status === "ACTIVE",
        stoppedAt: ad.status === "ACTIVE" ? null : new Date(days[days.length - 1]!),
        displayFormat: creative.video_id ? "VIDEO" : "IMAGE",
        ctaType: creative.call_to_action_type ?? null,
        title: creative.title ?? null,
        body: creative.body ?? null,
        media: media as unknown as Prisma.InputJsonValue,
        rawSnapshot: { adId: ad.adId, name: ad.name, creative } as unknown as Prisma.InputJsonValue,
        realMetrics: metrics as unknown as Prisma.InputJsonValue,
      };
      await prisma.competitorAd.upsert({
        where: { adArchiveId: `${OWN_PREFIX}${ad.adId}` },
        // Relevance is set once: if analysis later finds an ad of ours is not a camera ad, a resync
        // must not bring it back into the camera statistics.
        create: { adArchiveId: `${OWN_PREFIX}${ad.adId}`, relevance: 1, ...data },
        update: data,
      });
      synced++;
    } catch (err) {
      failed++;
      console.error(`[competitors] own ad ${ad.adId} failed:`, err instanceof Error ? err.message : err);
    }
  }
  return { synced, failed, removed };
}

/**
 * Refreshes the creative funnel in realMetrics (hook, hold, retention…) from ad_creative_stat. The
 * scan pipeline syncs creative stats after syncOwnAds, so this is where the fresh ones land. Tiers
 * are NOT set here: our ads are tiered on the period-relative cost index (ownScoring.ts).
 */
export async function refreshOwnAdMetrics(): Promise<{ refreshed: number }> {
  const own = await prisma.competitorAd.findMany({ where: { source: "own" }, select: { id: true, adArchiveId: true, realMetrics: true } });
  const stats = await creativeStatsByAd(own.map((a) => adIdOf(a.adArchiveId)));
  let refreshed = 0;
  for (const ad of own) {
    const base = ad.realMetrics as RealMetrics | null;
    const stat = stats.get(adIdOf(ad.adArchiveId));
    if (!base || !stat) continue;
    await prisma.competitorAd.update({
      where: { id: ad.id },
      data: { realMetrics: { ...base, ...creativeMetricsFrom(stat) } as unknown as Prisma.InputJsonValue },
    });
    refreshed++;
  }
  return { refreshed };
}
