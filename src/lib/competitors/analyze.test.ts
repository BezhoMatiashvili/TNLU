import { test } from "node:test";
import assert from "node:assert/strict";
import {
  estimateJevTokens,
  fitJevState,
  isSingleCameraPrice,
  pacingNote,
  summarizePrices,
  timeUnitProblem,
  v1ForJev,
} from "./analyze";
import type { VideoMeasurements } from "./media";
import type { AdReading } from "./schemas";

const measured: VideoMeasurements = {
  durationSec: 36.2, width: 360, height: 640, aspect: "9:16", fps: 30, hasAudio: true,
  // 1424467836186081: a glitch transition at 3.07-3.5 s counts as 5 raw cuts
  cuts: [3.07, 3.27, 3.33, 3.43, 3.5, 11.3, 12.2, 12.9, 15.13, 17.87, 20.93],
  cutsPerTenSec: 3, avgShotSec: 3, loudnessLufs: -20.8, silentStartSec: 1.3,
};

test("the pacing hint gives the merged cut rate and says the cuts are not beat boundaries", () => {
  const note = pacingNote(measured);
  assert.match(note, /NOT beat boundaries/);
  assert.match(note, /11 hard cuts/);
  assert.match(note, /7 after merging flurries/);
  assert.match(note, /1\.9 per 10 s/);
  assert.match(note, /silent for the first 1\.3 s/);
});

test("time-unit check catches minutes written as decimals and times past the end", () => {
  assert.match(timeUnitProblem([0, 0.04, 0.11, 0.26, 0.36], 36.2)!, /minutes instead of seconds/);
  assert.match(timeUnitProblem([0, 3, 120], 36.2)!, /up to 120/);
  assert.equal(timeUnitProblem([0, 3.1, 11.3, 35.9], 36.2), null);
  assert.equal(timeUnitProblem([0.2], 5), null); // too short to judge
  assert.equal(timeUnitProblem([], 36.2), null);
});

test("market prices: only current single-camera prices count", () => {
  const p = (item: string, kind = "current", amountGel = 180) => ({ item, kind, amountGel });
  assert.equal(isSingleCameraPrice(p("the camera")), true);
  assert.equal(isSingleCameraPrice(p("solar 4G SIM camera")), true);
  assert.equal(isSingleCameraPrice(p("a set of 4 cameras")), false);
  assert.equal(isSingleCameraPrice(p("camera + 64GB card kit")), false);
  assert.equal(isSingleCameraPrice(p("64GB memory card", "current", 50)), false);
  assert.equal(isSingleCameraPrice(p("delivery", "delivery_fee", 5)), false);
  assert.equal(isSingleCameraPrice(p("the camera", "old_crossed_out", 360)), false);
  assert.deepEqual(summarizePrices([300, 180, 210], "solar_4g"), { productType: "solar_4g", n: 3, medianGel: 210, minGel: 180, maxGel: 300 });
  assert.deepEqual(summarizePrices([], "solar_4g"), { productType: "solar_4g", n: 0, medianGel: null, minGel: null, maxGel: null });
});

test("Jev states are shrunk to fit its input cap, Georgian costing ~0.9 tokens a character", () => {
  const georgian = "სახლში არ ხარ, მაგრამ გინდა ყოველთვის იცოდე რა ხდება შენს კართან. ".repeat(400);
  const state = { copy: georgian, beats: Array.from({ length: 50 }, (_, i) => ({ i, speech: georgian.slice(0, 500) })) };
  assert.ok(estimateJevTokens(state) > 16_000);
  const fitted = fitJevState(state);
  assert.ok(estimateJevTokens(fitted) <= 16_000);
  assert.ok((fitted.beats as unknown[]).length < 50);
  const small = { a: "short" };
  assert.equal(fitJevState(small), small);
});

test("an older reading with minute-scaled times reaches Jev without its times", () => {
  const v1 = {
    productShown: "camera", productModel: null,
    hook: { verbatim: "2025-09-09 19:55:42", english: "2025-09-09 19:55:42", visual: "CCTV night footage" },
    timeline: [
      { startSec: 0, endSec: 0.04, shot: "cctv", onScreenText: null, speech: null },
      { startSec: 0.04, endSec: 0.36, shot: "hands", onScreenText: "x", speech: "y" },
    ],
    audio: { hasVoiceover: true, voice: null, voiceoverTranscript: null, voiceoverEnglish: null, music: null, soundEffects: null, subtitles: true },
    timing: { productFirstSeenSec: 0.11, priceFirstShownSec: null, callToActionSec: 0.3, brandOrLogoSec: null, durationSec: 0.36 },
    visuals: { showsCameraFootage: true, showsPhoneApp: false, people: null, setting: "yard", productionNotes: "", textDensity: "heavy", orientation: "vertical" },
    offer: { pricesGel: [], oldPriceGel: null, discountPercent: 50, terms: [], callToAction: null },
    claims: [], summary: "",
  } satisfies AdReading;
  const broken = v1ForJev(v1, 36.2);
  assert.deepEqual((broken.timeline as { startSec?: number }[])[0], { shot: "cctv", onScreenText: null, speech: null });
  assert.equal((broken.timing as { durationSec: number }).durationSec, 36.2);
  const fine = v1ForJev({ ...v1, timeline: [{ startSec: 0, endSec: 36, shot: "a", onScreenText: null, speech: null }], timing: { ...v1.timing, productFirstSeenSec: 11.3, callToActionSec: 30 } }, 36.2);
  assert.equal((fine.timeline as { startSec: number }[])[0]!.startSec, 0);
});
