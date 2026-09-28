import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CONVERSATION_ACTION,
  LIFETIME_FIELDS,
  actionValue,
  avgWatchPct,
  creativeMetricsFrom,
  curveOf,
  holdRate,
  hookRate,
  num,
  parseLifetimeRow,
  parsePlacementRow,
  placementLabel,
  promotedPageId,
  shareOfPlays,
  summarizePlacements,
  type CreativeStatLike,
} from "./creativeStats";

const v = (value: string) => [{ action_type: "video_view", value }];

// #33: ad A (120212803535870098) lifetime, trimmed to the fields that matter here.
const AD_A = {
  ad_id: "120212803535870098",
  impressions: "80383",
  reach: "47678",
  frequency: "1.685956",
  spend: "86",
  clicks: "3304",
  inline_link_clicks: "861",
  video_play_actions: v("78117"),
  video_p25_watched_actions: v("20008"),
  video_p50_watched_actions: v("14854"),
  video_p75_watched_actions: v("10963"),
  video_p95_watched_actions: v("8652"),
  video_p100_watched_actions: v("6995"),
  video_thruplay_watched_actions: v("16126"),
  video_avg_time_watched_actions: v("9"),
  video_30_sec_watched_actions: v("10573"),
  cost_per_thruplay: v("0.005333"),
  actions: [
    { action_type: "link_click", value: "861" },
    { action_type: CONVERSATION_ACTION, value: "458" },
    { action_type: "video_view", value: "33291" },
  ],
  quality_ranking: "UNKNOWN",
  engagement_rate_ranking: "UNKNOWN",
  conversion_rate_ranking: "UNKNOWN",
  date_start: "2024-07-08",
  date_stop: "2026-09-28",
};

// #48 rows 1–2: the account edge's curve, and fields the call did not request.
const CURVE_ROWS = [
  {
    ad_id: "120210970904390098",
    spend: "13.1",
    impressions: "5484",
    reach: "3342",
    video_play_actions: v("5153"),
    video_thruplay_watched_actions: v("263"),
    video_play_curve_actions: [{ action_type: "video_view", value: [100, 54, 27, 18, 15, 13, 12, 10, 9, 9, 8, 7, 7, 6, 6, 6, 5, 4, 4, 0, 0, 0] }],
    actions: [{ action_type: "video_view", value: "884" }],
  },
  {
    ad_id: "120210987464820098",
    spend: "0.22",
    impressions: "133",
    reach: "132",
    video_play_actions: v("119"),
    video_play_curve_actions: [{ action_type: "video_view", value: [100, 63, 37, 25, 19, 17, 10, 11, 9, 9, 8, 7, 6, 6, 6, 5, 3, 2, 2, 0, 0, 0] }],
    actions: [{ action_type: "video_view", value: "30" }],
  },
];

test("Meta's string numbers parse; absent or blank values are null, never 0", () => {
  assert.equal(num("1.685956"), 1.685956);
  assert.equal(num(12), 12);
  assert.equal(num(undefined), null);
  assert.equal(num(""), null);
  assert.equal(num("n/a"), null);
  assert.equal(actionValue(v("78117")), 78117);
  assert.equal(actionValue(AD_A.actions, CONVERSATION_ACTION), 458);
  assert.equal(actionValue(AD_A.actions, "onsite_conversion.lead"), null);
  assert.equal(actionValue(undefined), null);
  assert.equal(curveOf(CURVE_ROWS[0]!.video_play_curve_actions)?.length, 22);
  assert.equal(curveOf(v("3")), null);
});

test("lifetime row: every video field, 3-second views from actions, rankings as Meta says them", () => {
  const s = parseLifetimeRow(AD_A)!;
  assert.equal(s.adId, "120212803535870098");
  assert.equal(s.impressions, 80383);
  assert.equal(s.spend, 86);
  assert.equal(s.frequency, 1.685956);
  assert.equal(s.plays, 78117);
  assert.equal(s.views3s, 33291);
  assert.equal(s.thruplays, 16126);
  assert.equal(s.p25, 20008);
  assert.equal(s.p95, 8652);
  assert.equal(s.views30s, 10573);
  assert.equal(s.views15s, null, "not requested in #33 → null, not 0");
  assert.equal(s.avgWatchSec, 9);
  assert.equal(s.costPerThruplay, 0.005333);
  assert.equal(s.conversations, 458);
  assert.deepEqual(s.rankings, { quality: "UNKNOWN", engagement: "UNKNOWN", conversion: "UNKNOWN" });
  assert.equal(s.curve, null);
});

