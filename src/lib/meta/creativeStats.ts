import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { MetaApiError, getPageAccessToken } from "@/lib/meta/client";
import { MetaThrottled, createUsageGovernor, graphGetMany, graphPages, sourceBlock, type MetaUsage } from "@/lib/meta/sources";

/**
 * Lifetime creative performance of each of our ads: the video funnel Meta reports per ad but the app
 * never stored. That means plays, 3-second views, 25–100 % completion, ThruPlays, average watch time,
 * Meta's retention curve and the split by placement.
 *
 * It is ground truth for "what makes our ads work" before money goes into the next one. On
 * 2026-09-28, strong-hook / weak-hold ads cost 4–5× more per conversation than hook + hold.
 *
 * These are paid-delivery numbers for each ad (Marketing API). Page-level video insights mix organic
 * and paid views and cover every ad that reuses a video, so they are never summed into these rows.
 * A field Meta leaves out is stored as null, never 0: Meta omits a field when it doesn't apply.
 */

export const CONVERSATION_ACTION = "onsite_conversion.messaging_conversation_started_7d";

/** research_meta.md §3a. Each field was verified alone; the combination falls back to two calls if Meta rejects it. */
const DELIVERY_FIELDS = [
  "ad_id",
  "ad_name",
  "impressions",
  "reach",
  "frequency",
  "spend",
  "clicks",
  "inline_link_clicks",
  "unique_inline_link_clicks",
  "cost_per_inline_link_click",
  "ctr",
  "cpm",
  "inline_post_engagement",
  "actions",
  "cost_per_action_type",
  "quality_ranking",
  "engagement_rate_ranking",
  "conversion_rate_ranking",
];
const VIDEO_FIELDS = [
  "ad_id",
  "video_play_actions",
  "video_p25_watched_actions",
  "video_p50_watched_actions",
  "video_p75_watched_actions",
  "video_p95_watched_actions",
  "video_p100_watched_actions",
  "video_15_sec_watched_actions",
  "video_30_sec_watched_actions",
  "video_thruplay_watched_actions",
  "cost_per_thruplay",
  "video_avg_time_watched_actions",
  "video_play_curve_actions",
];
export const LIFETIME_FIELDS = [...DELIVERY_FIELDS, ...VIDEO_FIELDS.slice(1)];

const PLACEMENT_FIELDS = [
  "ad_id",
  "impressions",
  "reach",
  "spend",
  "inline_link_clicks",
  "video_play_actions",
  "video_p25_watched_actions",
  "video_p50_watched_actions",
  "video_p75_watched_actions",
  "video_p95_watched_actions",
  "video_p100_watched_actions",
  "video_thruplay_watched_actions",
  "video_avg_time_watched_actions",
  "actions",
];

const CREATIVE_FIELDS =
  "id,video_id,effective_object_story_id,object_story_id,effective_instagram_media_id,instagram_permalink_url,instagram_user_id";

// ─── Parsing (pure) ──────────────────────────────────────────────────────────────────────

