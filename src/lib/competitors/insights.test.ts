import { test } from "node:test";
import assert from "node:assert/strict";
import { adFeatures, computeStats, MIN_GROUP } from "./insights";

type Ad = Parameters<typeof computeStats>[0][number];

function makeAd(id: string, tier: string, hookType: string, showsPrice: number): Ad {
  return {
    id,
    adArchiveId: id,
    tier,
    body: "კამერა 250 ₾",
    displayFormat: "IMAGE",
    platforms: ["FACEBOOK"],
    ctaType: "MESSAGE_PAGE",
    collationCount: 1,
    pageName: "p",
    lifetimeDays: 10,
    measurements: null,
    analysis: {
      reading: {
        hook: { verbatim: "", english: "", visual: "" },
        timeline: [],
        audio: { hasVoiceover: false, voice: null, voiceoverTranscript: null, voiceoverEnglish: null, music: null, soundEffects: null, subtitles: false },
        timing: { productFirstSeenSec: 0, priceFirstShownSec: null, callToActionSec: null, brandOrLogoSec: null, durationSec: null },
        visuals: { showsCameraFootage: false, showsPhoneApp: false, people: null, setting: "", productionNotes: "", textDensity: "light", orientation: "square" },
        offer: { pricesGel: [250], oldPriceGel: null, discountPercent: null, terms: [], callToAction: null },
        claims: [],
        productShown: "",
        productModel: null,
        summary: "",
      },
      decisions: {
        hookType: { type: "choice", choice: hookType },
        showsPrice: { type: "noul", noul: showsPrice },
        hookStrength: { type: "score", score: 1 },
        offerClarity: { type: "score", score: 2 },
      },
      visionModel: "v",
      decisionModel: "d",
      sawMedia: "image",
      costUsd: 0,
    } as unknown as Ad["analysis"],
  };
}

test("every option of a choice is a yes/no feature on every ad", () => {
  const f = adFeatures(makeAd("a", "winner", "problem_fear", 0.9));
  assert.equal(f["hookType=problem_fear"]?.value, true);
  assert.equal(f["hookType=question"]?.value, false);
  assert.equal(f.showsPrice?.value, true);
});

test("shares are counted over the whole group, and the comparison falls back to 'rest' without enough losers", () => {
  const ads = [
    makeAd("w1", "winner", "problem_fear", 0.9),
    makeAd("w2", "winner", "problem_fear", 0.9),
    makeAd("w3", "winner", "question", 0.1),
    makeAd("o1", "average", "question", 0.1),
    makeAd("o2", "average", "question", 0.2),
    makeAd("l1", "loser", "plain_statement", 0.9),
  ];
  const stats = computeStats(ads);
  assert.equal(stats.comparison, "winners_vs_rest"); // 1 loser < MIN_GROUP
  assert.ok(MIN_GROUP > 1);
  assert.equal(stats.winnersN, 3);
  assert.equal(stats.othersN, 3);
  const fear = stats.features.find((f) => f.feature === "hookType=problem_fear")!;
  assert.deepEqual([fear.winners, fear.winnersN, fear.others, fear.othersN, fear.diffPts], [2, 3, 0, 3, 67]);
});

test("the model may not call a finding stronger than the group sizes allow", async () => {
  const { capStrength } = await import("./insights");
  const report = {
    headline: "h",
    differentiators: [{ finding: "f", evidence: "e", strength: "strong" as const, exampleAdIds: [] }],
    copyThis: [], avoidThis: [], opportunities: [], pricing: "", competitors: [], caveats: [],
  };
  const tiny = { comparison: "winners_vs_rest" as const, winnersN: 2, othersN: 5, features: [], medians: [] };
  const capped = capStrength(report, [tiny]);
  assert.equal(capped.differentiators[0]!.strength, "weak");
  assert.equal(capped.caveats.length, 1);
  const big = { ...tiny, winnersN: 10, othersN: 12 };
  assert.equal(capStrength(report, [tiny, big]).differentiators[0]!.strength, "strong");
});