test("an image ad's row has no video numbers at all (null), and a row without ad_id is dropped", () => {
  const s = parseLifetimeRow({ ad_id: "1", impressions: "500", spend: "2.5", actions: [{ action_type: "link_click", value: "4" }] })!;
  assert.equal(s.plays, null);
  assert.equal(s.views3s, null);
  assert.equal(s.frequency, null);
  assert.equal(s.rankings, null);
  assert.equal(hookRate(s.views3s, s.impressions), null);
  assert.equal(parseLifetimeRow({ impressions: "5" }), null);
});

test("hook = 3-s views ÷ impressions, hold = ThruPlays ÷ 3-s views (research §3e, ad A: 41.4 % / 48.4 %)", () => {
  assert.equal(hookRate(33291, 80383), 41.4);
  assert.equal(holdRate(16126, 33291), 48.4);
  assert.equal(hookRate(14632, 28818), 50.8);
  assert.equal(hookRate(null, 100), null);
  assert.equal(hookRate(10, 0), null);
  assert.equal(holdRate(5, 0), null);
});

test("average watch as % of the video, capped at 100 because Meta rounds the average to whole seconds", () => {
  assert.equal(avgWatchPct(9, 36), 25);
  assert.equal(avgWatchPct(4, 36), 11.1);
  assert.equal(avgWatchPct(6, 5), 100);
  assert.equal(avgWatchPct(9, null), null);
  assert.equal(avgWatchPct(null, 36), null);
  assert.equal(shareOfPlays(20008, 78117), 25.6);
});

test("curve entry 3 is 'still watching at 3 s' as a share of plays — it matches 3-s views ÷ plays", () => {
  for (const row of CURVE_ROWS) {
    const s = parseLifetimeRow(row)!;
    const fromCounts = (s.views3s! / s.plays!) * 100;
    assert.ok(Math.abs(s.curve![3]! - fromCounts) <= 1.5, `${row.ad_id}: curve[3]=${s.curve![3]} vs ${fromCounts.toFixed(1)}`);
    assert.equal(s.curve![0], 100);
  }
});

test("the promoted page is the story id's prefix", () => {
  assert.equal(promotedPageId("104913285172189_675208378359263"), "104913285172189");
  assert.equal(promotedPageId(undefined, "1054126171116938_122099013494959987"), "1054126171116938");
  assert.equal(promotedPageId(null, "garbage", "104913285172189_1"), "104913285172189");
  assert.equal(promotedPageId("675208378359263"), null);
  assert.equal(promotedPageId(), null);
});

test("placement labels read like Ads Manager", () => {
  assert.equal(placementLabel("facebook", "facebook_reels"), "Facebook Reels");
  assert.equal(placementLabel("facebook", "feed"), "Facebook Feed");
  assert.equal(placementLabel("instagram", "instagram_stories"), "Instagram Stories");
  assert.equal(placementLabel("messenger", "messenger_inbox"), "Messenger Inbox");
  assert.equal(placementLabel("audience_network", "an_classic"), "Audience Network Apps and sites");
  assert.equal(placementLabel("facebook", "facebook_notification"), "Facebook Notifications");
  assert.equal(placementLabel("threads", "threads_feed"), "Threads Feed");
  assert.equal(placementLabel("facebook", "brand_new_slot"), "Facebook Brand new slot");
});

// #37: ad C's placements (2026-09).
const P = (position: string, extra: Record<string, unknown>) => ({ publisher_platform: "facebook", platform_position: position, ...extra });
const REELS = P("facebook_reels", {
  impressions: "648",
  reach: "517",
  spend: "1.62",
  inline_link_clicks: "12",
  video_play_actions: v("638"),
  video_p25_watched_actions: v("66"),
  video_thruplay_watched_actions: v("50"),
  video_avg_time_watched_actions: v("5"),
  actions: [
    { action_type: "link_click", value: "12" },
    { action_type: CONVERSATION_ACTION, value: "3" },
    { action_type: "video_view", value: "124" },
  ],
});
const FEED = P("feed", {
  impressions: "1276",
  reach: "920",
  spend: "3.22",
  video_play_actions: v("1058"),
  video_thruplay_watched_actions: v("88"),
  actions: [
    { action_type: CONVERSATION_ACTION, value: "3" },
    { action_type: "video_view", value: "286" },
  ],
});
const STORIES = P("facebook_stories", {
  impressions: "24",
  spend: "0.09",
  video_thruplay_watched_actions: v("1"),
  actions: [
    { action_type: CONVERSATION_ACTION, value: "1" },
    { action_type: "video_view", value: "6" },
  ],
});
const NOTIFICATION = P("facebook_notification", { impressions: "1", reach: "1", spend: "0" });

