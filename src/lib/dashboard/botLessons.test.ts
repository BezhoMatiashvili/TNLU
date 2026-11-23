import { test } from "node:test";
import assert from "node:assert/strict";
import { sourceFingerprint } from "@/lib/botLearning/core/fingerprint";
import { MAX_ACTIVE_LESSON_CHARS, formatGeneralLessons, lessonChars, lessonLinesBySku } from "@/lib/botLearning/core/format";
import { MAX_ANSWER_CHARS, MAX_QUESTION_CHARS } from "@/lib/botLearning/core/lint";
import { CODE_RULES, OWNER_INSTRUCTIONS_RULE } from "@/lib/botLearning/core/prompt";
import { LESSON_LANE_HINT, LESSON_LANE_LABEL, NOT_LEARNED_LABEL, RISK_LABEL } from "@/lib/botLearning/labels";
import { prisma } from "@/lib/db";
import { BOT_LEARNING_SYNC_TYPE } from "@/lib/botLearning/run";
import { botLearningSchedulerEnabled } from "@/lib/botLearning/scheduler";
import { MIN_OVERRIDE_NOTE_CHARS, judgeConflicts, listActiveLessonsForPrompt, type LessonRow, type ScanItemRow } from "@/lib/botLearning/store";
import {
  LEARNING_SYNC_TYPE,
  LESSONS_HREF,
  OVERRIDE_NOTE_MIN_CHARS,
  budgetView,
  buildLessonsView,
  conflictSourceText,
  learningJobRunsHere,
  learningJobView,
  lessonsSwitchedOff,
  loadPendingLessons,
  promptLineOf,
  promptPlaceOf,
  reviewRefusalText,
  textProblemsOf,
  type LessonProductInfo,
  type LessonsViewInput,
} from "./botLessons";

const at = (iso: string) => new Date(iso);
/**
 * What the card says is wrong with an amount (LESSON-14 of the review of 7 Nov). It said "an amount in ₾", and the owner who
 * deleted only the currency word turned „220 ლარად“ into „220-ად“, which went live and told every chat a price no order carries.
 */
const AMOUNT_PROBLEM = "It has an amount: delete the number itself, not only the currency word";

let seq = 0;
function lesson(over: Partial<LessonRow> = {}): LessonRow {
  seq += 1;
  return {
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
    status: "pending",
    lane: "ready",
    question: "ინსტრუქცია ქართულ ენაზე მოყვება?",
    answer: "დიახ, ვიდეო ინსტრუქციაა ქართულ ენაზე.",
    sku: null,
    kind: "fact",
    risks: [],
    conflicts: [],
    scanId: "scan-1",
    conversationId: "t_100",
    ownerMessageIds: ["m_1"],
    ownerQuote: "კი ქართულად არის ვიდეო ინსტრუქცია",
    customerQuote: "ინსტრუქცია ქართულად არის?",
    botSaid: null,
    relation: "no_bot_answer",
    confidence: 0.9,
    seenCount: 1,
    // 21:30 UTC is already the next day in Tbilisi: the card must say 5 Nov.
    lastSeenAt: at("2026-11-04T21:30:00Z"),
    edited: false,
    decidedBy: null,
    decidedAt: null,
    decisionNote: null,
    createdAt: at("2026-11-05T06:00:00Z"),
    updatedAt: at("2026-11-05T06:00:00Z"),
    ...over,
  };
}

const SOLAR: LessonProductInfo = { id: "p-solar", sku: "solar-4g", name: "Solar 4G camera", nameKa: "მზის პანელიანი 4G კამერა", isBundle: false, isActive: true, archived: false };
const KIT: LessonProductInfo = { id: "p-kit", sku: "solar-kit", name: "Solar kit", nameKa: null, isBundle: true, isActive: true, archived: false };
const CARD: LessonProductInfo = { id: "p-card", sku: "sd-64gb", name: "64GB card", nameKa: null, isBundle: false, isActive: false, archived: false };
const OLD_KIT: LessonProductInfo = { id: "p-old", sku: "old-kit", name: "Old kit", nameKa: null, isBundle: true, isActive: false, archived: true };

function input(over: Partial<LessonsViewInput> = {}): LessonsViewInput {
  return {
    lessons: [],
    scanItems: [],
    budget: { used: 0, max: MAX_ACTIVE_LESSON_CHARS, count: 0 },
    toggle: { enabled: true, autoApply: false, changedAt: null, changedBy: null },
    products: [SOLAR, KIT, CARD, OLD_KIT],
    knowledge: {
      faqs: [
        { n: 1, q: "მიწოდება რამდენ დღეშია?", a: "2-3 სამუშაო დღეში." },
        // The third stored entry: the second is blank, and numbers follow the stored list.
        { n: 3, q: "გარანტია?", a: "ერთი წელი." },
      ],
      rules: [...CODE_RULES, OWNER_INSTRUCTIONS_RULE],
      factsBySku: new Map([["solar-4g", "Outdoor camera with a solar panel. 4 megapixels."]]),
    },
    lastRun: null,
    runsHere: true,
    lessonsOff: false,
    ...over,
  };
}

test("the prompt line is what the prompt's own formatters write for that one lesson", () => {
  const general = { question: "განვადება   გაქვთ?", answer: "სამწუხაროდ,\nგანვადება არ გვაქვს.", sku: null };
  assert.equal(promptLineOf(general), "Q: განვადება გაქვთ?\nA: სამწუხაროდ, განვადება არ გვაქვს.");
  const row = { id: "x", decidedAt: null, createdAt: at("2026-11-06T00:00:00Z") };
  assert.ok(formatGeneralLessons([{ ...row, ...general }])?.endsWith(`\n\n${promptLineOf(general)}`), "the section ends with exactly that block");

  const product = { ...general, sku: "solar-4g" };
  assert.equal(promptLineOf(product), "Q: განვადება გაქვთ? A: სამწუხაროდ, განვადება არ გვაქვს.");
  assert.deepEqual(lessonLinesBySku([{ ...row, ...product }]).get("solar-4g"), [promptLineOf(product)]);

  // A wording the lint keeps out of the prompt has no line: the bot would not see it.
  assert.equal(promptLineOf({ ...general, answer: "30-50 ლარი უჯდება." }), null);
  assert.equal(promptLineOf({ ...product, answer: "დაგვირეკეთ 592 221 684" }), null);

  assert.equal(promptPlaceOf(null, "The whole shop"), "after the FAQs, as an answer for the whole shop");
  assert.equal(promptPlaceOf("solar-4g", "მზის პანელიანი 4G კამერა"), "under the facts of მზის პანელიანი 4G კამერა");
});

test("what is wrong with a wording, in words", () => {
  assert.deepEqual(textProblemsOf({ question: "ინსტრუქცია მოყვება?", answer: "დიახ, მოყვება." }), []);
  assert.deepEqual(textProblemsOf({ question: "რა ღირს?", answer: "220 ₾ ღირს, დაგვირეკეთ 592 221 684" }), [AMOUNT_PROBLEM, "It has a phone number"]);
  // A link is Latin letters too: the lint names every reason, and so does the card.
  assert.deepEqual(textProblemsOf({ question: "სად ვნახო კამერა?", answer: "ნახეთ ჩვენს გვერდზე tnlu.ge" }), [
    "It has a link",
    "It has a word in Latin letters that is not a product term",
  ]);
  assert.deepEqual(textProblemsOf({ question: "ინსტრუქცია მოყვება?", answer: "" }), ["The question or the answer is empty"]);
  const long = textProblemsOf({ question: `${"ა".repeat(MAX_QUESTION_CHARS)}?`, answer: "ბ".repeat(MAX_ANSWER_CHARS + 1) });
  assert.deepEqual(long, [`The question is longer than ${MAX_QUESTION_CHARS} characters`, `The answer is longer than ${MAX_ANSWER_CHARS} characters`]);
});

