import { test } from "node:test";
import assert from "node:assert/strict";
import {
  computeStats, familyUnits, finalizeReport, fisherExactTwoSided, gradeEvidence, priceReference, smoothedRate,
  type InsightReportDraft, type StatsAd, type StatsUnit,
} from "./insights";

test("Fisher exact two-sided p matches textbook values", () => {
  assert.equal(fisherExactTwoSided(1, 9, 11, 3).toFixed(6), "0.002759");
  assert.equal(fisherExactTwoSided(3, 1, 1, 3).toFixed(4), "0.4857");
  assert.equal(fisherExactTwoSided(0, 10, 10, 0).toExponential(4), (2 / 184_756).toExponential(4));
  assert.equal(fisherExactTwoSided(2, 2, 2, 2), 1);
  assert.equal(fisherExactTwoSided(0, 0, 3, 4), 1, "an empty group proves nothing");
});

test("smoothed rates pull tiny groups toward one half", () => {
  assert.equal(smoothedRate(0, 2), 0.25);
  assert.equal(smoothedRate(5, 5), 6 / 7);
});

test("grades: group size and distinct advertisers first, strong only when both sources agree", () => {
  const base = { winnersN: 14, othersN: 14, diffPts: 45, p: 0.01, distinctSources: 3, otherSourceAgrees: true };
  assert.equal(gradeEvidence(base), "strong");
  assert.equal(gradeEvidence({ ...base, otherSourceAgrees: null }), "moderate", "unknown agreement never reaches strong");
  assert.equal(gradeEvidence({ ...base, distinctSources: 1 }), "anecdotal", "one advertiser's template");
  assert.equal(gradeEvidence({ ...base, winnersN: 3 }), "anecdotal");
  assert.equal(gradeEvidence({ ...base, winnersN: 8, othersN: 9, p: 0.08, otherSourceAgrees: false }), "moderate");
  assert.equal(gradeEvidence({ ...base, winnersN: 8, othersN: 9, p: 0.2 }), "weak");
  assert.equal(gradeEvidence({ ...base, diffPts: -15 }), "anecdotal", "no real difference backs no claim");
});

const ad = (id: string, over: Partial<StatsAd> = {}): StatsAd => ({
  adArchiveId: id,
  pageId: "p1",
  pageName: "Shop 1",
  familyKey: id,
  tier: "average",
  conceptTier: null,
  weight: 1,
  spend: null,
  productType: "solar_4g",
  features: {},
  numbers: {},
  ...over,
});

test("a creative family counts once: majority feature value, representative breaks ties, tier from the family", () => {
  const units = familyUnits(
    [
      ad("a1", { familyKey: "f", tier: "winner", weight: 5, features: { price_shown: true, vertical: false }, numbers: { days_running: 40 } }),
      ad("a2", { familyKey: "f", tier: "loser", weight: 1, features: { price_shown: true, vertical: true }, numbers: { days_running: 3 } }),
      ad("a3", { familyKey: "f", tier: "new", weight: 2, features: { price_shown: false } }),
      ad("b1", { familyKey: "g", tier: "new" }),
    ],
    "ad_library",
  );
  assert.equal(units.length, 1, "a family with only 'new' ads is not judged");
  const f = units[0]!;
  assert.equal(f.tier, "winner", "a competitor family that kept a winner is a winner");
  assert.equal(f.features.price_shown, true, "2 of 3 say yes");
  assert.equal(f.features.vertical, false, "1-1 tie → the heaviest ad's value");
  assert.equal(f.numbers.days_running, 40, "the family ran as long as its longest ad");
  assert.deepEqual(f.adArchiveIds, ["a1", "a3", "a2"]);
});

test("our ads: family tier follows the spend, cost index is spend-weighted", () => {
  const [u] = familyUnits(
    [
      ad("o1", { familyKey: "v", tier: "winner", spend: 80, weight: 80, numbers: { cost_index: 0.5 } }),
      ad("o2", { familyKey: "v", tier: "loser", spend: 20, weight: 20, numbers: { cost_index: 1.5 } }),
    ],
    "own",
  );
  assert.equal(u!.tier, "winner");
  assert.equal(u!.numbers.cost_index, 0.7);
});

const unit = (key: string, tier: StatsUnit["tier"], advertiser: string, features: StatsUnit["features"]): StatsUnit => ({
  key, advertiser, advertiserName: advertiser, tier, adArchiveIds: [key], productType: "solar_4g", features, numbers: {},
});

