import { test } from "node:test";
import assert from "node:assert/strict";
import { cpcStar, referenceFor, scoreOwnByCostIndex, spendTiming, type OwnAdCost } from "./ownScoringCore";

const DAY = 86_400_000;
const T0 = Date.parse("2025-01-01T00:00:00Z");
let seq = 0;
function ad(family: string, dayOffset: number, spend: number, conversations: number): OwnAdCost {
  const mid = T0 + dayOffset * DAY;
  return { id: `ad${++seq}`, family, spend, conversations, firstDay: mid - 3 * DAY, lastDay: mid + 3 * DAY, midpoint: mid };
}

test("cpc* keeps zero-conversation ads finite", () => {
  assert.equal(cpcStar(10, 0), 20);
  assert.equal(cpcStar(10, 9.5), 1);
});

test("spend timing: spend-weighted midpoint and the first/last day with spend", () => {
  const t = spendTiming([
    { date: new Date(T0), spend: 1 },
    { date: new Date(T0 + 2 * DAY), spend: 3 },
    { date: new Date(T0 + 9 * DAY), spend: 0 },
  ]);
  assert.equal(t.firstDay, T0);
  assert.equal(t.lastDay, T0 + 2 * DAY);
  assert.equal(t.midpoint, T0 + 1.5 * DAY);
});

test("the comparison window is ±45 days when it holds 3 other families, else widens to ±90, then all time", () => {
  const me = ad("A", 0, 10, 10);
  const near = [ad("B", 10, 10, 5), ad("C", -20, 10, 5), ad("D", 30, 10, 5)];
  assert.equal(referenceFor(me, [me, ...near]).window, "±45 days");
  const mid = [ad("B", 10, 10, 5), ad("C", -20, 10, 5), ad("D", 80, 10, 5)];
  assert.equal(referenceFor(me, [me, ...mid]).window, "±90 days");
  const far = [ad("B", 10, 10, 5), ad("C", 200, 10, 5), ad("D", -300, 10, 5)];
  const ref = referenceFor(me, [me, ...far]);
  assert.equal(ref.window, "all time");
  assert.equal(ref.families, 3);
});

test("an ad is never compared with its own family", () => {
  // Family A dominates its window and is cheap; the reference must come only from B, C, D.
  const a1 = ad("A", 0, 10, 99.5); // cpc* 0.1
  const a2 = ad("A", 5, 10, 99.5);
  const others = [ad("B", 1, 10, 19.5), ad("C", 2, 10, 19.5), ad("D", 3, 10, 19.5)]; // cpc* 0.5
  const ref = referenceFor(a1, [a1, a2, ...others]);
  assert.equal(ref.cpcStars.length, 3);
  assert.ok(ref.cpcStars.every((c) => Math.abs(c - 0.5) < 1e-9));
});

test("tiers come from the period-relative index, not the raw cost: a cheap period no longer decides", () => {
  // Winter was cheap for everyone, summer expensive for everyone. Raw cost would crown every winter ad.
  const winter = [ad("W1", 0, 10, 49.5), ad("W2", 2, 10, 39.5), ad("W3", 4, 10, 19.5), ad("W4", 6, 10, 29.5)]; // cpc* .2 .25 .5 .33
  const summer = [ad("S1", 200, 10, 9.5), ad("S2", 202, 10, 7.5), ad("S3", 204, 10, 3.5), ad("S4", 206, 10, 5.5)]; // cpc* 1 1.25 2.5 1.67
  const { results } = scoreOwnByCostIndex([...winter, ...summer]);
  const tier = (a: OwnAdCost) => results.find((r) => r.id === a.id)!.tier;
  // The best ad of each season wins; the worst of each loses — the season itself no longer matters.
  assert.equal(tier(winter[0]!), "winner");
  assert.equal(tier(summer[0]!), "winner");
  assert.equal(tier(winter[2]!), "loser");
  assert.equal(tier(summer[2]!), "loser");
  const detail = results.find((r) => r.id === summer[0]!.id)!.detail;
  assert.equal(detail.kind, "own_cost_index");
  assert.equal(detail.window, "±45 days");
  assert.equal(detail.family, "S1");
  assert.match(detail.reason, /typical cost of our other creatives/);
});

test("tiny spends are 'new', and an ad with no conversations ranks last", () => {
  const ads = [ad("A", 0, 20, 10), ad("B", 1, 20, 8), ad("C", 2, 20, 6), ad("D", 3, 25, 0), { ...ad("E", 4, 0.4, 0) }];
  const { results, minSpend } = scoreOwnByCostIndex(ads);
  assert.equal(minSpend, 20);
  assert.equal(results.find((r) => r.id === ads[4]!.id)!.tier, "new");
  assert.equal(results.find((r) => r.id === ads[3]!.id)!.tier, "loser");
  assert.equal(results.find((r) => r.id === ads[0]!.id)!.tier, "winner");
});
