import { test } from "node:test";
import assert from "node:assert/strict";
import { analysisHookLine, analysisSummary, parseStoredAnalysis } from "./adDetail";

const v1 = {
  reading: { hook: { verbatim: "გამარჯობა", english: "Hello there", visual: "a face" }, summary: "Sells a camera." },
  decisions: { relevant: { type: "noul", noul: 0.9 } },
  visionModel: "google/gemini-2.5-flash",
  decisionModel: "typesafe/jev-1.13",
  sawMedia: "video",
  costUsd: 0.01,
};
const decisions = { creative: {}, message: {}, offer: {} };

test("v1 and v2 analyses are told apart by their shape, whatever the version column says", () => {
  assert.equal(parseStoredAnalysis(v1, 1)?.version, 1);
  assert.equal(parseStoredAnalysis(v1, 2)?.version, 1); // a v1 object mid-rewrite
  assert.equal(parseStoredAnalysis({ schemaVersion: 2, decisions, creative: null, offerCopy: null, v1Reading: null }, 1)?.version, 2);
  assert.equal(parseStoredAnalysis(null, 1), null);
  assert.equal(parseStoredAnalysis({ reading: "nope" }, 1), null);
  assert.equal(parseStoredAnalysis({ schemaVersion: 2, decisions: { creative: {} } }, 2), null); // incomplete judgements
});

test("hook line: v2 spoken → caption → first frame → older reading → copy; v1 its English hook", () => {
  assert.equal(analysisHookLine(parseStoredAnalysis(v1, 1)), "Hello there");
  const v2 = (creative: unknown, v1Reading: unknown = null) =>
    parseStoredAnalysis({ schemaVersion: 2, decisions, creative, offerCopy: { copy: { firstLineEnglish: "First line" }, summary: "Sales" }, v1Reading }, 2);
  const hook = (spokenEnglish: string | null, captionEnglish: string | null) => ({
    hook: { first3s: { spokenEnglish, captionEnglish }, firstFrame: { description: "CCTV footage of a car" } },
    summary: "Visual",
  });
  assert.equal(analysisHookLine(v2(hook("You are not home", "caption"))), "You are not home");
  assert.equal(analysisHookLine(v2(hook(null, "-50% today"))), "-50% today");
  assert.equal(analysisHookLine(v2(hook(null, null))), "CCTV footage of a car");
  assert.equal(analysisHookLine(v2(null, v1.reading)), "Hello there");
  assert.equal(analysisHookLine(v2(null)), "First line");
  assert.deepEqual(analysisSummary(v2(hook(null, null))), { visual: "Visual", sales: "Sales" });
});