test("waiting cards are grouped by lane in reading order; the other lists by status", () => {
  const ready = lesson();
  const needsOk = lesson({ lane: "needs_ok", risks: ["number_or_spec", "a_risk_added_later"] });
  const blocked = lesson({ lane: "blocked", conflicts: [{ with: "faq", ref: "1", why: "The FAQ says 2-3 working days." }] });
  const oddLane = lesson({ lane: "brand_new" as LessonRow["lane"] });
  const active = lesson({ status: "active", decidedBy: "owner", decidedAt: at("2026-11-05T20:30:00Z") });
  const auto = lesson({ status: "active", decidedBy: "auto", decidedAt: at("2026-11-06T08:00:00Z"), decisionNote: "Applied automatically: nothing risky found, and the second check passed." });
  const rejected = lesson({ status: "rejected", decidedBy: "mcp", decidedAt: at("2026-11-06T08:00:00Z") });
  const retired = lesson({ status: "retired", decidedBy: "owner", decidedAt: at("2026-11-06T08:00:00Z"), decisionNote: "replaced by 00000000" });
  const view = buildLessonsView(input({ lessons: [ready, needsOk, blocked, oddLane, active, auto, rejected, retired] }));

  assert.deepEqual(
    view.waiting.map((group) => [group.lane, group.title, group.cards.map((card) => card.id)]),
    [
      ["ready", LESSON_LANE_LABEL.ready, [ready.id]],
      // A lane this build does not know is read as the careful one, never dropped.
      ["needs_ok", LESSON_LANE_LABEL.needs_ok, [needsOk.id, oddLane.id]],
      ["blocked", LESSON_LANE_LABEL.blocked, [blocked.id]],
    ],
  );
  assert.equal(view.waiting[0].hint, LESSON_LANE_HINT.ready);
  assert.equal(view.waitingCount, 4);
  assert.deepEqual(view.active.map((card) => card.id), [active.id, auto.id]);
  assert.deepEqual(view.setAside.map((card) => card.id), [rejected.id, retired.id]);
  assert.deepEqual(buildLessonsView(input()).waiting, [], "an empty lane is left out");

  const [readyCard] = view.waiting[0].cards;
  assert.equal(readyCard.productName, "The whole shop");
  assert.equal(readyCard.productHref, null);
  assert.equal(readyCard.saidText, "You said this on 5 Nov 2026", "the Tbilisi day, not the UTC one");
  assert.equal(readyCard.decidedText, null);
  assert.equal(readyCard.conversationHref, "/conversations/t_100");
  assert.equal(readyCard.chars, lessonChars(ready));
  assert.equal(readyCard.promptLine, promptLineOf(ready));
  assert.equal(readyCard.relationText, "The bot did not answer");
  assert.deepEqual(
    [readyCard.approve.allowed, readyCard.approve.label, readyCard.approve.replaceLessonIds, readyCard.canEdit, readyCard.canReject, readyCard.canRetire, readyCard.canReopen],
    [true, "Approve", [], true, true, false, false],
  );
  // A risk this build has no words for still shows, under its key.
  assert.deepEqual(view.waiting[1].cards[0].risks, [RISK_LABEL.number_or_spec, "a_risk_added_later"]);

  const [activeCard, autoCard] = view.active;
  assert.equal(activeCard.decidedText, "Approved by you on 6 Nov 2026");
  assert.equal(autoCard.decidedText, "Went live automatically on 6 Nov 2026");
  assert.equal(autoCard.note, "Applied automatically: nothing risky found, and the second check passed.");
  assert.deepEqual([activeCard.approve.allowed, activeCard.approve.blockedBy, activeCard.canEdit, activeCard.canReject, activeCard.canRetire], [false, null, true, false, true]);
  const [rejectedCard, retiredCard] = view.setAside;
  assert.equal(rejectedCard.decidedText, "Rejected through Claude on 6 Nov 2026");
  assert.deepEqual([retiredCard.decidedText, retiredCard.note], ["Retired by you on 6 Nov 2026", "replaced by 00000000"]);
  assert.deepEqual([rejectedCard.canReopen, rejectedCard.canEdit, rejectedCard.approve.allowed, retiredCard.canReopen], [true, false, false, true]);

  assert.deepEqual(JSON.parse(JSON.stringify(view)), view, "plain data: it crosses to client components and to Claude as it is");
});

test("a product lesson names its product and links to where its facts are edited", () => {
  const view = buildLessonsView(
    input({
      lessons: [
        lesson({ sku: "solar-4g", seenCount: 3 }),
        lesson({ sku: "solar-kit" }),
        lesson({ sku: "old-kit" }),
        lesson({ sku: "gone-sku" }),
      ],
    }),
  );
  const [item, offer, archived, gone] = view.waiting[0].cards;
  assert.deepEqual([item.productName, item.productHref], ["მზის პანელიანი 4G კამერა", "/inventory/p-solar"]);
  assert.equal(item.saidText, "You said this 3 times, last on 5 Nov 2026");
  assert.equal(item.promptPlace, "under the facts of მზის პანელიანი 4G კამერა");
  assert.deepEqual([offer.productName, offer.productHref], ["Solar kit", "/offers/p-kit"], "an offer is edited on its own page");
  assert.deepEqual([archived.productName, archived.productHref, archived.approve.allowed], ["Old kit", null, true], "an archived offer has no page; the store still knows its sku");
  // The store refuses a sku the catalog lacks: the card says so instead of offering a button that fails.
  assert.deepEqual([gone.productName, gone.approve.allowed, gone.canEdit], ["gone-sku", false, true]);
  assert.match(gone.approve.blockedBy ?? "", /gone-sku.*not in the catalog.*Edit/);

  assert.deepEqual(view.productChoices, [
    { sku: "sd-64gb", label: "64GB card (sd-64gb), not active" },
    { sku: "solar-kit", label: "Solar kit (solar-kit)" },
    { sku: "solar-4g", label: "მზის პანელიანი 4G კამერა (solar-4g)" },
  ]);
  assert.deepEqual(view.limits, { question: MAX_QUESTION_CHARS, answer: MAX_ANSWER_CHARS });
});

// PT-8 of the review of 7 Nov: "(I fixed the source)" asserted a fix nothing verifies, and is false on the route where the model's conflict was not real.
const ANYWAY = { label: "Approve anyway", prompt: "What did you fix, or why is it not a real conflict?", minNoteChars: 5 };