/** Meta sends numbers as strings; absent or blank means "not reported", which is not 0. */
export function num(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

const int = (value: unknown): number | null => {
  const n = num(value);
  return n === null ? null : Math.round(n);
};

const ActionListSchema = z.array(
  z.object({ action_type: z.string(), value: z.union([z.string(), z.number(), z.array(z.number())]) }),
);

/** One action_type's value inside Meta's `[{ action_type, value }]` lists (video fields use "video_view"). */
export function actionValue(list: unknown, type = "video_view"): number | null {
  const parsed = ActionListSchema.safeParse(list);
  if (!parsed.success) return null;
  const hit = parsed.data.find((a) => a.action_type === type);
  return hit && !Array.isArray(hit.value) ? num(hit.value) : null;
}

/** `video_play_curve_actions` → its 22 values (percent of plays still watching; entry 0 is 100). */
export function curveOf(list: unknown): number[] | null {
  const parsed = ActionListSchema.safeParse(list);
  if (!parsed.success) return null;
  const hit = parsed.data.find((a) => Array.isArray(a.value));
  return hit && Array.isArray(hit.value) && hit.value.length ? hit.value : null;
}

export type Rankings = { quality: string | null; engagement: string | null; conversion: string | null };

export type LifetimeStat = {
  adId: string;
  impressions: number;
  spend: number;
  reach: number | null;
  frequency: number | null;
  clicks: number | null;
  inlineLinkClicks: number | null;
  /** Video starts, autoplay included. */
  plays: number | null;
  /** 3-second views (`actions[video_view]`) — what realMetrics.videoViews has always held. */
  views3s: number | null;
  thruplays: number | null;
  p25: number | null;
  p50: number | null;
  p75: number | null;
  p95: number | null;
  p100: number | null;
  views15s: number | null;
  views30s: number | null;
  avgWatchSec: number | null;
  costPerThruplay: number | null;
  curve: number[] | null;
  rankings: Rankings | null;
  conversations: number | null;
};

const str = (value: unknown): string | null => (typeof value === "string" && value ? value : null);

export function parseLifetimeRow(row: Record<string, unknown>): LifetimeStat | null {
  const adId = str(row.ad_id);
  if (!adId) return null;
  const rankings: Rankings = {
    quality: str(row.quality_ranking),
    engagement: str(row.engagement_rate_ranking),
    conversion: str(row.conversion_rate_ranking),
  };
  const count = (field: string) => {
    const v = actionValue(row[field]);
    return v === null ? null : Math.round(v);
  };
  return {
    adId,
    // Every insights row carries these two; 0 only if Meta ever omits them (the columns are required).
    impressions: int(row.impressions) ?? 0,
    spend: num(row.spend) ?? 0,
    reach: int(row.reach),
    frequency: num(row.frequency),
    clicks: int(row.clicks),
    inlineLinkClicks: int(row.inline_link_clicks),
    plays: count("video_play_actions"),
    views3s: (() => {
      const v = actionValue(row.actions, "video_view");
      return v === null ? null : Math.round(v);
    })(),
    thruplays: count("video_thruplay_watched_actions"),
    p25: count("video_p25_watched_actions"),
    p50: count("video_p50_watched_actions"),
    p75: count("video_p75_watched_actions"),
    p95: count("video_p95_watched_actions"),
    p100: count("video_p100_watched_actions"),
    views15s: count("video_15_sec_watched_actions"),
    views30s: count("video_30_sec_watched_actions"),
    avgWatchSec: actionValue(row.video_avg_time_watched_actions),
    costPerThruplay: actionValue(row.cost_per_thruplay),
    curve: curveOf(row.video_play_curve_actions),
    rankings: rankings.quality || rankings.engagement || rankings.conversion ? rankings : null,
    conversations: actionValue(row.actions, CONVERSATION_ACTION),
  };
}

export type PlacementRow = {
  platform: string;
  position: string;
  impressions: number;
  reach: number | null;
  spend: number;
  linkClicks: number | null;
  plays: number | null;
  views3s: number | null;
  thruplays: number | null;
  p25: number | null;
  p50: number | null;
  p75: number | null;
  p95: number | null;
  p100: number | null;
  avgWatchSec: number | null;
  conversations: number | null;
};

export function parsePlacementRow(row: Record<string, unknown>): PlacementRow | null {
  const platform = str(row.publisher_platform);
  const position = str(row.platform_position);
  if (!platform || !position) return null;
  const count = (field: string, type = "video_view") => {
    const v = actionValue(row[field], type);
    return v === null ? null : Math.round(v);
  };
  return {
    platform,
    position,
    impressions: int(row.impressions) ?? 0,
    // Meta drops reach from breakdowns older than 13 months — null, not 0.
    reach: int(row.reach),
    spend: num(row.spend) ?? 0,
    linkClicks: int(row.inline_link_clicks),
    plays: count("video_play_actions"),
    views3s: count("actions"),
    thruplays: count("video_thruplay_watched_actions"),
    p25: count("video_p25_watched_actions"),
    p50: count("video_p50_watched_actions"),
    p75: count("video_p75_watched_actions"),
    p95: count("video_p95_watched_actions"),
    p100: count("video_p100_watched_actions"),
    avgWatchSec: actionValue(row.video_avg_time_watched_actions),
    conversations: count("actions", CONVERSATION_ACTION),
  };
}

/** "{page}_{post}" story ids name the page an ad promotes; the shared ad account also runs other businesses' ads. */
export function promotedPageId(...stories: (string | null | undefined)[]): string | null {
  for (const story of stories) {
    const page = /^(\d+)_\d+$/.exec(story ?? "")?.[1];
    if (page) return page;
  }
  return null;
}

const PLATFORM_LABELS: Record<string, string> = {
  facebook: "Facebook",
  instagram: "Instagram",
  messenger: "Messenger",
  audience_network: "Audience Network",
  threads: "Threads",
  whatsapp: "WhatsApp",
};
const POSITION_LABELS: Record<string, string> = {
  feed: "Feed",
  reels: "Reels",
  reels_overlay: "Reels overlay",
  stories: "Stories",
  instream_video: "In-stream video",
  video_feeds: "Video feeds",
  marketplace: "Marketplace",
  search: "Search results",
  right_hand_column: "Right column",
  notification: "Notifications",
  explore: "Explore",
  explore_grid_home: "Explore home",
  profile_feed: "Profile feed",
  profile_reels: "Profile reels",
  inbox: "Inbox",
  classic: "Apps and sites",
  rewarded_video: "Rewarded video",
};

const titleCase = (s: string) => s.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());

