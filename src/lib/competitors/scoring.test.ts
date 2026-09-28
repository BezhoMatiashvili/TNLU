import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_JUDGE_AFTER_DAYS,
  MIN_STOPS_TO_LEARN,
  learnJudgeAfterDays,
  lifetimeDays,
  percentile,
  scoreAds,
  type ScoringInput,
} from "./scoring";

const NOW = new Date("2026-09-28T00:00:00Z");
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000);

let seq = 0;
function ad(p: Partial<ScoringInput> & { age: number; stoppedAfter?: number }): ScoringInput {
  const start = daysAgo(p.age);
  const stopped = p.stoppedAfter !== undefined;
  const last = stopped ? new Date(start.getTime() + p.stoppedAfter! * 86_400_000) : NOW;
  return {
    id: `ad${++seq}`,
    pageId: p.pageId ?? "page1",
    startDate: start,
    lastSeenAt: last,
    lastDeliveryDate: last,
    stoppedAt: stopped ? last : null,
    isActive: !stopped,
    collationCount: p.collationCount ?? 1,
    platformCount: p.platformCount ?? 2,
    conceptSpanDays: p.conceptSpanDays,
    conceptLaunches: p.conceptLaunches,
    conceptActive: p.conceptActive,
  };
}

test("lifetime of a live ad runs to its last delivery day; a stopped ad's ends when it stopped", () => {
  assert.equal(lifetimeDays(ad({ age: 12 }), NOW), 12);
  assert.equal(lifetimeDays(ad({ age: 30, stoppedAfter: 4 }), NOW), 4);
});

test("percentile uses mid-ranks so ties share the middle", () => {
  assert.equal(percentile(5, [1, 5, 9]), 0.5);
  assert.equal(percentile(9, [1, 5, 9]), 5 / 6);
  assert.equal(percentile(3, [3]), 0.5);
});

test("judge-after falls back to 7 days until enough stops are observed, then learns the median", () => {
  const few = [ad({ age: 40, stoppedAfter: 3 }), ad({ age: 40, stoppedAfter: 5 })];
  assert.deepEqual(learnJudgeAfterDays(few, NOW), { days: DEFAULT_JUDGE_AFTER_DAYS, learned: false, stops: 2 });

  const many = Array.from({ length: MIN_STOPS_TO_LEARN }, (_, i) => ad({ age: 60, stoppedAfter: 10 + i }));
  const learned = learnJudgeAfterDays(many, NOW);
  assert.equal(learned.learned, true);
  assert.equal(learned.days, 14); // median of 10..17 = 13.5 → 14
});

test("young live ads are 'new', never losers", () => {
  const { results } = scoreAds([ad({ age: 2 }), ad({ age: 40 })], NOW);
  assert.equal(results[0]!.tier, "new");
  assert.equal(results[0]!.score, null);
});

test("an ad switched off before the judge-after mark is a loser", () => {
  const { results } = scoreAds([ad({ age: 30, stoppedAfter: 2 }), ad({ age: 30 }), ad({ age: 20 })], NOW);
  assert.equal(results[0]!.tier, "loser");
  assert.match(results[0]!.detail.reason, /Switched off after 2 days/);
});

test("the longest-running duplicated ad of an advertiser is its winner", () => {
  const ads = [
    ad({ age: 90, collationCount: 4, platformCount: 5 }),
    ad({ age: 10 }),
    ad({ age: 12 }),
    ad({ age: 14 }),
    ad({ age: 15 }),
  ];
  const { results } = scoreAds(ads, NOW);
  assert.equal(results[0]!.tier, "winner");
  assert.equal(results[0]!.detail.cohort, "page");
  assert.ok(results.slice(1).every((r) => r.tier !== "winner" || r.score! <= results[0]!.score!));
});

test("advertisers with few ads are ranked against everyone", () => {
  const { results } = scoreAds([ad({ age: 50, pageId: "solo" }), ad({ age: 9, pageId: "p2" }), ad({ age: 11, pageId: "p2" })], NOW);
  assert.equal(results[0]!.detail.cohort, "all");
});

test("own ads: cheapest cost per conversation wins, zero-conversation spenders lose, tiny spends are not judged", async () => {
  const { scoreOwnAds } = await import("./scoring");
  const { results, minSpend } = scoreOwnAds([
    { id: "cheap", spend: 20, conversations: 10 },
    { id: "mid", spend: 20, conversations: 4 },
    { id: "pricey", spend: 30, conversations: 2 },
    { id: "none", spend: 25, conversations: 0 },
    { id: "tiny", spend: 0.4, conversations: 0 },
    { id: "ok2", spend: 15, conversations: 5 },
  ]);
  const tier = (id: string) => results.find((r) => r.id === id)!.tier;
  assert.equal(minSpend, 15); // lower quartile of spends
  assert.equal(tier("tiny"), "new");
  assert.equal(tier("cheap"), "winner");
  assert.equal(tier("none"), "loser");
  assert.equal(results.find((r) => r.id === "cheap")!.costPerResult, 2);
});

test("concepts: a creative relaunched on several days and still running past 2× judge-after is a winner", () => {
  // Two copies of one creative (launched 75 and 10 days ago) among an advertiser's single-launch ads.
  const concept = { conceptSpanDays: 75, conceptLaunches: 2, conceptActive: true };
  const ads = [
    ad({ age: 10, pageId: "sak", ...concept }),
    ad({ age: 75, pageId: "sak", ...concept }),
    ad({ age: 20, pageId: "sak" }),
    ad({ age: 25, pageId: "sak" }),
    ad({ age: 30, pageId: "sak" }),
  ];
  const { results } = scoreAds(ads, NOW);
  assert.equal(results[0]!.tier, "winner");
  assert.match(results[0]!.detail.reason, /relaunched this creative on 2 different days over 75 days/);
  assert.equal(results[0]!.detail.conceptLaunches, 2);
  assert.notEqual(results[0]!.detail.launchesPct, null);
});

test("concepts: a young copy of a long-running creative is judged on the creative's record", () => {
  const { results } = scoreAds([ad({ age: 2, conceptSpanDays: 40, conceptLaunches: 2, conceptActive: true }), ad({ age: 30 }), ad({ age: 12 })], NOW);
  assert.notEqual(results[0]!.tier, "new");
});

test("concepts: a copy switched off early while the creative keeps running is not a loser", () => {
  const { results } = scoreAds(
    // Span under 2× judge-after, so the relaunch rule does not crown it — but it is not a loser either.
    [ad({ age: 12, stoppedAfter: 2, conceptSpanDays: 12, conceptLaunches: 2, conceptActive: true }), ad({ age: 30 }), ad({ age: 20 })],
    NOW,
  );
  assert.equal(results[0]!.tier, "average");
  assert.match(results[0]!.detail.reason, /same creative is still running/);
});

test("without concept data the blend is the original one (no concept percentiles)", () => {
  const { results } = scoreAds([ad({ age: 40 }), ad({ age: 20 }), ad({ age: 9 })], NOW);
  assert.ok(results.every((r) => r.detail.conceptSpanPct === null && r.detail.launchesPct === null));
});
