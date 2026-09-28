import { test } from "node:test";
import assert from "node:assert/strict";
import type { StatRow } from "@/lib/competitors/advisor/evidence";
import { featureChecks, nearest, ruleChecks, scoreChecks, similarity, type RuleInput } from "./checkerScore";

const row = (key: string, p: Partial<StatRow>): StatRow => ({ key, label: key, winnersK: 6, winnersN: 10, othersK: 2, othersN: 12, diffPts: 43, distinct: 3, grade: "moderate", ...p });

const PASSING_RULES: RuleInput = {
  truth: { unsupportedClaim: 0.1, borrowsOtherProduct: 0.05, unconfirmedTerm: 0.1 },
  hasMedia: true,
  isVideo: true,
  productInFirst3s: 0.8,
  vertical: true,
  soundOffClear: 0.7,
  ctaClarity: 2.4,
  nativeGeorgianQuality: 2.5,
  languageIssues: 0,
  messenger: true,
  otherBrands: [],
  unverifiableRatings: [],
  sensationalBeforeAfter: false,
};

test("a draft that follows a moderate winner pattern matches; one that goes against it is a p1 miss", () => {
  const comp = [row("shows_real_footage", {}), row("price_on_request", { diffPts: -30, grade: "strong" })];
  const rows = featureChecks({ shows_real_footage: true, price_on_request: true }, comp, []);
  const footage = rows.find((r) => r.statKey === "shows_real_footage")!;
  const onRequest = rows.find((r) => r.statKey === "price_on_request")!;
  assert.equal(footage.status, "match");
  assert.equal(onRequest.status, "miss");
  assert.equal(onRequest.priority, "p1");
  assert.equal(onRequest.winnersK, 6);
});

test("anecdotal evidence, small gaps and disagreeing sources are shown but neutral", () => {
  const rows = featureChecks(
    { discount_anchor: false, vertical: false, fear_driver: true },
    [row("discount_anchor", { grade: "anecdotal", distinct: 1 }), row("vertical", { diffPts: 10 }), row("fear_driver", { diffPts: 30 })],
    [row("fear_driver", { diffPts: -35, grade: "moderate" })],
  );
  assert.deepEqual(rows.map((r) => r.status), ["neutral", "neutral", "neutral"]);
  assert.ok(rows.find((r) => r.statKey === "fear_driver")!.ownEvidence!.startsWith("own ads: winners"));
});

test("our own ads decide when they are graded at least as well as competitors", () => {
  const rows = featureChecks({ hook_seller_or_unboxing: true }, [row("hook_seller_or_unboxing", { diffPts: 30, grade: "weak" })], [row("hook_seller_or_unboxing", { diffPts: -40, grade: "weak" })]);
  assert.equal(rows[0]!.status, "neutral", "weak vs weak pointing opposite ways is not a direction");
  const own = featureChecks({ hook_seller_or_unboxing: true }, [row("hook_seller_or_unboxing", { diffPts: 30, grade: "anecdotal" })], [row("hook_seller_or_unboxing", { diffPts: -40, grade: "weak" })]);
  assert.equal(own[0]!.status, "miss");
  assert.equal(own[0]!.priority, "p2");
});

test("features the draft cannot be measured on are not applicable", () => {
  const rows = featureChecks({}, [row("fast_pacing", {})], []);
  assert.equal(rows[0]!.status, "not_applicable");
});

test("rules: all passing → ready; weights give a 100% score", () => {
  const rows = ruleChecks(PASSING_RULES);
  assert.equal(rows.length, 9);
  assert.deepEqual(scoreChecks(rows), { scorePct: 100, verdict: "ready" });
});

test("a truth problem or a policy problem blocks; a p1 miss means fix first", () => {
  assert.equal(scoreChecks(ruleChecks({ ...PASSING_RULES, truth: { unsupportedClaim: 0.8, borrowsOtherProduct: 0.1, unconfirmedTerm: 0.1 } })).verdict, "blocked");
  assert.equal(scoreChecks(ruleChecks({ ...PASSING_RULES, truth: { unsupportedClaim: 0.1, borrowsOtherProduct: 0.1, unconfirmedTerm: 0.9 } })).verdict, "blocked");
  assert.equal(scoreChecks(ruleChecks({ ...PASSING_RULES, otherBrands: ["WYZE"] })).verdict, "blocked");
  assert.equal(scoreChecks(ruleChecks({ ...PASSING_RULES, messenger: false })).verdict, "fix_first");
  assert.equal(scoreChecks(ruleChecks({ ...PASSING_RULES, vertical: false })).verdict, "ready", "R4 is p2");
  assert.equal(scoreChecks(ruleChecks(PASSING_RULES), 1).verdict, "blocked", "any truth issue blocks");
});

test("score weights: rule 2, strong 3, moderate 2, weak 1; neutral and n/a rows are excluded", () => {
  const rules = ruleChecks({ ...PASSING_RULES, hasMedia: false, isVideo: false, productInFirst3s: null, vertical: null, soundOffClear: null, messenger: false });
  // R1, R2, R6, R7, R9 match (5×2), R8 misses (2) → 10 / 12.
  assert.equal(scoreChecks(rules).scorePct, Math.round((10 / 12) * 100));
  const features = featureChecks({ shows_real_footage: false, gift_or_bundle: true }, [row("shows_real_footage", { grade: "strong" }), row("gift_or_bundle", { grade: "weak", diffPts: 25 })], []);
  // strong miss (3), weak match (1) → 1 / 4.
  assert.equal(scoreChecks(features).scorePct, 25);
});

test("similarity is Jaccard over features both measured, plus a same-family bonus", () => {
  const s = similarity({ vertical: true, price_shown: true, fast_pacing: false, human_voice: true }, { vertical: true, price_shown: false, fast_pacing: false });
  assert.equal(s.score, 0.5);
  assert.deepEqual(s.shared, ["vertical"]);
  assert.deepEqual(s.differs, ["price_shown"]);
  const top = nearest(
    { vertical: true, price_shown: true },
    "autonomous",
    [
      { id: "a", adArchiveId: "1", features: { vertical: true, price_shown: true }, family: "wifi" },
      { id: "b", adArchiveId: "2", features: { vertical: true, price_shown: false }, family: "autonomous" },
      { id: "c", adArchiveId: "3", features: { vertical: false, price_shown: false }, family: "wifi" },
    ],
    2,
  );
  assert.deepEqual(top.map((t) => [t.id, t.similarityPct]), [["a", 100], ["b", 70]]);
});