/** ("facebook", "facebook_reels") → "Facebook Reels"; unknown positions are title-cased as-is. */
export function placementLabel(platform: string, position: string): string {
  let pos = position;
  for (const prefix of [`${platform}_`, "an_"]) if (pos.startsWith(prefix)) pos = pos.slice(prefix.length);
  return `${PLATFORM_LABELS[platform] ?? titleCase(platform)} ${POSITION_LABELS[pos] ?? titleCase(pos)}`;
}

// ─── Rates (pure). Percentages with one decimal, like realMetrics.ctr ───────────────────

const pct = (part: number, whole: number) => Math.round((part / whole) * 1000) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Hook: 3-second views ÷ impressions — how many people stopped scrolling. */
export function hookRate(views3s: number | null, impressions: number | null): number | null {
  return views3s !== null && impressions ? pct(views3s, impressions) : null;
}

/** Hold: ThruPlays ÷ 3-second views — of those who stopped, how many kept watching (15 s, or to the end). */
export function holdRate(thruplays: number | null, views3s: number | null): number | null {
  return thruplays !== null && views3s ? pct(thruplays, views3s) : null;
}

/** Average watch time as % of the video. Meta rounds the average to whole seconds, so it is capped at 100. */
export function avgWatchPct(avgWatchSec: number | null, videoLengthSec: number | null): number | null {
  return avgWatchSec !== null && videoLengthSec ? Math.min(100, pct(avgWatchSec, videoLengthSec)) : null;
}

/** A completion count (p25…p100) as % of plays — the same base as the retention curve. */
export function shareOfPlays(count: number | null, plays: number | null): number | null {
  return count !== null && plays ? pct(count, plays) : null;
}

export type PlacementSummary = {
  /**
   * The placement that did best: by cost per started conversation when at least two placements have
   * enough conversations to compare, otherwise by hold rate among placements with enough viewers.
   */
  best: {
    placement: string;
    basis: "cost_per_conversation" | "hold_rate";
    costPerConversation: number | null;
    holdRate: number | null;
    conversations: number | null;
  } | null;
  /** Up to 5 placements by spend. */
  top: {
    placement: string;
    spend: number;
    impressions: number;
    conversations: number | null;
    costPerConversation: number | null;
    hookRate: number | null;
    holdRate: number | null;
  }[];
};