test("placement rows: conversations and 3-s views from actions; missing reach stays null", () => {
  const reels = parsePlacementRow(REELS)!;
  assert.equal(reels.views3s, 124);
  assert.equal(reels.thruplays, 50);
  assert.equal(reels.conversations, 3);
  assert.equal(reels.linkClicks, 12);
  assert.equal(parsePlacementRow(STORIES)!.reach, null);
  assert.equal(parsePlacementRow(NOTIFICATION)!.plays, null);
  assert.equal(parsePlacementRow({ impressions: "5" }), null);
});

test("best placement by cost per conversation when two have ≥3 conversations (#37: Reels 0.54 vs Feed 1.07)", () => {
  const summary = summarizePlacements([REELS, FEED, STORIES, NOTIFICATION].map((r) => parsePlacementRow(r)!))!;
  assert.equal(summary.best?.placement, "Facebook Reels");
  assert.equal(summary.best?.basis, "cost_per_conversation");
  assert.equal(summary.best?.costPerConversation, 0.54);
  assert.equal(summary.best?.holdRate, 40.3);
  assert.equal(summary.top[0]!.placement, "Facebook Feed", "top is ordered by spend");
  assert.ok(!("views3s" in summary.top[0]!));
});

test("without enough conversations the best placement is by hold; with too little of either there is none", () => {
  const few = (r: Record<string, unknown>) => ({
    ...r,
    actions: (r.actions as { action_type: string }[]).filter((a) => a.action_type !== CONVERSATION_ACTION),
  });
  const byHold = summarizePlacements([few(REELS), few(FEED)].map((r) => parsePlacementRow(r)!))!;
  assert.equal(byHold.best?.basis, "hold_rate");
  assert.equal(byHold.best?.placement, "Facebook Reels");
  assert.equal(summarizePlacements([STORIES, NOTIFICATION].map((r) => parsePlacementRow(r)!))!.best, null);
  assert.equal(summarizePlacements([]), null);
});

test("creative metrics for realMetrics: rates as %, completion as share of plays, curve at 1 s and 3 s", () => {
  const s = parseLifetimeRow({ ...AD_A, video_play_curve_actions: CURVE_ROWS[0]!.video_play_curve_actions })!;
  const stat: CreativeStatLike = {
    impressions: s.impressions,
    frequency: s.frequency,
    plays: s.plays,
    views3s: s.views3s,
    thruplays: s.thruplays,
    p25: s.p25,
    p50: s.p50,
    p75: s.p75,
    p95: s.p95,
    p100: s.p100,
    avgWatchSec: s.avgWatchSec,
    videoLengthSec: 36,
    curve: s.curve,
    byPlacement: [REELS, FEED].map((r) => parsePlacementRow(r)!),
    igLikes: 0,
    igComments: null,
    fetchedAt: new Date("2026-09-28T01:00:00Z"),
  };
  const m = creativeMetricsFrom(stat);
  assert.equal(m.hookRate, 41.4);
  assert.equal(m.holdRate, 48.4);
  assert.equal(m.avgWatchPct, 25);
  assert.equal(m.p25, 25.6);
  assert.equal(m.p100, 9);
  assert.equal(m.curve1s, 54);
  assert.equal(m.curve3s, 18);
  assert.equal(m.frequency, 1.69);
  assert.equal(m.byPlacement?.best?.placement, "Facebook Reels");
  assert.equal(m.creativeStatsAt, "2026-09-28T01:00:00.000Z");
  const bare = creativeMetricsFrom({ ...stat, curve: null, byPlacement: "junk", videoLengthSec: null });
  assert.equal(bare.curve3s, null);
  assert.equal(bare.byPlacement, null);
  assert.equal(bare.avgWatchPct, null);
});

test("the lifetime field list is research §3a's, each field once", () => {
  assert.equal(new Set(LIFETIME_FIELDS).size, LIFETIME_FIELDS.length);
  assert.equal(LIFETIME_FIELDS.length, 30);
  for (const f of ["video_play_curve_actions", "video_thruplay_watched_actions", "cost_per_action_type", "conversion_rate_ranking"]) {
    assert.ok(LIFETIME_FIELDS.includes(f), f);
  }
});
