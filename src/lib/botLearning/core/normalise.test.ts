import { test } from "node:test";
import assert from "node:assert/strict";
import { MIN_CONFIDENCE, decide } from "./decide";
import { normaliseExtraction } from "./normalise";
import { CODE_RULES, type KnowledgeSnapshot } from "./prompt";
import { Extraction } from "./schema";
import type { TurnWindow } from "./sessions";

/**
 * ENUM-1 of the review of 7 Nov: the model's lists (kind, relation, touches, where, with, reason) are
 * not enforced by the API (this SDK moves an enum into the description), so one value outside a
 * list threw away the WHOLE reply, and three such replies settled the owner's lines for good.
 */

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
  confidence: 0.93,
};
const wrap = (...lessons: Record<string, unknown>[]) => ({ lessons, ignored: [{ ownerLines: [6], reason: "courtesy", note: "" }] });
const lessonOf = (raw: unknown) => (raw as { lessons: Record<string, unknown>[] }).lessons[0]!;

test("a reply inside its lists is returned as it is, with nothing noted", () => {
  const input = wrap(CANDIDATE);
  const { value, notes } = normaliseExtraction(JSON.parse(JSON.stringify(input)));
  assert.deepEqual(value, input);
  assert.deepEqual(notes, []);
  assert.equal(Extraction.safeParse(value).success, true);
});

test("a value outside a list is read as the careful choice instead of failing the whole reply", () => {
  const raw = wrap(
    { ...CANDIDATE, kind: "feature", relation: "unknown", touches: ["warranty", "installation", "payment"], alreadyKnown: { where: "catalog", ref: "x" }, confidence: 0.95 },
    CANDIDATE,
  );
  raw.ignored.push({ ownerLines: [7], reason: "greeting", note: "hello" });
  const { value, notes } = normaliseExtraction(raw);
  assert.equal(Extraction.safeParse(value).success, true, "the whole reply fits the schema now");
  const first = lessonOf(value);
  assert.equal(first.kind, "policy", "a kind it does not know waits for the owner whatever it was meant to be");
  assert.equal(first.relation, "no_bot_answer");
  assert.deepEqual(first.touches, ["warranty_or_returns", "payment"], "'warranty' is warranty_or_returns; 'installation' is nothing and is dropped");
  assert.deepEqual(first.alreadyKnown, { where: "none", ref: null });
  assert.equal(first.confidence, MIN_CONFIDENCE - 0.01, "a lesson that needed reading is below the confidence that lets it go live by itself");
  assert.equal((value as { ignored: { reason: string }[] }).ignored[1]!.reason, "unclear");
  // The second lesson of the same reply was fine: untouched, and still as confident as the model said.
  assert.deepEqual((value as { lessons: unknown[] }).lessons[1], CANDIDATE);
  assert.ok(notes.length >= 6, notes.join(" | "));
  assert.ok(notes.every((note) => /lessons\.0|ignored\.1/.test(note)), notes.join(" | "));
});

test("a conflict with a source it does not know is kept as one it cannot verify, so the lesson waits and nothing is claimed", () => {
  const raw = wrap({ ...CANDIDATE, conflicts: [{ with: "owner_instructions", ref: "owner_instructions", why: "x" }, { with: "catalog", ref: "solar-4g", why: "y" }, { with: "faq", ref: "2", why: "z" }] });
  const { value } = normaliseExtraction(raw);
  assert.deepEqual(lessonOf(value).conflicts, [
    { with: "rule", ref: "owner_instructions", why: "x" },
    { with: "rule", ref: "solar-4g", why: "y" },
    { with: "faq", ref: "2", why: "z" },
  ]);
});

test("whatever it cannot read it leaves alone, so the strict schema still refuses a reply of the wrong shape", () => {
  for (const raw of [null, "text", 7, [], {}, { lessons: "x", ignored: [] }, { lessons: [null, "x"], ignored: [null] }, wrap({ ...CANDIDATE, touches: "link_or_media" })]) {
    const { value } = normaliseExtraction(raw);
    assert.equal(Extraction.safeParse(value).success, false, JSON.stringify(raw));
  }
  // A candidate with other fields missing is still refused, kind or no kind.
  assert.equal(Extraction.safeParse(normaliseExtraction({ lessons: [{ kind: "opinion" }], ignored: [] }).value).success, false);
});

test("the lowered confidence is what keeps such a lesson out of the ready lane", () => {
  const snapshot: KnowledgeSnapshot = {
    faqs: [],
    ownerInstructions: null,
    products: [{ sku: "solar-4g", name: "Solar", nameKa: "მზის პანელიანი 4G კამერა", aliases: [], kind: "item", priceGel: 250, facts: null, contents: [], family: "solar-4g", accessory: false }],
    rules: [...CODE_RULES],
  };
  const window: TurnWindow = {
    conversationId: "t_1",
    productsNamed: ["solar-4g"],
    lines: [
      { n: 1, who: "customer", text: "კითხვა", target: false, messageId: "c1" },
      { n: 2, who: "owner", text: "ვიდეო ინსტრუქციაა ქართულ ენაზე", target: true, messageId: "o1" },
    ],
  };
  // (A question that says "მოყვება" — what comes in the box — is a topic of its own, so this one asks it otherwise.)
  const candidate = { ...CANDIDATE, question: "ვიდეო ინსტრუქცია ქართულ ენაზეა?", ownerLines: [2], customerLine: 1, conflicts: [], touches: [], confidence: 0.95 };
  const lane = (raw: unknown) => {
    const parsed = Extraction.parse(normaliseExtraction(raw).value);
    const decision = decide(parsed.lessons[0]!, { window, snapshot, lessons: [] });
    return decision.action === "create" ? [decision.lane, decision.risks] : [decision.action];
  };
  assert.deepEqual(lane(wrap(candidate)), ["ready", []], "control: inside its lists it is ready");
  assert.deepEqual(lane(wrap({ ...candidate, kind: "fact", relation: "unknown" })), ["needs_ok", ["low_confidence"]]);
});
