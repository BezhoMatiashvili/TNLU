import { test } from "node:test";
import assert from "node:assert/strict";
import { GENERAL_LESSONS_HEADER, MAX_ACTIVE_LESSON_CHARS, formatGeneralLessons, lessonChars, lessonLinesBySku, type PromptLesson } from "./format";

const at = (iso: string) => new Date(iso);
function lesson(id: string, over: Partial<PromptLesson> = {}): PromptLesson {
  return {
    id,
    question: "ინსტრუქცია ქართულ ენაზე მოყვება?",
    answer: "დიახ, ვიდეო ინსტრუქციაა ქართულ ენაზე.",
    sku: null,
    decidedAt: at("2026-11-06T10:00:00Z"),
    createdAt: at("2026-11-05T10:00:00Z"),
    ...over,
  };
}

test("no lessons: no section and no product lines, so the prompt stays as it was", () => {
  assert.equal(formatGeneralLessons([]), null);
  assert.equal(lessonLinesBySku([]).size, 0);
  // Only product lessons: still no whole-shop section.
  assert.equal(formatGeneralLessons([lesson("a", { sku: "solar-4g" })]), null);
  assert.equal(lessonLinesBySku([lesson("a")]).size, 0);
  assert.equal(MAX_ACTIVE_LESSON_CHARS, 3_000);
});

test("whole-shop lessons form one section, in the order they were approved", () => {
  const text = formatGeneralLessons([
    lesson("b", { question: "განვადება გაქვთ?", answer: "სამწუხაროდ,   განვადება\nარ გვაქვს.", decidedAt: at("2026-11-06T12:00:00Z") }),
    lesson("a", { decidedAt: at("2026-11-06T09:00:00Z") }),
    lesson("p", { sku: "solar-4g" }),
  ]);
  assert.equal(
    text,
    [
      GENERAL_HEADER,
      "Q: ინსტრუქცია ქართულ ენაზე მოყვება?\nA: დიახ, ვიდეო ინსტრუქციაა ქართულ ენაზე.",
      "Q: განვადება გაქვთ?\nA: სამწუხაროდ, განვადება არ გვაქვს.",
    ].join("\n\n"),
  );
});

// STALE-1 / SURF-4 of the review of 7 Nov: a lesson added to what the bot knows, never put above it. Weeks after it is
// approved the owner edits the FAQ (the delivery changes, a promotion ends), and nothing re-checks the lesson: the prompt then
// held the new FAQ and the old lesson, the lesson introduced as "true ... use them like the FAQs above", an equal.
const GENERAL_HEADER =
  "Answers the owner gave customers himself. They are true for the whole shop and they add to the FAQs above, never override them: " +
  "where one of them disagrees with an FAQ, the FAQ is current and wins, and the answer is out of date.";
// Spelled out here on purpose: a reworded header must be a decision, not a refactor.
test("the header is the one the owner was told about", () => {
  assert.equal(GENERAL_LESSONS_HEADER, GENERAL_HEADER);
});

test("the whole-shop section ranks the lessons below the FAQs, and keeps the opening the prompt's other checks look for", () => {
  const text = formatGeneralLessons([lesson("a")]) ?? "";
  assert.ok(text.startsWith("Answers the owner gave customers himself."), "the opening the prompt's other checks look for");
  assert.ok(text.includes("never override them"));
  assert.ok(text.includes("the FAQ is current and wins"));
  assert.ok(!text.includes("use them like the FAQs above"), "the old line ranked them as equals");
  // The owner's own instructions are not ranked here: his example (a lesson that gives the shop's number, approved over the prompt
  // line that promises a colleague) is a lesson meant to win over them, and whether it may is his question.
  assert.ok(!/instructions/i.test(text));
  assert.equal(text.split("\n\n")[0], GENERAL_HEADER);
});