test("a card that contradicts an FAQ or a product's facts can only be approved anyway, on a note, and says where to fix it", () => {
  const faq = lesson({ lane: "blocked", conflicts: [{ with: "faq", ref: "3", why: "The FAQ promises one year." }] });
  const faqGone = lesson({ lane: "blocked", conflicts: [{ with: "faq", ref: "2", why: "x" }] });
  const product = lesson({ lane: "blocked", sku: "solar-4g", conflicts: [{ with: "product", ref: "solar-4g", why: "The facts say 4 megapixels." }] });
  const productGone = lesson({ lane: "blocked", conflicts: [{ with: "product", ref: "old-kit", why: "x" }] });
  const cards = buildLessonsView(input({ lessons: [faq, faqGone, product, productGone] })).waiting[0].cards;

  for (const card of cards) {
    const name = card.conflicts[0].source;
    // Plain Approve is never offered; the override is, and so are Edit and Reject (not "Dismiss": there is something to judge).
    assert.deepEqual([card.approve.allowed, card.canEdit, card.canReject], [false, true, true], name);
    assert.deepEqual(card.approve.anyway, ANYWAY, name);
    assert.deepEqual(card.needsOverride, ANYWAY, name);
    assert.match(card.approve.blockedBy ?? "", /cannot be approved as it is: fix that at its source and approve anyway, or reject this card/);
    assert.equal(card.conflicts[0].settled, false);
    assert.equal(card.conflicts[0].replaceLessonId, null);
    assert.equal(card.conflicts[0].with, card.conflicts[0].source.startsWith("FAQ") ? "faq" : "product");
  }
  assert.match(cards[0].approve.blockedBy ?? "", /^It contradicts FAQ 3, so/);
  const [c1, c2, c3, c4] = cards.map((card) => card.conflicts[0]);
  assert.deepEqual([c1.source, c1.says, c1.why, c1.link], ["FAQ 3", "Q: გარანტია?\nA: ერთი წელი.", "The FAQ promises one year.", { href: "/settings", label: "Open Settings" }]);
  assert.match(c1.fix, /correct this FAQ in Settings.*then approve this card anyway\. If the FAQ is right, reject the card/);
  assert.deepEqual([c2.source, c2.says], ["FAQ 2", null]);
  // SURF-3: an FAQ is found by its number only on a card an older build stored, and a number that is not there proves nothing
  // (removing an earlier FAQ moves the rest), so the card no longer says "nothing is left to contradict".
  assert.match(c2.fix, /No FAQ is numbered 2 in Settings now.*numbered by their place.*approve this card anyway/);
  assert.doesNotMatch(c2.fix, /nothing is left to contradict/);
  assert.deepEqual(
    [c3.source, c3.says, c3.link],
    ["Product facts: მზის პანელიანი 4G კამერა", "Outdoor camera with a solar panel. 4 megapixels.", { href: "/inventory/p-solar", label: "Open the product" }],
  );
  assert.match(c3.fix, /correct the product's description.*then approve this card anyway/);
  assert.deepEqual([c4.source, c4.says, c4.link], ["Product facts: Old kit", null, null]);
  assert.match(c4.fix, /no longer offered.*Approve this card anyway if it is still right, or reject it/);
});

test("a card that contradicts a rule in the bot's code is dismissed, never approved: no note overrides a rule", () => {
  const rule = lesson({ lane: "blocked", conflicts: [{ with: "rule", ref: "cash_on_delivery", why: "The owner offered a bank transfer." }] });
  // An FAQ beside the rule does not make the card approvable.
  const both = lesson({
    lane: "blocked",
    conflicts: [
      { with: "faq", ref: "1", why: "a" },
      { with: "rule", ref: "cash_on_delivery", why: "b" },
    ],
  });
  // Nor do the owner's own instructions: they can be approved over, but the rule next to them cannot.
  const withOwn = lesson({
    lane: "blocked",
    conflicts: [
      { with: "rule", ref: OWNER_INSTRUCTIONS_RULE.id, why: "x" },
      { with: "rule", ref: "cash_on_delivery", why: "y" },
    ],
  });
  const withLesson = lesson({
    lane: "blocked",
    conflicts: [
      { with: "lesson", ref: "no-such-lesson", why: "c" },
      { with: "rule", ref: "cash_on_delivery", why: "d" },
    ],
  });
  const cards = buildLessonsView(input({ lessons: [rule, both, withOwn, withLesson] })).waiting[0].cards;

  for (const card of cards) {
    assert.deepEqual([card.approve.allowed, card.approve.anyway, card.needsOverride, card.canEdit, card.canReject], [false, null, null, false, true]);
    assert.match(card.approve.blockedBy ?? "", /A lesson cannot overrule a rule in the code: dismiss this card\.$/);
  }
  const c1 = cards[0].conflicts[0];
  assert.deepEqual([c1.source, c1.with, c1.link], ["A rule in the bot's code", "rule", null]);
  assert.equal(c1.says, CODE_RULES.find((r) => r.id === "cash_on_delivery")?.text);
  assert.match(c1.fix, /cannot overrule a rule in the bot's code, not even anyway.*Dismiss this card/);
  assert.match(cards[0].approve.blockedBy ?? "", /^It contradicts a rule in the bot's code\./);
  // The other sources on such a card say it can only be dismissed, instead of promising an approval.
  assert.match(cards[1].conflicts[0].fix, /correct this FAQ in Settings.*can only be dismissed/);
  assert.doesNotMatch(cards[1].conflicts[0].fix, /approve this card anyway/);
  const [own, rest] = cards[2].conflicts;
  assert.deepEqual([own.source, rest.source], ["Your own instructions to the bot in Settings", "A rule in the bot's code"]);
  assert.match(own.fix, /correct your instructions in Settings \(Chatbot, System prompt\)\. The card also contradicts a rule in the bot's code, so it can only be dismissed\./);
  assert.doesNotMatch(own.fix, /approve this card anyway/);
  assert.match(cards[2].approve.blockedBy ?? "", /^It contradicts your own instructions to the bot in Settings, a rule in the bot's code\. A lesson cannot overrule/);
  assert.match(cards[3].conflicts[0].fix, /^That lesson is not in use any more/);
});

test("a card that contradicts the owner's own instructions is approved anyway on a note, like an FAQ, and says where to fix it", () => {
  const OWN = { with: "rule", ref: OWNER_INSTRUCTIONS_RULE.id, why: "The prompt tells the bot to say a colleague will continue the conversation." } as const;
  const alone = lesson({ lane: "blocked", conflicts: [OWN] });
  const withFaq = lesson({ lane: "blocked", conflicts: [OWN, { with: "faq", ref: "3", why: "The FAQ promises one year." }] });
  const live = lesson({ status: "active", answer: "დიახ, ინგლისურად არის ინსტრუქცია.", decidedAt: at("2026-11-01T08:00:00Z"), decidedBy: "owner" });
  const withLesson = lesson({ lane: "blocked", conflicts: [OWN, { with: "lesson", ref: live.id, why: "It says English." }] });
  const view = buildLessonsView(input({ lessons: [alone, withFaq, withLesson, live] }));
  const [card, mixed, kept] = view.waiting[0].cards;

  // Plain Approve is never offered, nothing to replace settles it; the override is, with Edit and Reject (not "Dismiss": there is something to judge).
  for (const c of [card, mixed, kept]) {
    assert.deepEqual([c.approve.allowed, c.canEdit, c.canReject], [false, true, true], c.id);
    assert.deepEqual(c.approve.anyway, ANYWAY, c.id);
    assert.deepEqual(c.needsOverride, ANYWAY, c.id);
  }
  assert.equal(
    card.approve.blockedBy,
    "It contradicts your own instructions to the bot in Settings, so it cannot be approved as it is: fix that at its source and approve anyway, or reject this card.",
  );
  assert.match(mixed.approve.blockedBy ?? "", /^It contradicts your own instructions to the bot in Settings, FAQ 3, so it cannot be approved as it is/);

  const [c] = card.conflicts;
  assert.deepEqual(
    [c.source, c.with, c.says, c.why, c.settled, c.replaceLessonId, c.link],
    ["Your own instructions to the bot in Settings", "rule", null, OWN.why, false, null, { href: "/settings", label: "Open Settings" }],
  );
  assert.match(c.fix, /correct your instructions in Settings \(Chatbot, System prompt\) and then approve this card anyway\. If your instructions are right, reject the card\./);
  assert.doesNotMatch(c.fix, /dismissed/);

  // With a lesson in use beside them: replacing it would not help, so the page says approving anyway keeps it.
  assert.deepEqual(kept.approve.replaceLessonIds, [live.id]);
  assert.match(kept.conflicts[1].fix, /anyway keeps that lesson in use as well.*retire it first/);
});

test("a lesson approved over the owner's own instructions keeps them as a record, and can be edited in place", () => {
  const live = lesson({
    status: "active",
    decidedBy: "owner",
    decidedAt: at("2026-11-06T08:00:00Z"),
    decisionNote: "Approved over owner instructions: «I changed the line in Settings»",
    conflicts: [{ with: "rule", ref: OWNER_INSTRUCTIONS_RULE.id, why: "The prompt says a colleague will continue the conversation." }],
  });
  const [card] = buildLessonsView(input({ lessons: [live] })).active;
  assert.deepEqual(card.conflicts.map((c) => [c.source, c.fix, c.settled, c.replaceLessonId]), [["Your own instructions to the bot in Settings", "", true, null]]);
  assert.equal(card.note, "Approved over owner instructions: «I changed the line in Settings»");
  // Edit in place needs no note: the store does not judge a lesson in use again (for a code rule it still would).
  assert.deepEqual([card.approve.allowed, card.approve.anyway, card.needsOverride, card.canEdit, card.canRetire], [false, null, null, true, true]);
});

test("Approve anyway is not offered when the store would refuse it for another reason: the wording, the product, the budget", () => {
  const conflicts = [{ with: "faq" as const, ref: "3", why: "x" }];
  const priced = lesson({ lane: "blocked", conflicts, answer: "დაახლოებით 30-50 ლარი უჯდება." });
  const view = buildLessonsView(input({ lessons: [priced] }));
  const [card] = view.waiting[0].cards;
  // Edit is the way forward, and saving that edit will ask for the note.
  assert.deepEqual([card.approve.allowed, card.approve.anyway, card.canEdit, card.needsOverride], [false, null, true, ANYWAY]);
  assert.equal(card.approve.blockedBy, `Edit the wording first: ${AMOUNT_PROBLEM}.`);

  const gone = lesson({ lane: "blocked", sku: "gone-sku", conflicts });
  const [goneCard] = buildLessonsView(input({ lessons: [gone] })).waiting[0].cards;
  assert.deepEqual([goneCard.approve.anyway, goneCard.canEdit], [null, true]);
  assert.match(goneCard.approve.blockedBy ?? "", /gone-sku.*not in the catalog.*Edit/);

  // A full budget: an override frees nothing, so the card has to be shortened or another lesson retired.
  const fits = lesson({ lane: "blocked", conflicts });
  const exact = buildLessonsView(input({ lessons: [fits], budget: { used: 3_000 - lessonChars(fits), max: 3_000, count: 9 } })).waiting[0].cards[0];
  assert.deepEqual(exact.approve.anyway, ANYWAY, "exactly full is still within the budget");
  const full = buildLessonsView(input({ lessons: [fits], budget: { used: 3_000 - lessonChars(fits) + 1, max: 3_000, count: 9 } })).waiting[0].cards[0];
  assert.deepEqual([full.approve.anyway, full.canEdit], [null, true]);
  assert.match(full.approve.blockedBy ?? "", /lessons are full \(2,9\d\d of 3,000 characters\) and this one takes \d+\. Retire a lesson first/);
});

test("the buttons a card gets agree with the store's own judgement of its conflicts, for every mix of sources", () => {
  const live = lesson({ status: "active", answer: "დიახ, ინგლისურად არის ინსტრუქცია.", decidedAt: at("2026-11-01T08:00:00Z"), decidedBy: "owner" });
  const live2 = lesson({ status: "active", answer: "ინსტრუქცია არ მოყვება.", decidedAt: at("2026-11-02T08:00:00Z"), decidedBy: "owner" });
  const waiting = lesson({ lane: "needs_ok" });
  const retired = lesson({ status: "retired" });
  const world = [live, live2, waiting, retired];
  const FAQ = { with: "faq", ref: "1", why: "a" } as const;
  const PRODUCT = { with: "product", ref: "solar-4g", why: "b" } as const;
  const RULE = { with: "rule", ref: "cash_on_delivery", why: "c" } as const;
  // Filed as a rule too, but the owner writes it himself: the store treats it like an FAQ, and so must the buttons.
  const OWN = { with: "rule", ref: OWNER_INSTRUCTIONS_RULE.id, why: "f" } as const;
  const on = (lessonRow: LessonRow) => ({ with: "lesson", ref: lessonRow.id, why: "d" }) as const;
  const mixes: LessonRow["conflicts"][] = [
    [],
    [FAQ],
    [PRODUCT],
    [RULE],
    [OWN],
    [FAQ, RULE],
    [OWN, FAQ],
    [OWN, RULE],
    [RULE, OWN, FAQ],
    [on(live)],
    [on(live), on(live2)],
    [on(waiting)],
    [on(retired), { with: "lesson", ref: "no-such-lesson", why: "e" }],
    [on(live), FAQ],
    [on(live), RULE],
    [on(live), OWN],
    [OWN, on(live), on(live2)],
    [OWN, on(retired), on(waiting)],
    [PRODUCT, on(live), on(retired)],
    [PRODUCT, OWN, on(live), on(retired)],
  ];
  const activeLessonIds = new Set(world.filter((row) => row.status === "active").map((row) => row.id));

  for (const conflicts of mixes) {
    const card = lesson({ lane: conflicts.length === 0 ? "ready" : "blocked", conflicts });
    // A rule is named by its id: the owner's instructions and a rule of the code are both "rule", and are not the same case.
    const name = JSON.stringify(conflicts.map((c) => (c.with === "rule" ? c.ref : c.with)));
    const [shown] = buildLessonsView(input({ lessons: [card, ...world] })).waiting.flatMap((group) => group.cards.filter((c) => c.id === card.id));
    const judge = (over: Partial<Parameters<typeof judgeConflicts>[0]>) =>
      judgeConflicts({ conflicts, activeLessonIds, replaceIds: [], live: false, override: false, note: undefined, ...over });

    // Approve: what the store lets through with the replacement that button sends.
    assert.equal(shown.approve.allowed, judge({ replaceIds: shown.approve.replaceLessonIds }).ok, `Approve: ${name}`);
    // Approve anyway: offered where something is in the way and the store accepts an override on a note.
    const inTheWay = !judge({}).ok;
    assert.equal(shown.approve.anyway !== null, inTheWay && judge({ override: true, note: "a good reason" }).ok, `Approve anyway: ${name}`);
    // Saving an edit needs the note exactly when plain approval cannot work even with the replacement.
    assert.equal(shown.needsOverride !== null, !judge({ replaceIds: shown.approve.replaceLessonIds }).ok && judge({ override: true, note: "a good reason" }).ok, `needs note: ${name}`);
  }
});

test("a card that was decided keeps its conflicts as a record: nothing left to fix, and no replacement to offer", () => {
  const old = lesson({ status: "active", decidedAt: at("2026-11-01T08:00:00Z"), decidedBy: "owner" });
  const live = lesson({
    status: "active",
    decidedBy: "owner",
    decidedAt: at("2026-11-06T08:00:00Z"),
    decisionNote: "Approved over FAQ 3, lesson 00000000: «I corrected FAQ 3»",
    conflicts: [
      { with: "faq", ref: "3", why: "The FAQ promises one year." },
      { with: "lesson", ref: old.id, why: "Another answer." },
    ],
  });
  const rejected = lesson({ status: "rejected", conflicts: [{ with: "rule", ref: "cash_on_delivery", why: "x" }] });
  const view = buildLessonsView(input({ lessons: [old, live, rejected] }));
  const [liveCard] = view.active.filter((card) => card.id === live.id);
  assert.deepEqual(liveCard.conflicts.map((c) => [c.source, c.fix, c.settled, c.replaceLessonId]), [
    ["FAQ 3", "", true, null],
    ["Another lesson (the bot uses it)", "", true, null],
  ]);
  assert.equal(liveCard.conflicts[0].says, "Q: გარანტია?\nA: ერთი წელი.", "what it went against is still shown");
  assert.equal(liveCard.note, "Approved over FAQ 3, lesson 00000000: «I corrected FAQ 3»");
  // A lesson in use is edited in place without a note, whatever it once contradicted; a rule is not in that list.
  assert.deepEqual([liveCard.approve.allowed, liveCard.approve.anyway, liveCard.needsOverride, liveCard.canEdit, liveCard.canRetire], [false, null, null, true, true]);
  const [rejectedCard] = view.setAside;
  assert.deepEqual([rejectedCard.conflicts[0].fix, rejectedCard.conflicts[0].settled, rejectedCard.canReopen, rejectedCard.canEdit], ["", true, true, false]);
});

test("a card that contradicts another lesson: approving retires an active one, approving anyway keeps it, a waiting or dropped one does not block", () => {
  const live = lesson({ status: "active", answer: "დიახ, ინგლისურად არის ინსტრუქცია.", decidedAt: at("2026-11-01T08:00:00Z"), decidedBy: "owner" });
  const live2 = lesson({ status: "active", answer: "ინსტრუქცია არ მოყვება.", decidedAt: at("2026-11-02T08:00:00Z"), decidedBy: "owner" });
  const waiting = lesson({ lane: "needs_ok" });
  const dropped = lesson({ status: "retired" });
  const vsLive = lesson({ lane: "blocked", conflicts: [{ with: "lesson", ref: live.id, why: "It says English." }] });
  const vsTwo = lesson({
    lane: "blocked",
    conflicts: [
      { with: "lesson", ref: live.id, why: "a" },
      { with: "lesson", ref: live2.id, why: "b" },
    ],
  });
  const vsWaiting = lesson({ lane: "blocked", conflicts: [{ with: "lesson", ref: waiting.id, why: "c" }] });
  const vsDropped = lesson({
    lane: "blocked",
    conflicts: [
      { with: "lesson", ref: dropped.id, why: "d" },
      { with: "lesson", ref: "no-such-lesson", why: "e" },
    ],
  });
  const mixed = lesson({
    lane: "blocked",
    conflicts: [
      { with: "lesson", ref: live.id, why: "f" },
      { with: "faq", ref: "1", why: "g" },
    ],
  });
  const view = buildLessonsView(input({ lessons: [vsLive, vsTwo, vsWaiting, vsDropped, mixed, waiting, live, live2, dropped], budget: { used: 100, max: 3_000, count: 2 } }));
  const [a, b, c, d, e] = view.waiting.find((group) => group.lane === "blocked")!.cards;

  assert.deepEqual([a.approve.allowed, a.approve.label, a.approve.replaceLessonIds, a.canEdit], [true, "Approve and retire the old lesson", [live.id], true]);
  assert.deepEqual(
    [a.conflicts[0].source, a.conflicts[0].says, a.conflicts[0].replaceLessonId, a.conflicts[0].settled, a.conflicts[0].link],
    ["Another lesson (the bot uses it)", `Q: ${live.question}\nA: ${live.answer}`, live.id, false, { href: `#lesson-${live.id}`, label: "Show that lesson" }],
  );
  assert.match(a.conflicts[0].fix, /retires that lesson in the same step; approving it anyway keeps both/);
  // The same card, when both lessons are right (the model's conflict was not real): keep both, on a note.
  assert.deepEqual([a.approve.anyway, a.needsOverride], [ANYWAY, null], "plain approval is open, so saving an edit does not need the note");
  assert.deepEqual([b.approve.allowed, b.approve.label, b.approve.replaceLessonIds], [true, "Approve and retire the old lessons", [live.id, live2.id]]);
  assert.deepEqual(b.approve.anyway, ANYWAY);

  // Nothing is in the way of these: there is nothing to approve anyway.
  assert.deepEqual([c.approve.allowed, c.approve.label, c.approve.replaceLessonIds, c.conflicts[0].settled, c.approve.anyway], [true, "Approve", [], true, null]);
  assert.equal(c.conflicts[0].source, "Another lesson (waiting for you)");
  assert.match(c.conflicts[0].fix, /approve one of the two and reject the other/);

  assert.deepEqual([d.approve.allowed, d.approve.replaceLessonIds, d.approve.anyway], [true, [], null]);
  assert.deepEqual(
    d.conflicts.map((conflict) => [conflict.source, conflict.says === null, conflict.settled, conflict.link]),
    [
      ["Another lesson (retired)", false, true, null],
      ["Another lesson (no longer there)", true, true, null],
    ],
  );

  // An FAQ beside the lesson: replacing the lesson would not help, only the override does, and it keeps the lesson in use.
  assert.deepEqual([e.approve.allowed, e.canEdit, e.approve.replaceLessonIds, e.approve.anyway, e.needsOverride], [false, true, [live.id], ANYWAY, ANYWAY]);
  assert.match(e.approve.blockedBy ?? "", /^It contradicts FAQ 1, so it cannot be approved as it is/);
  assert.match(e.conflicts[0].fix, /anyway keeps that lesson in use as well.*retire it first/);
});

test("Approve is not offered when the store would refuse: a wording to edit first, or a full budget", () => {
  const priced = lesson({ lane: "needs_ok", answer: "დაახლოებით 30-50 ლარი უჯდება.", risks: ["price_in_text"] });
  const fits = lesson();
  const view = buildLessonsView(input({ lessons: [fits, priced], budget: { used: 3_000 - lessonChars(fits), max: 3_000, count: 9 } }));
  assert.equal(view.waiting[0].cards[0].approve.allowed, true, "exactly full is still within the budget");
  const pricedCard = view.waiting[1].cards[0];
  assert.deepEqual([pricedCard.approve.allowed, pricedCard.canEdit, pricedCard.promptLine], [false, true, null]);
  assert.equal(pricedCard.approve.blockedBy, `Edit the wording first: ${AMOUNT_PROBLEM}.`);
  assert.deepEqual(pricedCard.textProblems, [AMOUNT_PROBLEM]);

  const full = buildLessonsView(input({ lessons: [fits], budget: { used: 3_000 - lessonChars(fits) + 1, max: 3_000, count: 9 } })).waiting[0].cards[0];
  assert.deepEqual([full.approve.allowed, full.canEdit], [false, true], "it can still be shortened");
  assert.match(full.approve.blockedBy ?? "", /lessons are full \(2,9\d\d of 3,000 characters\) and this one takes \d+\. Retire a lesson first/);

  // The lesson it replaces gives its characters back.
  const old = lesson({ status: "active", answer: "ძველი პასუხი, რომელიც უკვე აღარ არის სწორი." });
  const swap = lesson({ lane: "blocked", conflicts: [{ with: "lesson", ref: old.id, why: "x" }] });
  const used = 3_000 - lessonChars(swap) + lessonChars(old);
  const swapped = buildLessonsView(input({ lessons: [swap, old], budget: { used, max: 3_000, count: 9 } })).waiting[0].cards[0];
  assert.equal(swapped.approve.allowed, true);

  // An active lesson whose wording no longer passes: the bot is not shown it, and the card can say so.
  const stale = buildLessonsView(input({ lessons: [lesson({ status: "active", answer: "დაგვირეკეთ 592 221 684" })] })).active[0];
  assert.deepEqual([stale.promptLine, stale.textProblems], [null, ["It has a phone number"]]);
});

test("the job's own note that a lesson could not go live is put in words", () => {
  const notes = buildLessonsView(
    input({
      lessons: [
        lesson({ decisionNote: "Not applied automatically: over_budget" }),
        lesson({ decisionNote: "Not applied automatically: the answer adds a detail the owner did not say" }),
        lesson({ decisionNote: "Not applied automatically: not_ready" }),
        // What the job writes on a ready card made from a reply older than 3 days (run.ts TOO_OLD_NOTE): said to the owner as it is.
        lesson({ decisionNote: "Not applied automatically: older than 3 days: check it" }),
        lesson({ decisionNote: "  " }),
      ],
    }),
  ).waiting[0].cards.map((card) => card.note);
  assert.deepEqual(notes, [
    "Not applied automatically: The bot's lessons are full: retire one first.",
    "Not applied automatically: the answer adds a detail the owner did not say",
    "Not applied automatically: not_ready",
    "Not applied automatically: older than 3 days: check it",
    null,
  ]);
});

test("what was not learned: every line that did not become a card, with why", () => {
  const earlier = lesson({ status: "rejected", question: "ინსტრუქცია ქართულ ენაზე მოყვება?" });
  const base = { scanId: "s1", conversationId: "t_7", turnAt: at("2026-11-05T10:05:00Z"), examinedAt: at("2026-11-05T10:40:00Z") };
  const items: ScanItemRow[] = [
    { ...base, action: "create", reason: "needs_ok", ownerQuote: "ბარათი მოყვება", lessonId: "x" },
    { ...base, action: "ignore", reason: "courtesy", ownerQuote: "მადლობა", note: "A thank-you." },
    { ...base, action: "known", reason: "known_faq", ownerQuote: "2-3 დღეში", note: "1" },
    { ...base, action: "known", reason: "known_product", ownerQuote: "მზის პანელი აქვს", note: "solar-4g" },
    { ...base, action: "known", reason: "known_bot", ownerQuote: "დიახ" },
    { ...base, action: "repeat", reason: "repeat", ownerQuote: "კი ქართულად არის", lessonId: earlier.id },
    { ...base, action: "repeat", reason: "repeat", ownerQuote: "კი", lessonId: "deleted" },
    { ...base, scanId: "s2", conversationId: "web:x y", action: "ignore", reason: "error", ownerQuote: "", note: "the model did not answer" },
    { ...base, action: "ignore", reason: "a_reason_added_later", ownerQuote: "…" },
  ];
  const rows = buildLessonsView(input({ scanItems: items, lessons: [earlier] })).notLearned;
  assert.deepEqual(
    rows.map((row) => [row.reason, row.detail]),
    [
      [NOT_LEARNED_LABEL.courtesy, "A thank-you."],
      [NOT_LEARNED_LABEL.known_faq, "FAQ 1"],
      [NOT_LEARNED_LABEL.known_product, "მზის პანელიანი 4G კამერა"],
      [NOT_LEARNED_LABEL.known_bot, null],
      [NOT_LEARNED_LABEL.repeat, "ინსტრუქცია ქართულ ენაზე მოყვება? (rejected)"],
      [NOT_LEARNED_LABEL.repeat, null],
      [NOT_LEARNED_LABEL.error, "the model did not answer"],
      ["a_reason_added_later", null],
    ],
  );
  assert.equal(rows[0].when, "5 Nov 2026, 14:05", "Tbilisi time of the owner's reply");
  assert.equal(rows[0].conversationHref, "/conversations/t_7");
  assert.equal(rows[6].conversationHref, "/conversations/web%3Ax%20y");
  assert.equal(new Set(rows.map((row) => row.key)).size, rows.length, "keys are unique within the list");
});

test("the budget meter", () => {
  assert.deepEqual(budgetView({ used: 0, max: 3_000, count: 0 }), { used: 0, max: 3_000, count: 0, text: "0 of 3,000 characters", percent: 0, tone: "ok" });
  assert.deepEqual([budgetView({ used: 2_399, max: 3_000, count: 9 }).tone, budgetView({ used: 2_400, max: 3_000, count: 9 }).tone], ["ok", "near"]);
  assert.deepEqual(budgetView({ used: 3_000, max: 3_000, count: 12 }), { used: 3_000, max: 3_000, count: 12, text: "3,000 of 3,000 characters", percent: 100, tone: "full" });
  // Lessons approved under a larger budget: the bar stops at its end.
  assert.deepEqual([budgetView({ used: 3_400, max: 3_000, count: 14 }).percent, budgetView({ used: 3_400, max: 3_000, count: 14 }).tone], [100, "full"]);
});

test("the switches' last change and the job's last run, as the page words them", () => {
  const view = buildLessonsView(input({ toggle: { enabled: true, autoApply: true, changedAt: "2026-11-06T10:05:00.000Z", changedBy: "mcp" } }));
  assert.equal(view.toggleChangedText, "Last changed through Claude on 6 Nov 2026, 14:05");
  assert.equal(buildLessonsView(input()).toggleChangedText, null);
  assert.equal(buildLessonsView(input({ toggle: { enabled: false, autoApply: false, changedAt: "not a date", changedBy: "owner" } })).toggleChangedText, null);

  const on = { enabled: true };
  const off = { enabled: false };
  const run = (over: Partial<NonNullable<LessonsViewInput["lastRun"]>> = {}) => ({
    status: "success",
    startedAt: at("2026-11-06T10:00:00Z"),
    errorMessage: null,
    rawLog: { sittings: 3, lessons: 1, activated: 0 },
    ...over,
  });
  const job = (args: Partial<Parameters<typeof learningJobView>[0]>) => learningJobView({ toggle: on, lastRun: null, runsHere: true, lessonsOff: false, ...args });

  assert.deepEqual(job({}), { text: "No run yet: the job looks every 15 minutes.", problems: [] });
  assert.deepEqual(job({ toggle: off }), { text: "Your replies have not been examined yet.", problems: [] });
  assert.deepEqual(job({ lastRun: run() }), { text: "Last run 6 Nov 2026, 14:00: 3 replies of yours read, 1 new card.", problems: [] });
  assert.equal(job({ lastRun: run({ rawLog: { sittings: 1, lessons: 2, activated: 1 } }) }).text, "Last run 6 Nov 2026, 14:00: 1 reply of yours read, 2 new cards, 1 of them live already.");
  assert.equal(job({ lastRun: run({ rawLog: { sittings: 0 } }) }).text, "Last run 6 Nov 2026, 14:00: nothing new of yours to read.");
  assert.equal(job({ lastRun: run({ rawLog: null }) }).text, "Last run 6 Nov 2026, 14:00: nothing new of yours to read.", "an unreadable log is not a crash");
  assert.equal(job({ lastRun: run({ status: "running" }) }).text, "Reading your replies now (started 6 Nov 2026, 14:00).");

  const capped = job({ lastRun: run({ errorMessage: "the learner spent $1.00 in 24 hours, at its $1 cap: 12 sittings wait" }) });
  assert.deepEqual(capped.problems, ["The last run stopped early: the learner spent $1.00 in 24 hours, at its $1 cap: 12 sittings wait."]);
  const failed = job({ lastRun: run({ status: "error", errorMessage: "Anthropic API: 529" }) });
  assert.deepEqual(failed, { text: "Last run: 6 Nov 2026, 14:00.", problems: ["The last run failed (6 Nov 2026, 14:00): Anthropic API: 529"] });

  // A server that does not run the job, and one with every lesson switched off, say so.
  assert.match(job({ runsHere: false }).problems[0], /does not run the job.*TNLU_BOT_LEARNING=1/);
  assert.deepEqual(job({ toggle: off, runsHere: false }).problems, [], "nothing to warn about while learning is off");
  assert.match(job({ lessonsOff: true }).problems[0], /BOT_LESSONS=0.*uses none of them/);
});

test("a refusal reads in words, not in codes", () => {
  assert.equal(
    reviewRefusalText({ code: "lint", message: "The text cannot be shown to customers: price, phone. Edit it and approve again.", details: { problems: ["price", "phone"] } }),
    `The text cannot be shown to customers: it has an amount: delete the number itself, not only the currency word; it has a phone number. Edit it and approve again.`,
  );
  const refusal = (...conflicts: { with: "faq" | "product" | "rule" | "lesson"; ref: string }[]) =>
    reviewRefusalText({ code: "conflicts", message: "the store's own sentence", details: { conflicts } });
  // A rule in the code has no way out: the sentence says so instead of offering one.
  assert.equal(
    refusal({ with: "faq", ref: "2" }, { with: "rule", ref: "cash_on_delivery" }, { with: "product", ref: "solar-4g" }, { with: "lesson", ref: "abc" }, { with: "lesson", ref: "def" }),
    "It contradicts FAQ 2, a rule in the bot's code, the facts of solar-4g, another lesson the bot uses. A lesson cannot overrule a rule in the code: reject this card.",
  );
  assert.equal(refusal({ with: "rule", ref: "cash_on_delivery" }), "It contradicts a rule in the bot's code. A lesson cannot overrule a rule in the code: reject this card.");
  // The owner's own instructions are a rule for the learner but not a rule of the code: the way out is offered, as for an FAQ.
  assert.equal(
    refusal({ with: "rule", ref: OWNER_INSTRUCTIONS_RULE.id }),
    "It still contradicts your own instructions to the bot in Settings. Fix that at its source and approve anyway with a note.",
  );
  assert.equal(
    refusal({ with: "rule", ref: OWNER_INSTRUCTIONS_RULE.id }, { with: "lesson", ref: "abc" }),
    "It still contradicts your own instructions to the bot in Settings, another lesson the bot uses. Fix that at its source and approve anyway with a note, or approve it as a replacement of the other lesson.",
  );
  // ... until a rule of the code is beside them: then there is none.
  assert.equal(
    refusal({ with: "rule", ref: OWNER_INSTRUCTIONS_RULE.id }, { with: "rule", ref: "cash_on_delivery" }),
    "It contradicts your own instructions to the bot in Settings, a rule in the bot's code. A lesson cannot overrule a rule in the code: reject this card.",
  );
  // Anything else: fix the source and approve anyway; the replacement is offered only where there is a lesson to replace.
  assert.equal(refusal({ with: "faq", ref: "2" }, { with: "product", ref: "solar-4g" }), "It still contradicts FAQ 2, the facts of solar-4g. Fix that at its source and approve anyway with a note.");
  assert.equal(
    refusal({ with: "faq", ref: "2" }, { with: "lesson", ref: "abc" }, { with: "lesson", ref: "def" }),
    "It still contradicts FAQ 2, another lesson the bot uses. Fix that at its source and approve anyway with a note, or approve it as a replacement of the other lesson.",
  );
  // The store's own sentence where it already says it all: a note that is too short, a rule named in an override.
  const short = "Approving over a conflict needs a note of at least 5 characters: say what you fixed, or why it is not a real conflict.";
  assert.equal(reviewRefusalText({ code: "invalid_edit", message: short, details: {} }), short);
  const budget = "The bot's lessons would total 3,100 characters; the limit is 3,000. Every one is sent with every reply: retire a lesson first.";
  assert.equal(reviewRefusalText({ code: "over_budget", message: budget, details: {} }), budget, "the store's own sentence when it is already one");
  assert.equal(reviewRefusalText({ code: "lint", message: "as the store said it" }), "as the store said it");
});

test("the names this file repeats are the learner's own", () => {
  assert.equal(LEARNING_SYNC_TYPE, BOT_LEARNING_SYNC_TYPE);
  for (const env of [{}, { TNLU_BOT_LEARNING: "1" }, { TNLU_BOT_LEARNING: "true" }, { TNLU_BOT_LEARNING: "0" }, { TNLU_CHAT_LABELS: "1" }]) {
    assert.equal(learningJobRunsHere(env), botLearningSchedulerEnabled(env), JSON.stringify(env));
  }
  assert.equal(LESSONS_HREF, "/lessons");
  // The note the page asks for is as long as the one the store insists on.
  assert.equal(OVERRIDE_NOTE_MIN_CHARS, MIN_OVERRIDE_NOTE_CHARS);
});

test("the page's 'lessons are switched off' banner reads BOT_LESSONS the way the store does, in every spelling", async () => {
  // SWITCH-2 of the review of 7 Nov: the store took only the character 0 and the page copied that test, so
  // `BOT_LESSONS=off` was honoured by neither; once the store reads every off spelling the page must too, or
  // it says the lessons are in use while none reach a customer (or the reverse).
  const OFF = ["0", "off", "OFF", "Off", "false", "FALSE", "no", "No", " off ", "0 ", " 0", "\toff\n"];
  const NOT_OFF = [undefined, "", "   ", "1", "on", "ON", "true", "yes", "maybe", "disabled", "2", "of"];
  for (const spelling of OFF) assert.equal(lessonsSwitchedOff({ BOT_LESSONS: spelling }), true, JSON.stringify(spelling));
  for (const spelling of NOT_OFF) assert.equal(lessonsSwitchedOff({ BOT_LESSONS: spelling }), false, JSON.stringify(spelling));
  assert.equal(lessonsSwitchedOff({}), false, "no variable at all: the lessons are in use");
  // Not the learning job's own switch, which is an opt-IN with another meaning.
  assert.equal(lessonsSwitchedOff({ TNLU_BOT_LEARNING: "0" }), false);
  assert.equal(lessonsSwitchedOff({ BOT_LESSONS: "1", TNLU_BOT_LEARNING: "0" }), false);

  // And it is the store's verdict, not a second opinion: the same environment, the real read.
  const keep = process.env.BOT_LESSONS;
  const realWarn = console.warn;
  console.warn = () => {};
  const one = { id: "a", question: "?", answer: "!", sku: null, decidedAt: null, createdAt: at("2026-11-07T10:00:00Z") };
  try {
    for (const spelling of [...OFF, ...NOT_OFF]) {
      if (spelling === undefined) delete process.env.BOT_LESSONS;
      else process.env.BOT_LESSONS = spelling;
      const storeSaysNone = (await listActiveLessonsForPrompt(async () => [one])).length === 0;
      assert.equal(lessonsSwitchedOff(process.env), storeSaysNone, JSON.stringify(spelling));
    }
  } finally {
    console.warn = realWarn;
    if (keep === undefined) delete process.env.BOT_LESSONS;
    else process.env.BOT_LESSONS = keep;
  }
});

test("what a card contradicts, in a sentence", () => {
  assert.deepEqual(
    (["faq", "product", "rule", "lesson"] as const).map((kind) => conflictSourceText({ with: kind, ref: "2" })),
    ["FAQ 2", "the facts of 2", "a rule in the bot's code", "another lesson the bot uses"],
  );
  // The owner's own instructions are not called a rule of the code, and every code rule still is.
  assert.equal(conflictSourceText({ with: "rule", ref: OWNER_INSTRUCTIONS_RULE.id }), "your own instructions to the bot in Settings");
  assert.deepEqual(CODE_RULES.map((rule) => conflictSourceText({ with: "rule", ref: rule.id })), CODE_RULES.map(() => "a rule in the bot's code"));
});

// ─── SURF-3 of the review of 7 Nov: an FAQ is named by its question, not by a place that drifts ──────────

const FAQ_LIST = [
  { n: 1, q: "მისამართი", a: "ონლაინ მაღაზია ვართ." },
  { n: 2, q: "მიწოდება", a: "მიწოდება 2-3 სამუშაო დღეში ხდება." },
  { n: 3, q: "გარანტია?", a: "ერთი წელი." },
];
const faqCard = (over: Partial<LessonRow["conflicts"][number]> = {}) =>
  lesson({ lane: "blocked", conflicts: [{ with: "faq", ref: "10", why: "The FAQ promises one year.", faqQuestion: "გარანტია?", seen: sourceFingerprint("ერთი წელი."), ...over }] });
const withFaqs = (faqs: typeof FAQ_LIST, lessons: LessonRow[]) => buildLessonsView(input({ lessons, knowledge: { ...input().knowledge, faqs } }));

test("a card's FAQ is found by its question wherever Settings has moved it to, and its current number is the one shown", () => {
  // Stored as FAQ 10 when the list was longer; removing earlier FAQs moved it to place 3. The place is no evidence of anything.
  const [card] = withFaqs(FAQ_LIST, [faqCard()]).waiting[0].cards;
  const [conflict] = card.conflicts;
  assert.deepEqual([conflict.source, conflict.says], ["FAQ 3", "Q: გარანტია?\nA: ერთი წელი."]);
  assert.match(conflict.fix, /correct this FAQ in Settings.*then approve this card anyway/);
  // Settings numbers nothing, so the sentence under the buttons names the FAQ by its question as well as its place.
  assert.match(card.approve.blockedBy ?? "", /^It contradicts FAQ 3 «გარანტია\?», so it cannot be approved as it is: fix that at its source/);
  // Another FAQ now sits at the stored place and is never mistaken for it.
  const shifted = withFaqs([{ n: 10, q: "მიწოდება", a: "სხვა ტექსტი." }, ...FAQ_LIST.slice(2).map((faq) => ({ ...faq, n: 4 }))], [faqCard()]).waiting[0].cards[0];
  assert.equal(shifted.conflicts[0].source, "FAQ 4");
  assert.ok(!shifted.conflicts[0].says?.includes("სხვა ტექსტი"));
});

test("wherever the page says 'FAQ 3' for a card made by this build it says which FAQ that is: the question, which Settings does show", () => {
  const view = (conflicts: LessonRow["conflicts"]) => withFaqs(FAQ_LIST, [lesson({ lane: "blocked", conflicts })]).waiting[0].cards[0];
  const asked = { with: "faq", ref: "10", why: "The FAQ promises one year.", faqQuestion: " გარანტია?  " } as const;
  const placeOnly = { with: "faq", ref: "3", why: "The FAQ promises one year." } as const;

  // A conflict that carries its question: the number as it is now AND the question, in the sentence that holds Approve back.
  const [named] = [view([asked])];
  assert.match(named.approve.blockedBy ?? "", /^It contradicts FAQ 3 «გარანტია\?», so it cannot be approved as it is: fix that at its source and approve anyway, or reject this card\.$/);
  // The heading and the text the card quotes are as they were: "FAQ 3" over the question and the answer.
  assert.deepEqual([named.conflicts[0].source, named.conflicts[0].says], ["FAQ 3", "Q: გარანტია?\nA: ერთი წელი."]);
  // The question shown is the live one, as Settings has it, not the stored spelling.
  const reworded = withFaqs([{ n: 1, q: "გარანტია?", a: "ერთი წელი." }], [lesson({ lane: "blocked", conflicts: [{ ...asked, faqQuestion: "  გარანტია?" }] })]).waiting[0].cards[0];
  assert.match(reworded.approve.blockedBy ?? "", /^It contradicts FAQ 1 «გარანტია\?», /);

  // Beside a rule of the code the sentence names it the same way and keeps its other words.
  const withRule = view([asked, { with: "rule", ref: "cash_on_delivery", why: "y" }]);
  assert.match(withRule.approve.blockedBy ?? "", /^It contradicts FAQ 3 «გარანტია\?», a rule in the bot's code\. A lesson cannot overrule a rule in the code: dismiss this card\.$/);
  // A card an older build stored has no question to show: its place alone, as before (Claude's tool reads the same sentence).
  assert.match(view([placeOnly]).approve.blockedBy ?? "", /^It contradicts FAQ 3, so it cannot be approved as it is/);
  // When no FAQ has the question any more the card already names it: nothing is added twice.
  const gone = withFaqs(FAQ_LIST.slice(0, 2), [lesson({ lane: "blocked", conflicts: [asked] })]).waiting[0].cards[0];
  assert.match(gone.approve.blockedBy ?? "", /^It contradicts The FAQ «გარანტია\?», so|^It contradicts the FAQ «გარანტია\?», so/);
  assert.doesNotMatch(gone.approve.blockedBy ?? "", /«გარანტია\?».*«გარანტია\?»/);
});

test("when no FAQ has that question any more the card says what is known, never that nothing is left to contradict", () => {
  for (const faqs of [FAQ_LIST.slice(0, 2), [...FAQ_LIST.slice(0, 2), { n: 3, q: "გარანტია რამდენი წელია?", a: "ერთი წელი." }]]) {
    const [card] = withFaqs(faqs, [faqCard({ ref: "3" })]).waiting[0].cards;
    const [conflict] = card.conflicts;
    assert.equal(conflict.says, null);
    assert.match(conflict.source, /^The FAQ «გარანტია\?»$/);
    assert.match(conflict.fix, /^No FAQ with the question «გარანტია\?» is in Settings now \(it was removed, or its question was reworded\)\./);
    assert.match(conflict.fix, /approve this card anyway/);
    assert.doesNotMatch(conflict.fix, /nothing is left to contradict/);
    assert.notEqual(card.approve.anyway, null, "the owner can still decide: the store holds the card back until he does");
  }
  // On a card the rule of the code holds back, the same fact without the way out it has not got.
  const withRule = lesson({
    lane: "blocked",
    conflicts: [
      { with: "faq", ref: "9", why: "x", faqQuestion: "გარანტია?" },
      { with: "rule", ref: "cash_on_delivery", why: "y" },
    ],
  });
  const [ruled] = withFaqs(FAQ_LIST.slice(0, 2), [withRule]).waiting[0].cards;
  assert.match(ruled.conflicts[0].fix, /^No FAQ with the question «გარანტია\?» is in Settings now.*can only be dismissed/);
});

// ─── STALE-1 / SURF-4: lessons add, the FAQ and the facts win, and a lesson whose source moved is flagged ──────

test("a card held back by an FAQ or the facts says which of the two the bot follows until the source is fixed; one held back by the instructions claims no precedence", () => {
  const faq = faqCard();
  const product = lesson({ lane: "blocked", sku: "solar-4g", conflicts: [{ with: "product", ref: "solar-4g", why: "x" }] });
  const own = lesson({ lane: "blocked", conflicts: [{ with: "rule", ref: OWNER_INSTRUCTIONS_RULE.id, why: "y" }] });
  const [a, b, c] = withFaqs(FAQ_LIST, [faq, product, own]).waiting[0].cards;
  assert.match(a.conflicts[0].fix, /If the FAQ is right, reject the card\. Until the FAQ says the same, the bot follows the FAQ where the two differ\./);
  assert.match(b.conflicts[0].fix, /If the facts are right, reject the card\. Until the facts say the same, the bot follows the facts where the two differ\./);
  // His own instructions: today's wording. Whether a lesson may win over them is the owner's question (his own example is a lesson that does:
  // the shop's number given where the prompt promises a colleague), so the page does not tell him which one the bot follows.
  assert.match(c.conflicts[0].fix, /correct your instructions in Settings \(Chatbot, System prompt\) and then approve this card anyway\. If your instructions are right, reject the card\.$/);
  assert.doesNotMatch(c.conflicts[0].fix, /follows/);
  // "Approve anyway" is for the case where the source now agrees (or the conflict was not real): it is still offered, and means that.
  for (const card of [a, b, c]) assert.deepEqual(card.approve.anyway, ANYWAY);
  assert.match(LESSON_LANE_HINT.blocked, /never override an FAQ or a product's facts: where they disagree, the bot follows the FAQ or the facts/);
  assert.doesNotMatch(LESSON_LANE_HINT.blocked, /follows[^.]*instructions/);
});

test("a lesson the bot uses that was approved over an FAQ says so on its conflict, and says when that FAQ was edited after the approval", () => {
  const seen = sourceFingerprint("ერთი წელი.");
  const live = (conflicts: LessonRow["conflicts"]) => lesson({ status: "active", decidedBy: "owner", decidedAt: at("2026-11-06T08:00:00Z"), conflicts });
  const same = live([{ with: "faq", ref: "3", why: "x", faqQuestion: "გარანტია?", seen }]);
  const edited = live([{ with: "faq", ref: "3", why: "x", faqQuestion: "გარანტია?", seen: sourceFingerprint("ორი წელი.") }]);
  const unknown = live([{ with: "faq", ref: "3", why: "x", faqQuestion: "გარანტია?" }]);
  const gone = live([{ with: "faq", ref: "3", why: "x", faqQuestion: "ბარათი მოყვება?", seen }]);
  const view = withFaqs(FAQ_LIST, [same, edited, unknown, gone]);
  const [cSame, cEdited, cUnknown, cGone] = view.active;

  // The record of what it went against stays as it was: nothing to do about it (fix is empty) ...
  for (const card of view.active) assert.deepEqual([card.conflicts[0].fix, card.conflicts[0].settled], ["", true]);
  // ... but it says what the bot does while the two differ.
  assert.match(cSame.conflicts[0].notice ?? "", /^Approved over this FAQ\. The bot follows the FAQ where the two differ\.$/);
  assert.equal(cSame.staleNote, null);
  // Edited since: flagged on the conflict and on the card.
  assert.match(cEdited.conflicts[0].notice ?? "", /^Approved over this FAQ\. The bot follows the FAQ where the two differ\. FAQ 3 was edited after you approved this lesson over it/);
  assert.match(cEdited.staleNote ?? "", /^FAQ 3 was edited after you approved this lesson over it: check that the lesson still agrees with it, or retire the lesson\.$/);
  // A lesson with no recorded fingerprint (made by an older build) cannot be checked, and is not accused.
  assert.equal(cUnknown.staleNote, null);
  // The FAQ is gone: not a change to flag, but the lesson now stands alone, and the notice says so.
  assert.equal(cGone.staleNote, null);
  assert.match(cGone.conflicts[0].notice ?? "", /is not in Settings any more.*stands alone/);
  assert.equal(view.staleCount, 1);
});

test("the same for a product's facts and for the owner's own instructions", () => {
  const live = (conflicts: LessonRow["conflicts"], sku: string | null = null) => lesson({ status: "active", sku, decidedBy: "owner", decidedAt: at("2026-11-06T08:00:00Z"), conflicts });
  const facts = "Outdoor camera with a solar panel. 4 megapixels.";
  const unchangedFacts = live([{ with: "product", ref: "solar-4g", why: "x", seen: sourceFingerprint(facts) }], "solar-4g");
  const editedFacts = live([{ with: "product", ref: "solar-4g", why: "x", seen: sourceFingerprint("Outdoor camera. The card is included.") }], "solar-4g");
  const instructions = "The owner's prompt, edited since.";
  const unchangedOwn = live([{ with: "rule", ref: OWNER_INSTRUCTIONS_RULE.id, why: "y", seen: sourceFingerprint(instructions) }]);
  const editedOwn = live([{ with: "rule", ref: OWNER_INSTRUCTIONS_RULE.id, why: "y", seen: sourceFingerprint("The owner's prompt, before.") }]);
  const view = buildLessonsView(input({ lessons: [unchangedFacts, editedFacts, unchangedOwn, editedOwn], knowledge: { ...input().knowledge, instructionsSeen: sourceFingerprint(instructions) } }));
  assert.deepEqual(view.active.map((card) => card.staleNote === null), [true, false, true, false]);
  assert.match(view.active[1]!.staleNote ?? "", /^Product facts: მზის პანელიანი 4G კამერა were edited after you approved this lesson over them: check that the lesson still agrees with them, or retire the lesson\.$/);
  assert.match(view.active[3]!.staleNote ?? "", /^Your own instructions to the bot in Settings were edited after you approved this lesson over them/);
  assert.match(view.active[0]!.conflicts[0].notice ?? "", /^Approved over the product's facts\. The bot follows the facts where the two differ\.$/);
  assert.equal(view.active[2]!.conflicts[0].notice, "Approved over your instructions.", "informational: it claims no precedence");
  assert.equal(view.staleCount, 2);
  // Without a known fingerprint of the instructions (the loader could not read them) nothing is claimed.
  const unknown = buildLessonsView(input({ lessons: [editedOwn] }));
  assert.equal(unknown.active[0]!.staleNote, null);
});

test("a waiting card is told when the FAQ it contradicts was edited after the card was made, and a rejected one says nothing", () => {
  const [stale] = withFaqs(FAQ_LIST.map((faq) => (faq.n === 3 ? { ...faq, a: "ორი წელი." } : faq)), [faqCard()]).waiting[0].cards;
  assert.match(stale.conflicts[0].notice ?? "", /^This FAQ was edited after this card was made: check whether it still contradicts it\.$/);
  assert.equal(stale.staleNote, null, "a waiting card is not a stale lesson");
  const [fresh] = withFaqs(FAQ_LIST, [faqCard()]).waiting[0].cards;
  assert.equal(fresh.conflicts[0].notice, null);
  const rejected = lesson({ status: "rejected", decidedAt: at("2026-11-06T08:00:00Z"), conflicts: [{ with: "faq", ref: "3", why: "x", faqQuestion: "გარანტია?", seen: sourceFingerprint("ძველი.") }] });
  const [shown] = withFaqs(FAQ_LIST, [rejected]).setAside;
  assert.deepEqual([shown.conflicts[0].notice, shown.staleNote], [null, null]);
});

// ─── LESSON-14: what the card says about a price and a gift ───────────────────────────────────────

test("the card says that a lesson is told to every customer while an order is booked at the catalog price, and what to delete", () => {
  assert.match(RISK_LABEL.price ?? "", /told to every customer, but an order is always booked at the catalog price/);
  assert.match(RISK_LABEL.discount_or_gift ?? "", /told to every customer, but an order cannot carry a free item/);
  assert.match(RISK_LABEL.price_in_text ?? "", /delete the number itself, not only the ₾ or ლარი/);
  assert.match(LESSON_LANE_HINT.needs_ok ?? "", /an order is always booked at the catalog price and cannot carry a free item/);
  assert.equal(RISK_LABEL.whole_shop_scope, "Filed for the whole shop: is it true of every product?");
});

// ─── MUT-10: the Home row counts what waits ───────────────────────────────────────────────────────

test("the To-do row's loader counts the waiting cards and the age of the oldest waiting one, not of every card ever made", async () => {
  const day = 86_400_000;
  const now = Date.now();
  const rows = [
    { status: "pending", lane: "ready", createdAt: new Date(now - 1 * day) },
    { status: "pending", lane: "blocked", createdAt: new Date(now - 3 * day) },
    { status: "active", lane: "ready", createdAt: new Date(now - 60 * day) },
    { status: "retired", lane: "blocked", createdAt: new Date(now - 120 * day) },
  ];
  const real = prisma.botLesson as unknown as { groupBy: unknown };
  const keep = real.groupBy;
  const asked: unknown[] = [];
  real.groupBy = async (args: { where?: { status?: string } }) => {
    asked.push(args.where);
    if (!args.where || Object.keys(args.where).some((key) => key !== "status") || typeof args.where.status !== "string") throw new Error("the stub reads only a plain status");
    const kept = rows.filter((row) => row.status === args.where!.status);
    return [...new Set(kept.map((row) => row.lane))].map((lane) => {
      const mine = kept.filter((row) => row.lane === lane);
      return { lane, _count: { _all: mine.length }, _min: { createdAt: new Date(Math.min(...mine.map((row) => row.createdAt.getTime()))) } };
    });
  };
  try {
    const waiting = await loadPendingLessons();
    assert.deepEqual(asked, [{ status: "pending" }]);
    assert.equal(waiting.count, 2);
    assert.equal(waiting.oldestAt?.getTime(), now - 3 * day);
  } finally {
    real.groupBy = keep;
  }
});

// ─── ENUM-1: a run in which some sittings failed says so ──────────────────────────────────────────

test("the job line says how many of the owner's replies could not be examined, when some could and some could not", () => {
  const run = (rawLog: unknown, errorMessage: string | null = null) =>
    learningJobView({ toggle: { enabled: true }, lastRun: { status: "success", startedAt: at("2026-11-06T12:00:00Z"), errorMessage, rawLog }, runsHere: true, lessonsOff: false });
  const partial = run({ sittings: 3, lessons: 1, activated: 0, failed: 2 });
  assert.deepEqual(partial.problems, ["2 of your replies could not be examined in the last run: they are tried again, three times in all."]);
  assert.match(partial.text, /3 replies of yours read, 1 new card/);
  assert.deepEqual(run({ sittings: 3, lessons: 1, activated: 0, failed: 1 }).problems, ["1 of your replies could not be examined in the last run: they are tried again, three times in all."]);
  assert.deepEqual(run({ sittings: 3, lessons: 1, activated: 0, failed: 0 }).problems, []);
  assert.deepEqual(run({ sittings: 3, lessons: 1, activated: 0 }).problems, [], "a log from before the count existed");
  // Every sitting failed: the run's own message says so, once.
  const none = run({ sittings: 0, lessons: 0, activated: 0, failed: 2 }, "none of the 2 sittings could be examined (the first: lessons: the reply did not match)");
  assert.deepEqual(none.problems, ["The last run stopped early: none of the 2 sittings could be examined (the first: lessons: the reply did not match)."]);
});