/** Fewer conversations than this is one lucky chat, not a cost; fewer viewers than this is not a hold rate. */
export const MIN_CONVERSATIONS_TO_COMPARE = 3;
export const MIN_VIEWS_TO_COMPARE = 50;

export function summarizePlacements(rows: PlacementRow[]): PlacementSummary | null {
  if (!rows.length) return null;
  const items = rows.map((r) => ({
    placement: placementLabel(r.platform, r.position),
    spend: round2(r.spend),
    impressions: r.impressions,
    conversations: r.conversations,
    costPerConversation: r.conversations ? round2(r.spend / r.conversations) : null,
    hookRate: hookRate(r.views3s, r.impressions),
    holdRate: holdRate(r.thruplays, r.views3s),
    views3s: r.views3s ?? 0,
  }));
  let best: PlacementSummary["best"] = null;
  const byCost = items.filter((i) => (i.conversations ?? 0) >= MIN_CONVERSATIONS_TO_COMPARE && i.costPerConversation !== null);
  const byHold = items.filter((i) => i.views3s >= MIN_VIEWS_TO_COMPARE && i.holdRate !== null);
  if (byCost.length >= 2) {
    const top = [...byCost].sort((a, b) => a.costPerConversation! - b.costPerConversation! || (b.conversations ?? 0) - (a.conversations ?? 0))[0]!;
    best = { placement: top.placement, basis: "cost_per_conversation", costPerConversation: top.costPerConversation, holdRate: top.holdRate, conversations: top.conversations };
  } else if (byHold.length >= 2) {
    const top = [...byHold].sort((a, b) => b.holdRate! - a.holdRate! || b.views3s - a.views3s)[0]!;
    best = { placement: top.placement, basis: "hold_rate", costPerConversation: top.costPerConversation, holdRate: top.holdRate, conversations: top.conversations };
  }
  const top = [...items]
    .sort((a, b) => b.spend - a.spend)
    .slice(0, 5)
    .map(({ views3s: _views, ...rest }) => rest);
  return { best, top };
}

/** What an ad_creative_stat row adds to our own ads' realMetrics (lib/competitors/ownAds.ts). */
export type CreativeMetrics = {
  /** 3-second views ÷ impressions, % (one decimal, like ctr). */
  hookRate: number | null;
  /** ThruPlays ÷ 3-second views, %. */
  holdRate: number | null;
  /** Video starts, autoplay included. */
  plays: number | null;
  /** Plays watched to 15 s, or to the end when shorter. */
  thruplays: number | null;
  avgWatchSec: number | null;
  videoLengthSec: number | null;
  /** avgWatchSec ÷ videoLengthSec, %, capped at 100. */
  avgWatchPct: number | null;
  /** Share of plays (%) that reached 25 / 50 / 75 / 95 / 100 % of the video (Meta counts skips to that point too). */
  p25: number | null;
  p50: number | null;
  p75: number | null;
  p95: number | null;
  p100: number | null;
  /**
   * Meta's retention curve at 1 s and 3 s: % of plays still watching. Entry i of the curve is second i
   * for the first 15 entries (checked: entry 3 matches 3-second views ÷ plays within a point); the
   * later entries are wider buckets. The base is plays, not impressions — this is not the hook rate.
   */
  curve1s: number | null;
  curve3s: number | null;
  /** The full 22-entry curve (percent of plays). */
  curve: number[] | null;
  frequency: number | null;
  igLikes: number | null;
  igComments: number | null;
  byPlacement: PlacementSummary | null;
  /** When Meta was read (ISO). */
  creativeStatsAt: string;
};

export type CreativeStatLike = {
  impressions: number;
  frequency: number | null;
  plays: number | null;
  views3s: number | null;
  thruplays: number | null;
  p25: number | null;
  p50: number | null;
  p75: number | null;
  p95: number | null;
  p100: number | null;
  avgWatchSec: number | null;
  videoLengthSec: number | null;
  curve: Prisma.JsonValue | null;
  byPlacement: Prisma.JsonValue | null;
  igLikes: number | null;
  igComments: number | null;
  fetchedAt: Date;
};

