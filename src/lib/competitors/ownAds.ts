import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { getPageAccessToken, graphRequest } from "@/lib/meta/client";
import type { AdMedia } from "@/lib/competitors/adLibrary";
import { scoreOwnAds } from "@/lib/competitors/scoring";

/**
 * Our own ads — the one set with REAL performance: spend, impressions, clicks, Messenger
 * conversations and post engagement, from the Marketing API data the app already syncs.
 *
 * They go through the same Gemini + Jev analysis as competitor ads, so the same features can be
 * checked against true cost per result — the ground truth the competitor side can only infer.
 *
 * Pulled from the Marketing API, not the Ad Library: outside the EU the library hides stopped ads,
 * and our stopped ads are exactly the expensive losers worth learning from. Creatives and post
 * engagement need the PAGE token — the system-user token gets no video `source` and no reactions
 * (verified 2026-09-27).
 */

const OWN_PREFIX = "own:";
const CONVERSATION = "onsite_conversion.messaging_conversation_started_7d";

export type RealMetrics = {
  currency: string;
  spend: number;
  impressions: number;
  clicks: number;
  ctr: number | null;
  conversations: number;
  costPerConversation: number | null;
  linkClicks: number;
  videoViews: number;
  reactions: number | null;
  comments: number | null;
  shares: number | null;
  firstDay: string | null;
  lastDay: string | null;
};

type Creative = {
  body?: string;
  title?: string;
  image_url?: string;
  thumbnail_url?: string;
  video_id?: string;
  call_to_action_type?: string;
  effective_object_story_id?: string;
};

function actionCount(rows: { actionsJson: unknown }[], type: string): number {
  let total = 0;
  for (const row of rows) {
    for (const action of (row.actionsJson as { action_type?: string; value?: string }[] | null) ?? []) {
      if (action.action_type === type) total += Number(action.value) || 0;
    }
  }
  return total;
}

export async function syncOwnAds(): Promise<{ synced: number; failed: number }> {
  const pageId = process.env.META_PAGE_ID;
  if (!pageId) return { synced: 0, failed: 0 };
  const fbPage = await prisma.fbPage.findUnique({ where: { pageId }, select: { name: true, fanCount: true } });
  await prisma.competitorPage.upsert({
    where: { pageId },
    create: { pageId, name: fbPage?.name ?? "TNLU Security", likeCount: fbPage?.fanCount ?? null, status: "self", statusSource: "manual" },
    update: { status: "self", statusSource: "manual", likeCount: fbPage?.fanCount ?? undefined },
  });
  const pageToken = await getPageAccessToken(pageId);
  const account = await prisma.adAccount.findFirst({ select: { currency: true } });

  const ads = await prisma.ad.findMany({
    select: { adId: true, name: true, status: true, creativeId: true, postId: true, insights: { select: { date: true, spend: true, impressions: true, clicks: true, actionsJson: true } } },
  });
  let synced = 0;
  let failed = 0;
  for (const ad of ads) {
    const spent = ad.insights.filter((i) => Number(i.spend) > 0);
    if (spent.length === 0 || !ad.creativeId) continue;
    try {
      const creative = await graphRequest<Creative>(ad.creativeId, {
        params: { fields: "body,title,image_url,thumbnail_url,video_id,call_to_action_type,effective_object_story_id" },
      });
      const media: AdMedia[] = [];
      if (creative.video_id) {
        const video = await graphRequest<{ source?: string; picture?: string }>(creative.video_id, {
          params: { fields: "source,picture" },
          accessToken: pageToken,
        }).catch(() => null);
        if (video?.source) media.push({ kind: "video", url: video.source, posterUrl: creative.thumbnail_url ?? video.picture });
      }
      if (!media.length && (creative.image_url || creative.thumbnail_url)) media.push({ kind: "image", url: (creative.image_url ?? creative.thumbnail_url)! });

      const postId = creative.effective_object_story_id ?? ad.postId;
      const engagement = postId
        ? await graphRequest<{ reactions?: { summary?: { total_count?: number } }; comments?: { summary?: { total_count?: number } }; shares?: { count?: number } }>(postId, {
            params: { fields: "reactions.summary(true).limit(0),comments.summary(true).limit(0),shares" },
            accessToken: pageToken,
          }).catch(() => null)
        : null;

      const spend = spent.reduce((s, i) => s + Number(i.spend), 0);
      const impressions = spent.reduce((s, i) => s + i.impressions, 0);
      const clicks = spent.reduce((s, i) => s + i.clicks, 0);
      const conversations = actionCount(spent, CONVERSATION);
      const days = spent.map((i) => i.date.getTime()).sort((a, b) => a - b);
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
        reactions: engagement?.reactions?.summary?.total_count ?? null,
        comments: engagement?.comments?.summary?.total_count ?? null,
        shares: engagement?.shares?.count ?? 0,
        firstDay: days.length ? new Date(days[0]!).toISOString().slice(0, 10) : null,
        lastDay: days.length ? new Date(days[days.length - 1]!).toISOString().slice(0, 10) : null,
      };

      const data = {
        pageId,
        source: "own",
        relevance: 1,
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
        create: { adArchiveId: `${OWN_PREFIX}${ad.adId}`, ...data },
        update: data,
      });
      synced++;
    } catch (err) {
      failed++;
      console.error(`[competitors] own ad ${ad.adId} failed:`, err instanceof Error ? err.message : err);
    }
  }
  await rescoreOwnAds();
  return { synced, failed };
}

export async function rescoreOwnAds() {
  const own = await prisma.competitorAd.findMany({ where: { source: "own" }, select: { id: true, realMetrics: true } });
  const { results, minSpend } = scoreOwnAds(
    own.map((a) => {
      const m = a.realMetrics as RealMetrics | null;
      return { id: a.id, spend: m?.spend ?? 0, conversations: m?.conversations ?? 0 };
    }),
  );
  for (const r of results) {
    await prisma.competitorAd.update({
      where: { id: r.id },
      data: {
        tier: r.tier,
        score: r.score,
        scoreDetail: { reason: r.reason, costPerResult: r.costPerResult, minSpend } as Prisma.InputJsonValue,
      },
    });
  }
}