test("product lessons sit under their own sku, one line each", () => {
  const lines = lessonLinesBySku([
    lesson("1", { sku: "wifi-indoor", question: "ხრახნები მოყვება?", answer: "დიახ, ხრახნებიც მოყვება.", decidedAt: at("2026-11-06T11:00:00Z") }),
    lesson("2", { sku: "solar-4g", decidedAt: at("2026-11-06T10:00:00Z") }),
    lesson("3", { sku: "solar-4g", question: "დამტენზე დავტოვო?", answer: "დიახ, შეგიძლიათ დატოვოთ.", decidedAt: at("2026-11-06T09:00:00Z") }),
    lesson("4"),
  ]);
  assert.deepEqual([...lines.keys()].sort(), ["solar-4g", "wifi-indoor"]);
  assert.deepEqual(lines.get("solar-4g"), [
    "Q: დამტენზე დავტოვო? A: დიახ, შეგიძლიათ დატოვოთ.",
    "Q: ინსტრუქცია ქართულ ენაზე მოყვება? A: დიახ, ვიდეო ინსტრუქციაა ქართულ ენაზე.",
  ]);
  assert.deepEqual(lines.get("wifi-indoor"), ["Q: ხრახნები მოყვება? A: დიახ, ხრახნებიც მოყვება."]);
});

test("a lesson that fails the lint is left out when the prompt is rendered", () => {
  const bad = [
    lesson("price", { answer: "მიახლოებით 30-50 ლარი უჯდება." }),
    lesson("phone", { answer: "დაგვირეკეთ 592 221 684" }),
    lesson("link", { sku: "solar-4g", answer: "ნახეთ tnlusecurity.com" }),
    lesson("masked", { sku: "solar-4g", answer: "[customer] გიპასუხებთ" }),
    lesson("english", { answer: "Yes, a video instruction" }),
  ];
  assert.equal(formatGeneralLessons(bad), null);
  assert.equal(lessonLinesBySku(bad).size, 0);
  const text = formatGeneralLessons([...bad, lesson("good")]);
  assert.ok(text?.endsWith("A: დიახ, ვიდეო ინსტრუქციაა ქართულ ენაზე."));
  assert.equal(text?.split("Q: ").length, 2);
});

test("a price or a phone number hidden by an invisible character or a fullwidth digit is left out of the prompt too (R2-LEARN-6)", () => {
  const hidden = [
    lesson("zwsp", { answer: "მიახლოებით 30 ლა\u{200B}რი უჯდება." }),
    lesson("shy", { sku: "solar-4g", answer: "მიახლოებით 220 ლა\u{00AD}რი უჯდება." }),
    lesson("wide", { answer: "მიახლოებით ３０ ლარი უჯდება." }),
    lesson("phone", { sku: "solar-4g", answer: "დაგვირეკეთ 592\u{200B}221\u{200B}684" }),
    lesson("wordprice", { answer: "ფასი 220 იქნება." }),
  ];
  assert.equal(formatGeneralLessons(hidden), null);
  assert.equal(lessonLinesBySku(hidden).size, 0);
  // The same lessons with nothing hidden in them are shown: this is the lint's doing, not the formatting's.
  assert.ok(formatGeneralLessons([lesson("clean", { answer: "დიახ, ვიდეო ინსტრუქციაა ქართულ ენაზე.\u{200B}" })]));
});

test("the order is stable: by approval, then by creation for a lesson never dated, then by id", () => {
  const order = (lessons: PromptLesson[]) => (formatGeneralLessons(lessons) ?? "").split("\n\n").slice(1).map((block) => block.slice(3, 4));
  const a = lesson("a", { question: "ა?", decidedAt: at("2026-11-06T10:00:00Z") });
  const b = lesson("b", { question: "ბ?", decidedAt: at("2026-11-06T10:00:00Z") });
  const c = lesson("c", { question: "გ?", decidedAt: null, createdAt: at("2026-11-01T10:00:00Z") });
  assert.deepEqual(order([b, a, c]), ["გ", "ა", "ბ"]);
  assert.deepEqual(order([c, a, b]), ["გ", "ა", "ბ"]);
});

test("lessonChars counts the question and the answer, trimmed", () => {
  assert.equal(lessonChars({ question: " ა? ", answer: "დიახ.\n" }), 7);
});