const PlacementRowSchema = z.object({
  platform: z.string(),
  position: z.string(),
  impressions: z.number(),
  reach: z.number().nullable(),
  spend: z.number(),
  linkClicks: z.number().nullable(),
  plays: z.number().nullable(),
  views3s: z.number().nullable(),
  thruplays: z.number().nullable(),
  p25: z.number().nullable(),
  p50: z.number().nullable(),
  p75: z.number().nullable(),
  p95: z.number().nullable(),
  p100: z.number().nullable(),
  avgWatchSec: z.number().nullable(),
  conversations: z.number().nullable(),
});

export function creativeMetricsFrom(stat: CreativeStatLike): CreativeMetrics {
  const curve = Array.isArray(stat.curve) && stat.curve.every((v) => typeof v === "number") ? (stat.curve as number[]) : null;
  const placements = z.array(PlacementRowSchema).safeParse(stat.byPlacement);
  return {
    hookRate: hookRate(stat.views3s, stat.impressions),
    holdRate: holdRate(stat.thruplays, stat.views3s),
    plays: stat.plays,
    thruplays: stat.thruplays,
    avgWatchSec: stat.avgWatchSec,
    videoLengthSec: stat.videoLengthSec,
    avgWatchPct: avgWatchPct(stat.avgWatchSec, stat.videoLengthSec),
    p25: shareOfPlays(stat.p25, stat.plays),
    p50: shareOfPlays(stat.p50, stat.plays),
    p75: shareOfPlays(stat.p75, stat.plays),
    p95: shareOfPlays(stat.p95, stat.plays),
    p100: shareOfPlays(stat.p100, stat.plays),
    curve1s: curve && curve.length > 1 ? curve[1]! : null,
    curve3s: curve && curve.length > 3 ? curve[3]! : null,
    curve,
    frequency: stat.frequency === null ? null : round2(stat.frequency),
    igLikes: stat.igLikes,
    igComments: stat.igComments,
    byPlacement: placements.success ? summarizePlacements(placements.data) : null,
    creativeStatsAt: stat.fetchedAt.toISOString(),
  };
}

// ─── Sync ────────────────────────────────────────────────────────────────────────────────

const CreativeRefSchema = z.object({
  id: z.string().optional(),
  video_id: z.string().optional(),
  effective_object_story_id: z.string().optional(),
  object_story_id: z.string().optional(),
  effective_instagram_media_id: z.string().optional(),
  instagram_permalink_url: z.string().optional(),
  instagram_user_id: z.string().optional(),
});
type CreativeRef = z.infer<typeof CreativeRefSchema>;
const AdWithCreativeSchema = z.object({ id: z.string().optional(), creative: CreativeRefSchema.optional() });
const VideoLengthSchema = z.object({ length: z.number().optional() });
const IgMediaSchema = z.object({
  like_count: z.number().optional(),
  comments_count: z.number().optional(),
  username: z.string().optional(),
});
type IgMedia = { likes: number | null; comments: number | null; username: string | null };

type Observe = (usage: MetaUsage) => Promise<void>;
type Row = Record<string, unknown>;

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Leftovers of a per-id read as a note; a usage stop is re-thrown so later enrichments are skipped. */
function settle(res: { failed: Map<string, string>; stopped: string | null }, what: string, notes: string[]): void {
  if (res.failed.size) notes.push(`${res.failed.size} ${what} unreadable (${[...res.failed.values()][0]})`);
  if (res.stopped) throw new MetaThrottled(res.stopped);
}

/** Engagement and the Instagram side only move while an ad delivers: older ones are re-read only if never read. */
const RECENT_MS = 30 * 86_400_000;

