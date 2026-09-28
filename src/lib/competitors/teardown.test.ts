import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { unbounded } from "./advisor/schemaTools";
import { Teardown } from "./taxonomy";
import { TEARDOWN_ACTIONS, TEARDOWN_ANALYSIS, mergeTeardownHalves, pickTeardownTargets, type StoredTeardown } from "./teardown";

test("the two teardown halves cover every Teardown field exactly once and go out without array bounds", () => {
  const a = Object.keys(TEARDOWN_ANALYSIS.shape);
  const b = Object.keys(TEARDOWN_ACTIONS.shape);
  assert.deepEqual([...a, ...b].sort(), Object.keys(Teardown.shape).sort());
  assert.equal(a.filter((k) => b.includes(k)).length, 0);
  for (const half of [TEARDOWN_ANALYSIS, TEARDOWN_ACTIONS]) {
    const json = JSON.stringify(z.toJSONSchema(unbounded(half), { target: "draft-7" }));
    assert.equal(json.includes("maxItems"), false);
    assert.ok(json.includes('"description"'));
  }
});

const beat = { startSec: 0, endSec: 3, purpose: "hook", whatHappens: "x", whyItWorks: "y", weakness: null, action: "steal" };
const analysisHalf = {
  creativeDna: "CCTV incident → demo → -50%",
  verdict: "It wins.",
  mechanisms: Array.from({ length: 9 }, () => ({ mechanism: "m", lever: "attention", evidence: "0-3s", confidence: "high" })),
  beats: Array.from({ length: 15 }, () => beat),
  hook: { first1s: "a", first3s: "b", whyItStops: "c", whoItQualifies: "d" },
  offer: { stack: ["-50%"], riskReversal: null, gaps: [] },
};
const actionsHalf = {
  steal: [{ pattern: "p", howForTnlu: "h", assetsNeeded: [] }],
  improve: [],
  truthCheck: [{ theirClaim: "360°", weCan: "no", ourVersion: null, source: "none" }],
  remake: {
    title: "t", productSku: "solar-4g", lengthSec: 30, aspect: "9:16", archetype: "caught_on_camera", hookDevice: "caught_on_camera",
    beats: [{ startSec: 0, endSec: 3, purpose: "hook", visual: "v", onScreenTextKa: null, voKa: null, voEn: null, audio: null, asset: null }],
    primaryTextKa: "ტექსტი", headlineKa: "სათაური", cta: "SEND_MESSAGE", offerUsed: null,
    claimsUsed: [{ claim: "works without Wi-Fi", source: "product_description", needsConfirmation: false }],
    productionNotes: "n",
  },
  risks: [],
};

test("merging the halves clamps over-long lists to the taxonomy's caps and yields a valid Teardown", () => {
  const t = mergeTeardownHalves(analysisHalf, actionsHalf);
  assert.equal(t.mechanisms.length, 6);
  assert.equal(t.beats.length, 12);
  assert.equal(t.remake.productSku, "solar-4g");
  assert.throws(() => mergeTeardownHalves({ ...analysisHalf, verdict: 3 }, actionsHalf));
});

const done = (tier: string): StoredTeardown => ({
  status: "done", startedAt: "2026-09-28T00:00:00Z", finishedAt: "2026-09-28T00:01:00Z", error: null, steps: [],
  result: { teardown: mergeTeardownHalves(analysisHalf, actionsHalf), perception: null, truth: null, tier, factsSku: null, sawVideo: false, frames: 0, models: { perception: null, analysis: "m", truth: null }, costUsd: 0.2 },
});

test("teardown picks: ≤ 2 per advertiser, one per concept, own winners need 20 conversations, re-run when the tier changed", () => {
  const c = (id: string, pageId: string, conceptId: string | null, teardown: unknown = null) => ({ id, pageId, conceptId, tier: "winner", teardown, source: "ad_library" });
  const competitors = [
    c("s1", "sak", "k1"),
    c("s2", "sak", "k1"), // same concept as s1
    c("s3", "sak", "k2"),
    c("s4", "sak", "k3"), // third for the advertiser
    c("e1", "euro", null),
    c("e2", "euro", "k9", done("winner")), // current teardown: skipped, counts for its advertiser
    c("e3", "euro", "k8", done("average")), // written when it was average → needs a new one
  ];
  const own = [
    { id: "o1", pageId: "tnlu", conceptId: "f1", tier: "winner", teardown: null, source: "own", conversations: 458 },
    { id: "o2", pageId: "tnlu", conceptId: "f1", tier: "winner", teardown: null, source: "own", conversations: 90 },
    { id: "o3", pageId: "tnlu", conceptId: "f2", tier: "winner", teardown: null, source: "own", conversations: 12 },
  ];
  assert.deepEqual(pickTeardownTargets(competitors, own, 10), ["s1", "s3", "e1", "o1"]);
  assert.deepEqual(pickTeardownTargets(competitors, own, 2), ["s1", "s3"]);
  const euroOnly = [c("e2", "euro", "k9", done("winner")), c("e3", "euro", "k8", done("average"))];
  assert.deepEqual(pickTeardownTargets(euroOnly, [], 5), ["e3"]);
});