test("coverage rule, zero-variance drop, and direction-aware distinct advertisers", () => {
  const units: StatsUnit[] = [
    // 5 winners from 3 advertisers — none withholds the price; only 3 of 5 could be measured for pacing.
    unit("w1", "winner", "A", { price_on_request: false, fast_pacing: true, cod_or_inspect: true }),
    unit("w2", "winner", "A", { price_on_request: false, fast_pacing: true, cod_or_inspect: true }),
    unit("w3", "winner", "B", { price_on_request: false, fast_pacing: false, cod_or_inspect: true }),
    unit("w4", "winner", "C", { price_on_request: false, cod_or_inspect: true }),
    unit("w5", "winner", "C", { price_on_request: false, cod_or_inspect: true }),
    // 5 losers who mostly withhold it.
    ...["l1", "l2", "l3", "l4", "l5"].map((k, i) =>
      unit(k, "loser", `L${i}`, { price_on_request: i < 4, fast_pacing: i < 2, cod_or_inspect: true }),
    ),
  ];
  const s = computeStats(units, "ad_library");
  assert.equal(s.comparison, "winners_vs_losers");
  const dropped = new Map(s.dropped.map((d) => [d.key, d.reason]));
  assert.equal(dropped.get("fast_pacing"), "coverage", "3/5 winners measured < 80 %");
  assert.equal(dropped.get("cod_or_inspect"), "zero_variance");
  const row = s.features.find((f) => f.key === "price_on_request")!;
  assert.deepEqual([row.winnersK, row.winnersN, row.othersK, row.othersN, row.diffPts], [0, 5, 4, 5, -80]);
  assert.equal(row.direction, "less_in_winners");
  assert.equal(row.distinctSources, 3, "counted among the winners that AVOID it");
  assert.equal(row.grade, "weak", "min group 5: at most weak");
  assert.deepEqual([row.winnersRate, row.othersRate], [0.14, 0.71]);
});

test("the comparison falls back to 'everyone else' without enough losers", () => {
  const units = [unit("w", "winner", "A", { vertical: true }), unit("a", "average", "B", { vertical: false }), unit("l", "loser", "C", { vertical: false })];
  const s = computeStats(units, "ad_library");
  assert.equal(s.comparison, "winners_vs_rest");
  assert.equal(s.othersN, 2);
});

test("price reference: one price per creative family, median per product type", () => {
  const ref = priceReference([
    { familyKey: "a", productType: "solar_4g", price: 300 },
    { familyKey: "a", productType: "solar_4g", price: 280 },
    { familyKey: "b", productType: "solar_4g", price: 200 },
    { familyKey: "c", productType: "trail_cam", price: 150 },
    { familyKey: "d", productType: "solar_4g", price: null },
  ]);
  assert.deepEqual(ref.solar_4g, { medianGel: 240, n: 2 });
  assert.deepEqual(ref.trail_cam, { medianGel: 150, n: 1 });
});

test("the report's numbers come from code, strengths are capped by grade, unknown rows and ids are neutralised", () => {
  const units: StatsUnit[] = [
    ...["w1", "w2", "w3", "w4"].map((k, i) => unit(k, "winner", `A${i}`, { price_shown: true })),
    ...["l1", "l2", "l3", "l4"].map((k, i) => unit(k, "loser", `B${i}`, { price_shown: i === 0 })),
  ];
  const comp = computeStats(units, "ad_library");
  const draft: InsightReportDraft = {
    headline: "h",
    differentiators: [
      { statKey: "price_shown", source: "competitors", finding: "Winners state the price.", strength: "strong", exampleAdIds: ["w1", "made-up"] },
      { statKey: "made_up_feature", source: "competitors", finding: "x", strength: "moderate", exampleAdIds: [] },
    ],
    copyThis: [], avoidThis: [], opportunities: [], pricing: "", competitors: [], caveats: [],
  };
  const report = finalizeReport(draft, { competitors: comp, own: null }, {
    segment: { key: "all", label: "All", productTypes: null },
    knownAdIds: new Set(["w1"]),
    priceFacts: [],
    notes: [],
  });
  const [price, unknown] = report.differentiators;
  assert.equal(price!.strength, comp.features.find((f) => f.key === "price_shown")!.grade);
  assert.deepEqual([price!.winnersK, price!.winnersN, price!.othersK, price!.othersN, price!.distinctAdvertisers], [4, 4, 1, 4, 4]);
  assert.deepEqual(price!.exampleAdIds, ["w1"]);
  assert.match(price!.evidence, /winners 4\/4 .* 1\/4/);
  assert.equal(unknown!.strength, "anecdotal");
  assert.equal(unknown!.known, false);
  assert.equal(report.cappedCount, 2);
});