async function collect(path: string, params: Record<string, string>, observe: Observe, accessToken?: string): Promise<Row[]> {
  const out: Row[] = [];
  for await (const page of graphPages<Row>(path, { params, accessToken, retries: 1 })) {
    out.push(...page.rows);
    await observe(page.usage);
  }
  return out;
}

/** Lifetime per-ad rows. `date_preset=maximum` stamps every row with the account's first day, so first/last days come from ad_insight_daily. */
async function fetchLifetime(accountId: string, observe: Observe): Promise<Row[]> {
  const params = { level: "ad", date_preset: "maximum", limit: "100" };
  try {
    return await collect(`${accountId}/insights`, { ...params, fields: LIFETIME_FIELDS.join(",") }, observe);
  } catch (err) {
    if (!(err instanceof MetaApiError) || err.code !== 100) throw err;
    console.warn(`[creativeStats] Meta rejected the combined field list (${err.message}); fetching delivery and video fields separately.`);
    const delivery = await collect(`${accountId}/insights`, { ...params, fields: DELIVERY_FIELDS.join(",") }, observe);
    const video = await collect(`${accountId}/insights`, { ...params, fields: VIDEO_FIELDS.join(",") }, observe);
    const byAd = new Map<string, Row>();
    for (const row of [...delivery, ...video]) {
      const adId = str(row.ad_id);
      if (adId) byAd.set(adId, { ...(byAd.get(adId) ?? {}), ...row });
    }
    return [...byAd.values()];
  }
}

/**
 * Pulls lifetime creative stats for every ad in the configured ad accounts into ad_creative_stat.
 * About 5 GETs per run once warm: lifetime stats and placements (account edge, paginated) and the
 * creatives (the /ads edge). Per-id reads only for what is new or still delivering — a new ad the
 * /ads edge omits, a new video's length (page token), Instagram engagement — capped per run. A
 * blocked or failing enrichment is noted and skipped; the lifetime numbers are saved regardless.
 */
