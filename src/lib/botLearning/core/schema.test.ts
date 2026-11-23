import { test } from "node:test";
import assert from "node:assert/strict";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { RISKS } from "./lint";
import { Extraction, Generalisation, IGNORE_REASONS, TOUCHES, passesGeneralisation } from "./schema";

const CANDIDATE = {
  question: "ინსტრუქცია ქართულ ენაზე მოყვება?",
  answer: "დიახ, ვიდეო ინსტრუქციაა ქართულ ენაზე.",
  sku: "solar-4g",
  skuEvidenceLine: 1,
  kind: "fact",
  ownerLines: [4, 5],
  customerLine: 3,
  botLine: null,
  relation: "bot_did_not_know",
  ownerAddsContent: true,
  touches: ["link_or_media"],
  timeLimited: false,
  customerSpecific: false,
  alreadyKnown: { where: "none", ref: null },
  conflicts: [{ with: "faq", ref: "2", why: "Other delivery days." }],
  sameAsLessonId: null,
  confidence: 0.9,
};

test("an extraction parses; a value outside its list, a missing field or a fractional line number does not", () => {
  const ok = Extraction.safeParse({ lessons: [CANDIDATE], ignored: [{ ownerLines: [6], reason: "courtesy", note: "" }] });
  assert.equal(ok.success, true);
  assert.equal(Extraction.safeParse({ lessons: [], ignored: [] }).success, true);
  for (const bad of [
    { ...CANDIDATE, kind: "opinion" },
    { ...CANDIDATE, touches: ["promise"] },
    { ...CANDIDATE, relation: "unknown" },
    { ...CANDIDATE, ownerLines: [4.5] },
    { ...CANDIDATE, alreadyKnown: { where: "catalog", ref: null } },
    Object.fromEntries(Object.entries(CANDIDATE).filter(([key]) => key !== "confidence")),
  ]) {
    assert.equal(Extraction.safeParse({ lessons: [bad], ignored: [] }).success, false, JSON.stringify(bad).slice(0, 80));
  }
  assert.equal(Extraction.safeParse({ lessons: [], ignored: [{ ownerLines: [1], reason: "boring", note: "" }] }).success, false);
});

test("no length or range limit sits in the schema: one over-long answer must not fail the whole reply", () => {
  const long = { ...CANDIDATE, answer: "ა".repeat(5_000), question: "", confidence: 7 };
  assert.equal(Extraction.safeParse({ lessons: [long, CANDIDATE], ignored: [] }).success, true);
});

test("the SDK builds a structured-output format from both schemas", () => {
  for (const schema of [Extraction, Generalisation]) {
    const format = betaZodOutputFormat(schema);
    assert.equal(format.type, "json_schema");
    assert.equal((format.schema as { type?: string }).type, "object");
    assert.equal((format.schema as { additionalProperties?: boolean }).additionalProperties, false);
  }
  const format = betaZodOutputFormat(Extraction);
  assert.deepEqual(format.parse(JSON.stringify({ lessons: [CANDIDATE], ignored: [] })).lessons[0]?.ownerLines, [4, 5]);
  assert.throws(() => format.parse(JSON.stringify({ lessons: [{ ...CANDIDATE, kind: "opinion" }], ignored: [] })));
});

test("what the model may flag is the head of the risk vocabulary", () => {
  assert.deepEqual([...TOUCHES], RISKS.slice(0, TOUCHES.length));
  assert.equal(TOUCHES.length, 12);
  assert.equal(IGNORE_REASONS.length, 6);
});

test("the generalisation check passes only when every answer is clean", () => {
  const clean = { supported: true, addedClaims: [], generalizes: true, staleRisk: false, wrongProductRisk: false, note: "ok" };
  assert.equal(Generalisation.safeParse(clean).success, true);
  assert.equal(passesGeneralisation(clean), true);
  assert.equal(passesGeneralisation({ ...clean, addedClaims: ["a number"] }), false);
  assert.equal(passesGeneralisation({ ...clean, wrongProductRisk: true }), false);
});