export async function syncCreativeStats(): Promise<{ ads: number; skipped: string | null }> {
  const pageId = process.env.META_PAGE_ID;
  const accountIds = (process.env.META_AD_ACCOUNT_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!pageId || !accountIds.length) return { ads: 0, skipped: "META_PAGE_ID or META_AD_ACCOUNT_IDS is not set." };

  const block = await sourceBlock("own_ad_insights");
  if (block) return { ads: 0, skipped: `Meta blocks our ad insights (${block.status}): ${block.message}` };

  const governor = createUsageGovernor();
  const observe: Observe = (usage) => governor.observe(usage);
  const notes: string[] = [];

  const lifetime = new Map<string, { stat: LifetimeStat; raw: Row }>();
  try {
    for (const accountId of accountIds) {
      for (const row of await fetchLifetime(accountId, observe)) {
        const stat = parseLifetimeRow(row);
        if (stat) lifetime.set(stat.adId, { stat, raw: row });
      }
    }
  } catch (err) {
    console.error("[creativeStats] lifetime stats failed:", errText(err));
    return { ads: 0, skipped: `Lifetime ad stats failed: ${errText(err)}` };
  }
  if (!lifetime.size) return { ads: 0, skipped: "Meta returned no ad stats." };
  const adIds = [...lifetime.keys()];

  // Enrichments are optional: each may be blocked or fail without losing the lifetime numbers.
  let stopped = false;
  const enrich = async (label: string, fn: () => Promise<void>) => {
    if (stopped) {
      notes.push(`${label} skipped`);
      return;
    }
    try {
      await fn();
    } catch (err) {
      if (err instanceof MetaThrottled) stopped = true;
      notes.push(err instanceof MetaThrottled ? err.message : `${label} failed: ${errText(err)}`);
      console.error(`[creativeStats] ${label}:`, errText(err));
    }
  };
  const blocked = async (id: Parameters<typeof sourceBlock>[0], label: string) => {
    const b = await sourceBlock(id);
    if (b) notes.push(`${label} skipped: ${b.status}`);
    return Boolean(b);
  };

  const existing = await prisma.adCreativeStat.findMany({ select: { adId: true, videoId: true, videoLengthSec: true, igLikes: true } });
  const stored = new Map(existing.map((e) => [e.adId, e]));
  // First and last delivery day: lifetime rows all say the account's first day, the daily rows are exact.
  const spans = await prisma.adInsightDaily.groupBy({
    by: ["adId"],
    where: { adId: { in: adIds }, spend: { gt: 0 } },
    _min: { date: true },
    _max: { date: true },
  });
  const span = new Map(spans.map((s) => [s.adId, s]));
  const recent = (adId: string) => (span.get(adId)?._max.date?.getTime() ?? 0) > Date.now() - RECENT_MS;

  const creatives = new Map<string, CreativeRef>();
  await enrich("creatives", async () => {
    for (const accountId of accountIds) {
      for (const item of await collect(`${accountId}/ads`, { fields: `id,creative{${CREATIVE_FIELDS}}`, limit: "100" }, observe)) {
        const parsed = AdWithCreativeSchema.safeParse(item);
        if (parsed.success && parsed.data.id && parsed.data.creative) creatives.set(parsed.data.id, parsed.data.creative);
      }
    }
    // The /ads edge leaves out archived or deleted ads that still have lifetime stats. Read a new one
    // by id once; one already stored keeps what was read before (a deleted ad stays unreadable).
    const missing = adIds.filter((id) => !creatives.has(id) && !stored.has(id));
    if (!missing.length) return;
    const res = await graphGetMany<unknown>(missing, { fields: `creative{${CREATIVE_FIELDS}}`, maxCalls: 4, onUsage: observe });
    for (const [adId, item] of res.found) {
      const parsed = AdWithCreativeSchema.safeParse(item);
      if (parsed.success && parsed.data.creative) creatives.set(adId, parsed.data.creative);
    }
    settle(res, "archived ad creative(s)", notes);
  });

  const dbAds = await prisma.ad.findMany({ where: { adId: { in: adIds } }, select: { adId: true, postId: true } });
  const dbPost = new Map(dbAds.map((a) => [a.adId, a.postId]));
  const pageOf = (adId: string) => {
    const c = creatives.get(adId);
    return promotedPageId(c?.effective_object_story_id, c?.object_story_id, dbPost.get(adId));
  };
  const ours = adIds.filter((id) => pageOf(id) === pageId);

  const placements = new Map<string, PlacementRow[]>();
  let placementsFetched = false;
  await enrich("placements", async () => {
    if (await blocked("own_ad_placements", "placements")) return;
    for (const accountId of accountIds) {
      const rows = await collect(
        `${accountId}/insights`,
        { level: "ad", date_preset: "maximum", breakdowns: "publisher_platform,platform_position", limit: "250", fields: PLACEMENT_FIELDS.join(",") },
        observe,
      );
      for (const row of rows) {
        const adId = str(row.ad_id);
        const parsed = parsePlacementRow(row);
        if (adId && parsed) placements.set(adId, [...(placements.get(adId) ?? []), parsed]);
      }
    }
    placementsFetched = true;
  });

  // Video length turns average watch time into "% watched". Lengths never change: read only new videos
  // (one GET each — Meta retired multi-id reads), a capped number per run; the rest come next run.
  const lengths = new Map<string, number>();
  for (const e of existing) if (e.videoId && e.videoLengthSec !== null) lengths.set(e.videoId, e.videoLengthSec);
  const newVideos = [...new Set(ours.map((id) => creatives.get(id)?.video_id).filter((v): v is string => Boolean(v) && !lengths.has(v!)))];
  await enrich("video lengths", async () => {
    if (!newVideos.length || (await blocked("page_video_files", "video lengths"))) return;
    const pageToken = await getPageAccessToken(pageId);
    const res = await graphGetMany<unknown>(newVideos, { fields: "length", accessToken: pageToken, maxCalls: 10, onUsage: observe });
    for (const [videoId, item] of res.found) {
      const parsed = VideoLengthSchema.safeParse(item);
      if (parsed.success && parsed.data.length && parsed.data.length > 0) lengths.set(videoId, parsed.data.length);
    }
    settle(res, "video length(s)", notes);
  });

  const igMedia = new Map<string, IgMedia>();
  await enrich("instagram", async () => {
    const due = ours.filter((id) => recent(id) || stored.get(id)?.igLikes == null);
    const ids = [...new Set(due.map((id) => creatives.get(id)?.effective_instagram_media_id).filter((v): v is string => Boolean(v)))];
    if (!ids.length || (await blocked("our_ig_media", "instagram"))) return;
    const res = await graphGetMany<unknown>(ids, { fields: "like_count,comments_count,username", maxCalls: 10, onUsage: observe });
    for (const [mediaId, item] of res.found) {
      const parsed = IgMediaSchema.safeParse(item);
      if (parsed.success) {
        igMedia.set(mediaId, {
          likes: parsed.data.like_count ?? null,
          comments: parsed.data.comments_count ?? null,
          username: parsed.data.username ?? null,
        });
      }
    }
    settle(res, "Instagram post(s)", notes);
  });

  let written = 0;
  const fetchedAt = new Date();
  for (const [adId, { stat, raw }] of lifetime) {
    const creative = creatives.get(adId);
    const ig = creative?.effective_instagram_media_id ? igMedia.get(creative.effective_instagram_media_id) : undefined;
    const data = {
      // Fields read this run overwrite; anything not read this run (undefined) keeps its stored value.
      pageId: pageOf(adId) ?? undefined,
      ...(creative
        ? {
            videoId: creative.video_id ?? null,
            videoLengthSec: creative.video_id ? (lengths.get(creative.video_id) ?? null) : null,
            igMediaId: creative.effective_instagram_media_id ?? null,
          }
        : {}),
      impressions: stat.impressions,
      reach: stat.reach,
      frequency: stat.frequency,
      spend: stat.spend,
      clicks: stat.clicks,
      inlineLinkClicks: stat.inlineLinkClicks,
      plays: stat.plays,
      views3s: stat.views3s,
      thruplays: stat.thruplays,
      p25: stat.p25,
      p50: stat.p50,
      p75: stat.p75,
      p95: stat.p95,
      p100: stat.p100,
      views15s: stat.views15s,
      views30s: stat.views30s,
      avgWatchSec: stat.avgWatchSec,
      costPerThruplay: stat.costPerThruplay,
      // Absent = SQL NULL (DbNull), so "has a curve" is a plain IS NOT NULL.
      curve: stat.curve ?? Prisma.DbNull,
      rankings: stat.rankings ?? Prisma.DbNull,
      ...(placementsFetched ? { byPlacement: (placements.get(adId) as Prisma.InputJsonValue | undefined) ?? Prisma.DbNull } : {}),
      ...(ig ? { igLikes: ig.likes, igComments: ig.comments } : {}),
      firstDay: span.get(adId)?._min.date ?? null,
      lastDay: span.get(adId)?._max.date ?? null,
      raw: { insights: raw, creative: creative ?? null, ig: ig ?? null } as Prisma.InputJsonValue,
      fetchedAt,
    };
    try {
      await prisma.adCreativeStat.upsert({ where: { adId }, create: { adId, ...data }, update: data });
      written += 1;
    } catch (err) {
      console.error(`[creativeStats] ad ${adId} not saved:`, errText(err));
    }
  }

  const peak = governor.peakPct;
  console.log(
    `[creativeStats] ${written}/${lifetime.size} ads saved (${ours.length} promote our page)` +
      (peak !== null ? `, peak Meta usage ${peak}%` : "") +
      (notes.length ? ` — ${notes.join("; ")}` : ""),
  );
  return { ads: written, skipped: notes.length ? notes.join("; ") : null };
}
