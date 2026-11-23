import { test } from "node:test";
import assert from "node:assert/strict";
import { sourceFingerprint } from "../../src/lib/botLearning/core/fingerprint";
import { lessonChars } from "../../src/lib/botLearning/core/format";
import { LessonError, type LessonRow, type ReviewArgs, type ReviewResult, type ScanItemRow } from "../../src/lib/botLearning/store";
import type { BotLearningToggle } from "../../src/lib/botLearning/toggle";
import { buildLessonsView, promptLineOf, type LessonsViewInput } from "../../src/lib/dashboard/botLessons";
import {
  listBotLessons,
  planReview,
  reviewBotLesson,
  setBotLearning,
  type ReviewContext,
  type ReviewDeps,
  type ReviewToolArgs,
  type SetBotLearningDeps,
} from "./botLessonTools.js";

const at = (iso: string) => new Date(iso);
/** What a card says is wrong with an amount (LESSON-14 of the review of 7 Nov): the number itself, not only the currency word, has to go. */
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
    lastSeenAt: at("2026-11-05T08:00:00Z"),
    edited: false,
    decidedBy: null,
    decidedAt: null,
    decisionNote: null,
    createdAt: at("2026-11-05T09:00:00Z"),
    updatedAt: at("2026-11-05T09:00:00Z"),
    ...over,
  };
}

const NO_CONTEXT: ReviewContext = { replaced: new Map(), activeConflictIds: new Set(), productExists: true, budget: { used: 1_000, max: 3_000 } };
const context = (over: Partial<ReviewContext> = {}): ReviewContext => ({ ...NO_CONTEXT, ...over });
const args = (row: LessonRow, over: Partial<ReviewToolArgs> & Pick<ReviewToolArgs, "action">): ReviewToolArgs => ({ lessonId: row.id, ...over });

// ─── list_bot_lessons ────────────────────────────────────────────────────────────────────

function view(over: Partial<LessonsViewInput> = {}) {
  return buildLessonsView({
    lessons: [],
    scanItems: [],
    budget: { used: 0, max: 3_000, count: 0 },
    toggle: { enabled: true, autoApply: false, changedAt: "2026-11-06T10:05:00.000Z", changedBy: "owner" },
    products: [{ id: "p-solar", sku: "solar-4g", name: "Solar 4G camera", nameKa: "მზის პანელიანი 4G კამერა", isBundle: false, isActive: true, archived: false }],
    knowledge: { faqs: [{ n: 1, q: "მიწოდება?", a: "2-3 სამუშაო დღეში." }], rules: [], factsBySku: new Map() },
    lastRun: null,
    runsHere: true,
    lessonsOff: false,
    ...over,
  });
}

test("list_bot_lessons: waiting cards first by lane, then what the bot uses, then the rest; filters and counts", async () => {
  const ready = lesson({ sku: "solar-4g", seenCount: 2 });
  const needsOk = lesson({ lane: "needs_ok", risks: ["number_or_spec"], botSaid: "არ ვიცი" });
  const blocked = lesson({ lane: "blocked", conflicts: [{ with: "faq", ref: "1", why: "The FAQ says 2-3 working days." }] });
  const active = lesson({ status: "active", decidedBy: "owner", decidedAt: at("2026-11-05T10:00:00Z"), edited: true });
  const rejected = lesson({ status: "rejected", decidedBy: "mcp", decidedAt: at("2026-11-06T10:00:00Z") });
  const scanItems: ScanItemRow[] = [
    { scanId: "s1", conversationId: "t_7", turnAt: at("2026-11-05T10:05:00Z"), examinedAt: at("2026-11-05T10:40:00Z"), action: "ignore", reason: "courtesy", ownerQuote: "მადლობა" },
  ];
  const deps = { view: async () => view({ lessons: [ready, needsOk, blocked, active, rejected], scanItems, budget: { used: lessonChars(active), max: 3_000, count: 1 } }) };

  const all = await listBotLessons({}, deps);
  assert.deepEqual(all.lessons.map((l) => [l.id, l.status, "lane" in l ? l.lane : null]), [
    [ready.id, "pending", "ready"],
    [needsOk.id, "pending", "needs_ok"],
    [blocked.id, "pending", "blocked"],
    [active.id, "active", null],
    [rejected.id, "rejected", null],
  ]);
  assert.deepEqual(all.waiting, { total: 3, ready: 1, needsOk: 1, blocked: 1 });
  assert.deepEqual(all.inUse, { lessons: 1, budget: `${lessonChars(active)} of 3,000 characters` });
  assert.deepEqual([all.matching, all.shown], [5, 5]);
  assert.deepEqual(all.learning, {
    on: true,
    automaticLessons: false,
    lastChange: { by: "owner", at: "2026-11-06T10:05:00.000Z" },
    lastRun: "No run yet: the job looks every 15 minutes.",
  });
  assert.equal("notLearned" in all, false, "only when asked for");

  // The fields the page shows, in words.
  const [first, second, third, fourth, fifth] = all.lessons;
  assert.deepEqual(first, {
    id: ready.id,
    status: "pending",
    lane: "ready",
    question: ready.question,
    answer: ready.answer,
    product: { sku: "solar-4g", name: "მზის პანელიანი 4G კამერა" },
    kind: "Fact",
    customerWrote: ready.customerQuote,
    ownerWrote: ready.ownerQuote,
    botHadSaid: "The bot did not answer",
    timesOwnerSaidIt: 2,
    said: "You said this 2 times, last on 5 Nov 2026",
    canApprove: true,
    characters: lessonChars(ready),
    conversationId: "t_100",
  });
  assert.deepEqual([second.product, second.botHadSaid, second.whyItWaits], ["whole shop", "არ ვიცი", ["Has a number in it"]]);
  assert.equal(third.canApprove, false);
  assert.match(third.approveBlockedBy ?? "", /contradicts FAQ 1/);
  assert.deepEqual(third.contradicts?.map((c) => [c.what, c.says, c.why]), [["FAQ 1", "Q: მიწოდება?\nA: 2-3 სამუშაო დღეში.", "The FAQ says 2-3 working days."]]);
  assert.deepEqual([fourth.decided, fourth.rewordedByOwner, "canApprove" in fourth], ["Approved by you on 5 Nov 2026", true, false]);
  assert.equal(fifth.decided, "Rejected through Claude on 6 Nov 2026");

  assert.deepEqual((await listBotLessons({ status: "pending" }, deps)).lessons.map((l) => l.id), [ready.id, needsOk.id, blocked.id]);
  assert.deepEqual((await listBotLessons({ status: "active" }, deps)).lessons.map((l) => l.id), [active.id]);
  assert.deepEqual((await listBotLessons({ lane: "blocked" }, deps)).lessons.map((l) => l.id), [blocked.id]);
  assert.deepEqual((await listBotLessons({ lane: "ready", status: "active" }, deps)).lessons, [], "a lane lists waiting cards only");
  const limited = await listBotLessons({ limit: 2 }, deps);
  assert.deepEqual([limited.matching, limited.shown, limited.lessons.length], [5, 2, 2]);

  const withNotLearned = await listBotLessons({ status: "retired", notLearned: true }, deps);
  assert.deepEqual(withNotLearned.lessons, []);
  assert.deepEqual(withNotLearned.notLearned, [{ when: "5 Nov 2026, 14:05", ownerWrote: "მადლობა", why: "A greeting, thanks or a nudge", conversationId: "t_7" }]);
  assert.deepEqual(JSON.parse(JSON.stringify(all)), all, "plain JSON");
});

// ─── The plan behind a preview ───────────────────────────────────────────────────────────

test("approve: the prompt gains exactly the line the prompt's formatter writes, and the budget grows by the lesson", () => {
  const general = lesson();
  const plan = planReview(general, args(general, { action: "approve" }), NO_CONTEXT);
  assert.equal(plan.change, "waiting → the bot uses it");
  assert.deepEqual(plan.gains, [{ where: "after the FAQs, as an answer for the whole shop", line: promptLineOf(general) }]);
  assert.equal(plan.gains[0].line, `Q: ${general.question}\nA: ${general.answer}`);
  assert.deepEqual(plan.loses, []);
  assert.deepEqual(plan.budget, { usedNow: 1_000, usedAfter: 1_000 + lessonChars(general), max: 3_000 });
  assert.deepEqual([plan.wouldBeRefused, plan.already], [[], null]);
  // Nothing was edited, so the store gets no edit at all (a present `sku` key would re-file the lesson).
  assert.deepEqual(plan.review, { id: general.id, actor: "mcp", action: "approve" });

  const product = lesson({ sku: "solar-4g" });
  assert.deepEqual(planReview(product, args(product, { action: "approve" }), NO_CONTEXT).gains, [
    { where: "under the facts of solar-4g", line: `Q: ${product.question} A: ${product.answer}` },
  ]);
});

test("approve as the owner corrected it: the edit is read as the store will store it, and only the fields given are sent", () => {
  const row = lesson({ sku: "solar-4g" });
  const plan = planReview(row, args(row, { action: "approve", answer: "  დიახ,\n ქართულად   არის. ", sku: null, note: " owner said so " }), NO_CONTEXT);
  assert.deepEqual(plan.after, { question: row.question, answer: "დიახ, ქართულად არის.", sku: null });
  assert.deepEqual(plan.gains, [{ where: "after the FAQs, as an answer for the whole shop", line: `Q: ${row.question}\nA: დიახ, ქართულად არის.` }]);
  assert.equal(plan.budget.usedAfter, 1_000 + lessonChars(plan.after));
  assert.deepEqual(plan.review, { id: row.id, actor: "mcp", note: "owner said so", action: "approve", edit: { answer: "  დიახ,\n ქართულად   არის. ", sku: null } });
  assert.equal("question" in (plan.review?.edit ?? {}), false);

  // An empty sku means the whole shop, as in the store.
  assert.equal(planReview(row, args(row, { action: "approve", sku: "  " }), NO_CONTEXT).after.sku, null);
});

test("approve: everything the store would refuse is said in the preview", () => {
  const priced = lesson();
  const refusals = (row: LessonRow, over: Partial<ReviewToolArgs>, ctx: ReviewContext = NO_CONTEXT) => planReview(row, args(row, { action: "approve", ...over }), ctx).wouldBeRefused;

  assert.deepEqual(refusals(priced, { answer: "30-50 ლარი უჯდება, დაგვირეკეთ 592 221 684" }), [
    `The wording cannot be shown to customers: ${AMOUNT_PROBLEM}; It has a phone number.`,
  ]);
  assert.deepEqual(refusals(priced, { answer: "   " }), ["A lesson needs a question and an answer."]);
  assert.deepEqual(refusals(priced, { sku: "no-such" }, context({ productExists: false })), ['No product with sku "no-such".']);
  assert.deepEqual(refusals(priced, { replaceLessonIds: ["gone-1", priced.id] }), ["A lesson to replace does not exist: gone-1."], "its own id is not a replacement");

  const full = planReview(priced, args(priced, { action: "approve" }), context({ budget: { used: 3_000 - lessonChars(priced) + 1, max: 3_000 } }));
  assert.deepEqual(full.wouldBeRefused, ["The bot's lessons would total 3,001 of 3,000 characters: retire a lesson first, or shorten this one."]);
  assert.deepEqual(planReview(priced, args(priced, { action: "approve" }), context({ budget: { used: 3_000 - lessonChars(priced), max: 3_000 } })).wouldBeRefused, []);

  // An FAQ or a product's facts: the store never lets it through without an override, whatever is replaced.
  const vsFaq = lesson({ conflicts: [{ with: "faq", ref: "2", why: "x" }] });
  assert.deepEqual(refusals(vsFaq, {}), [
    "It still contradicts FAQ 2. Fix that at its source and approve anyway with a note. " +
      "To approve it anyway, pass override:true and a note of at least 5 characters saying what the owner fixed or why it is not a real conflict.",
  ]);
  // A rule in the code: no way out is offered, because there is none.
  const vsRule = lesson({
    conflicts: [
      { with: "faq", ref: "2", why: "x" },
      { with: "rule", ref: "cash_on_delivery", why: "y" },
    ],
  });
  assert.deepEqual(refusals(vsRule, {}), ["It contradicts FAQ 2, a rule in the bot's code. A lesson cannot overrule a rule in the code: reject this card."]);

  const rejected = lesson({ status: "rejected" });
  const again = planReview(rejected, args(rejected, { action: "approve" }), NO_CONTEXT);
  assert.deepEqual([again.wouldBeRefused, again.gains], [["A rejected lesson has to be reopened before it can be approved."], []]);
});

test("approve a card that contradicts a lesson the bot uses: it needs the replacement, which gives its characters back", () => {
  const old = lesson({ status: "active", answer: "დიახ, ინგლისურად არის ინსტრუქცია.", sku: "solar-4g" });
  const dropped = lesson({ status: "retired" });
  const card = lesson({
    conflicts: [
      { with: "lesson", ref: old.id, why: "It says English." },
      { with: "lesson", ref: dropped.id, why: "No longer in use." },
    ],
  });
  const ctx = context({ activeConflictIds: new Set([old.id]), replaced: new Map([[old.id, old]]) });

  const without = planReview(card, args(card, { action: "approve" }), ctx);
  assert.deepEqual(without.wouldBeRefused, [
    `It contradicts a lesson the bot uses: pass replaceLessonIds ["${old.id}"] to retire it in the same step, or reject this one. ` +
      "To keep both instead, pass override:true and a note of at least 5 characters saying what the owner fixed or why it is not a real conflict.",
  ]);

  const replacing = planReview(card, args(card, { action: "approve", replaceLessonIds: [old.id, old.id] }), ctx);
  assert.deepEqual(replacing.wouldBeRefused, []);
  assert.deepEqual(replacing.loses, [{ where: "under the facts of solar-4g", line: `Q: ${old.question} A: ${old.answer}` }]);
  assert.equal(replacing.budget.usedAfter, 1_000 - lessonChars(old) + lessonChars(card));
  assert.deepEqual(replacing.review, { id: card.id, actor: "mcp", action: "approve", replaceLessonIds: [old.id] });

  // A replaced card that is only waiting is retired too, but it was never in the prompt.
  const waiting = lesson();
  const other = planReview(card, args(card, { action: "approve", replaceLessonIds: [old.id, waiting.id] }), context({ activeConflictIds: new Set([old.id]), replaced: new Map([[old.id, old], [waiting.id, waiting]]) }));
  assert.equal(other.loses.length, 1);
  assert.equal(other.budget.usedAfter, 1_000 - lessonChars(old) + lessonChars(card));
});

test("approve with override: an FAQ or a product's facts are gone through on a note, and the preview says what over", () => {
  const card = lesson({
    sku: "solar-4g",
    conflicts: [
      { with: "faq", ref: "2", why: "Other delivery days." },
      { with: "product", ref: "solar-4g", why: "4 megapixels, not 6." },
    ],
  });
  const plan = planReview(card, args(card, { action: "approve", override: true, note: " I corrected FAQ 2 and the product " }), NO_CONTEXT);
  assert.deepEqual(plan.wouldBeRefused, []);
  assert.deepEqual(plan.overrides, card.conflicts);
  assert.deepEqual(plan.gains, [{ where: "under the facts of solar-4g", line: `Q: ${card.question} A: ${card.answer}` }]);
  assert.deepEqual(plan.budget, { usedNow: 1_000, usedAfter: 1_000 + lessonChars(card), max: 3_000 });
  // The store is asked with the override and the note, trimmed; nothing else.
  assert.deepEqual(plan.review, { id: card.id, actor: "mcp", note: "I corrected FAQ 2 and the product", action: "approve", override: true });

  // Without the override nothing changes: a note alone does not approve it.
  assert.equal(planReview(card, args(card, { action: "approve", note: "I corrected FAQ 2" }), NO_CONTEXT).wouldBeRefused.length, 1);

  // The note is required, and long enough, as in the store.
  for (const note of [undefined, "  ", "fix"]) {
    const bare = planReview(card, args(card, { action: "approve", override: true, ...(note !== undefined ? { note } : {}) }), NO_CONTEXT);
    assert.deepEqual(bare.wouldBeRefused, ["Approving over a conflict needs a note of at least 5 characters: say what you fixed, or why it is not a real conflict."], JSON.stringify(note));
    assert.deepEqual(bare.overrides, []);
  }
  // It still has to pass the wording and the budget.
  const priced = planReview(card, args(card, { action: "approve", override: true, note: "fixed it", answer: "30-50 ლარი უჯდება" }), NO_CONTEXT);
  assert.deepEqual(priced.wouldBeRefused, [`The wording cannot be shown to customers: ${AMOUNT_PROBLEM}.`]);
  const full = planReview(card, args(card, { action: "approve", override: true, note: "fixed it" }), context({ budget: { used: 3_000 - lessonChars(card) + 1, max: 3_000 } }));
  assert.match(full.wouldBeRefused[0], /would total 3,001 of 3,000 characters/);
});

test("approve with override never goes through a rule in the code, and keeps a lesson in use that it contradicts", () => {
  const rule = lesson({
    conflicts: [
      { with: "faq", ref: "2", why: "x" },
      { with: "rule", ref: "cash_on_delivery", why: "The owner offered a transfer." },
    ],
  });
  const refused = planReview(rule, args(rule, { action: "approve", override: true, note: "I know what I am doing" }), NO_CONTEXT);
  assert.deepEqual(refused.wouldBeRefused, [
    "A lesson cannot overrule a rule in the bot's code (cash_on_delivery): the learner never changes what the code decides. Reject this card.",
  ]);
  assert.deepEqual(refused.overrides, [], "nothing is gone through: the card is refused as a whole");

  const old = lesson({ status: "active", answer: "დიახ, ინგლისურად არის ინსტრუქცია." });
  const card = lesson({ conflicts: [{ with: "lesson", ref: old.id, why: "It says English." }] });
  const ctx = context({ activeConflictIds: new Set([old.id]), replaced: new Map([[old.id, old]]) });
  const both = planReview(card, args(card, { action: "approve", override: true, note: "not the same case" }), ctx);
  assert.deepEqual(both.wouldBeRefused, []);
  assert.deepEqual(both.overrides, card.conflicts);
  // Nothing is retired: the old lesson stays in the prompt, and the budget grows by the new one.
  assert.deepEqual([both.loses, both.budget.usedAfter], [[], 1_000 + lessonChars(card)]);
  assert.deepEqual(both.review, { id: card.id, actor: "mcp", note: "not the same case", action: "approve", override: true });
});

/** A conflict with the owner's own prompt, as stored (the id is the learner's own, core/prompt.ts OWNER_INSTRUCTIONS_RULE). */
const OWN = { with: "rule", ref: "owner_instructions", why: "The prompt tells the bot to say a colleague will continue the conversation." } as const;

test("the owner's own instructions are not a rule of the code: the preview offers the override, and an override with a note goes through", () => {
  const card = lesson({ lane: "blocked", conflicts: [OWN] });
  const anyway =
    "To approve it anyway, pass override:true and a note of at least 5 characters saying what the owner fixed or why it is not a real conflict.";

  // Plain: refused, and told the way out (unlike a rule of the code).
  const plain = planReview(card, args(card, { action: "approve" }), NO_CONTEXT);
  assert.deepEqual(plain.wouldBeRefused, [
    `It still contradicts your own instructions to the bot in Settings. Fix that at its source and approve anyway with a note. ${anyway}`,
  ]);
  assert.deepEqual(plain.overrides, []);
  // A note alone does not approve it.
  assert.equal(planReview(card, args(card, { action: "approve", note: "I changed my instructions" }), NO_CONTEXT).wouldBeRefused.length, 1);

  // With the override and a note of five characters: nothing in the way, and the preview says what it goes over.
  const through = planReview(card, args(card, { action: "approve", override: true, note: "fixed" }), NO_CONTEXT);
  assert.deepEqual(through.wouldBeRefused, []);
  assert.deepEqual(through.overrides, [OWN]);
  assert.deepEqual(through.review, { id: card.id, actor: "mcp", note: "fixed", action: "approve", override: true });
  assert.deepEqual(through.gains, [{ where: "after the FAQs, as an answer for the whole shop", line: promptLineOf(card) }]);

  // Four characters is refused, with the store's own sentence.
  const short = planReview(card, args(card, { action: "approve", override: true, note: "four" }), NO_CONTEXT);
  assert.deepEqual(short.wouldBeRefused, ["Approving over a conflict needs a note of at least 5 characters: say what you fixed, or why it is not a real conflict."]);
  assert.deepEqual(short.overrides, []);

  // Beside a lesson the bot uses: replacing does not settle the instructions, and the way out is the override, which keeps both.
  const old = lesson({ status: "active", answer: "დიახ, ინგლისურად არის ინსტრუქცია." });
  const both = lesson({ lane: "blocked", conflicts: [OWN, { with: "lesson", ref: old.id, why: "It says English." }] });
  const ctx = context({ activeConflictIds: new Set([old.id]), replaced: new Map([[old.id, old]]) });
  const replacing = planReview(both, args(both, { action: "approve", replaceLessonIds: [old.id] }), ctx);
  assert.deepEqual(replacing.wouldBeRefused, [
    `It still contradicts your own instructions to the bot in Settings. Fix that at its source and approve anyway with a note. ${anyway}`,
  ]);
  const keeping = planReview(both, args(both, { action: "approve", override: true, note: "fixed" }), ctx);
  assert.deepEqual([keeping.wouldBeRefused, keeping.overrides, keeping.loses], [[], both.conflicts, []]);
});

test("a rule of the code beside the owner's instructions still has no way out, override or not, and names no way out", () => {
  const card = lesson({
    lane: "blocked",
    conflicts: [OWN, { with: "rule", ref: "cash_on_delivery", why: "The owner offered a transfer." }],
  });
  const plain = planReview(card, args(card, { action: "approve" }), NO_CONTEXT);
  assert.deepEqual(plain.wouldBeRefused, [
    "It contradicts your own instructions to the bot in Settings, a rule in the bot's code. A lesson cannot overrule a rule in the code: reject this card.",
  ]);
  const forced = planReview(card, args(card, { action: "approve", override: true, note: "I changed both of them" }), NO_CONTEXT);
  assert.deepEqual(forced.wouldBeRefused, [
    "A lesson cannot overrule a rule in the bot's code (cash_on_delivery): the learner never changes what the code decides. Reject this card.",
  ]);
  assert.deepEqual(forced.overrides, [], "nothing is gone through: the card is refused as a whole");
});

test("review_bot_lesson over the owner's instructions: the preview names them and warns; confirm hands the override and the note to the store", async () => {
  const card = lesson({ lane: "blocked", conflicts: [OWN] });
  const store = fakeStore([card]);

  const bare = await reviewBotLesson({ lessonId: card.id, action: "approve" }, store.deps);
  assert.equal("overrides" in bare, false);
  assert.match(("wouldBeRefused" in bare ? (bare.wouldBeRefused ?? []) : [])[0] ?? "", /your own instructions to the bot in Settings.*pass override:true and a note of at least 5 characters/);

  const preview = await reviewBotLesson({ lessonId: card.id, action: "approve", override: true, note: "I changed the line in Settings" }, store.deps);
  assert.equal(preview.applied, false);
  assert.equal("wouldBeRefused" in preview, false);
  assert.deepEqual("overrides" in preview ? preview.overrides : null, [{ what: "your own instructions to the bot in Settings", why: OWN.why }]);
  assert.match("note" in preview ? preview.note : "", /^PREVIEW ONLY: .*confirm only if the owner has fixed that source/);
  assert.deepEqual(store.reviews, []);

  const done = await reviewBotLesson({ lessonId: card.id, action: "approve", override: true, note: "I changed the line in Settings", confirm: true }, store.deps);
  assert.deepEqual(store.reviews, [{ id: card.id, actor: "mcp", note: "I changed the line in Settings", action: "approve", override: true }]);
  assert.equal(done.applied, true);
});

test("list_bot_lessons: a card that contradicts the owner's instructions can be approved anyway, a rule of the code cannot", async () => {
  const own = lesson({ lane: "blocked", conflicts: [OWN] });
  const rule = lesson({ lane: "blocked", conflicts: [{ with: "rule", ref: "cash_on_delivery", why: "x" }] });
  const listed = await listBotLessons({}, { view: async () => view({ lessons: [own, rule] }) });
  const byId = new Map(listed.lessons.map((l) => [l.id, l]));
  assert.deepEqual([byId.get(own.id)?.canApprove, byId.get(own.id)?.canApproveAnyway], [false, true]);
  assert.match(byId.get(own.id)?.approveBlockedBy ?? "", /^It contradicts your own instructions to the bot in Settings, so it cannot be approved as it is/);
  assert.deepEqual(byId.get(own.id)?.contradicts?.map((c) => [c.what, c.says]), [["Your own instructions to the bot in Settings", null]]);
  assert.match(byId.get(own.id)?.contradicts?.[0].toDo ?? "", /correct your instructions in Settings.*then approve this card anyway/);
  assert.deepEqual([byId.get(rule.id)?.canApprove, byId.get(rule.id)?.canApproveAnyway], [false, undefined]);
});

test("a lesson approved over a conflict can be edited in place without the override again", () => {
  const live = lesson({
    status: "active",
    decidedAt: at("2026-11-05T10:00:00Z"),
    decisionNote: "Approved over FAQ 2: «I corrected it»",
    conflicts: [{ with: "faq", ref: "2", why: "x" }],
  });
  const plan = planReview(live, args(live, { action: "edit", answer: "დიახ, ქართულად არის." }), NO_CONTEXT);
  assert.deepEqual([plan.wouldBeRefused, plan.overrides], [[], []]);
  assert.deepEqual(plan.review, { id: live.id, actor: "mcp", action: "approve", edit: { answer: "დიახ, ქართულად არის." } });
});

test("edit rewords a lesson the bot uses, in place; it can never make a waiting card live", () => {
  const live = lesson({ status: "active", decidedAt: at("2026-11-05T10:00:00Z") });
  const plan = planReview(live, args(live, { action: "edit", answer: "დიახ, ქართულად არის." }), NO_CONTEXT);
  assert.equal(plan.change, "the bot uses it → the bot uses it, reworded");
  assert.deepEqual(plan.loses, [{ where: "after the FAQs, as an answer for the whole shop", line: promptLineOf(live) }]);
  assert.deepEqual(plan.gains.map((g) => g.line), [`Q: ${live.question}\nA: დიახ, ქართულად არის.`]);
  assert.equal(plan.budget.usedAfter, 1_000 - lessonChars(live) + lessonChars(plan.after));
  assert.deepEqual(plan.review, { id: live.id, actor: "mcp", action: "approve", edit: { answer: "დიახ, ქართულად არის." } });

  assert.deepEqual(planReview(live, args(live, { action: "edit" }), NO_CONTEXT).wouldBeRefused, ["edit needs the new question, answer or sku."]);
  assert.equal(planReview(live, args(live, { action: "edit" }), NO_CONTEXT).review, null);

  const waiting = lesson();
  const refused = planReview(waiting, args(waiting, { action: "edit", answer: "დიახ, ქართულად არის." }), NO_CONTEXT);
  assert.match(refused.wouldBeRefused[0], /still waiting.*approve it with the new wording instead/);
  assert.equal(refused.review, null, "the store would approve it: the tool must not ask");
  assert.deepEqual([refused.gains, refused.loses], [[], []]);
  const retired = lesson({ status: "retired" });
  assert.deepEqual(planReview(retired, args(retired, { action: "edit", answer: "ა" }), NO_CONTEXT).wouldBeRefused, [
    "A retired lesson is not in use: reopen it, then approve it with the new wording.",
  ]);

  // Approving what the bot already uses, unchanged, changes nothing.
  const same = planReview(live, args(live, { action: "approve" }), NO_CONTEXT);
  assert.deepEqual([same.already, same.gains, same.loses, same.budget.usedAfter], ["The bot already uses this lesson with this wording.", [], [], 1_000]);
});

test("reject, retire, reopen: what each changes, what is already so, what cannot be done", () => {
  const waiting = lesson();
  const live = lesson({ status: "active" });
  const rejected = lesson({ status: "rejected" });
  const retired = lesson({ status: "retired" });
  const plan = (row: LessonRow, action: ReviewToolArgs["action"]) => planReview(row, args(row, { action }), NO_CONTEXT);

  const reject = plan(waiting, "reject");
  assert.deepEqual([reject.change, reject.gains, reject.loses, reject.budget.usedAfter, reject.wouldBeRefused], ["waiting → rejected", [], [], 1_000, []]);
  assert.deepEqual(reject.review, { id: waiting.id, actor: "mcp", action: "reject" });
  assert.deepEqual(plan(live, "reject").wouldBeRefused, ["Only a waiting lesson can be rejected; retire one the bot uses."]);
  assert.equal(plan(rejected, "reject").already, "This lesson is already rejected.");

  const retire = plan(live, "retire");
  assert.deepEqual([retire.change, retire.loses, retire.budget.usedAfter], ["the bot uses it → retired", [{ where: "after the FAQs, as an answer for the whole shop", line: promptLineOf(live) }], 1_000 - lessonChars(live)]);
  assert.deepEqual(plan(waiting, "retire").wouldBeRefused, ["Only a lesson the bot uses can be retired."]);
  assert.equal(plan(retired, "retire").already, "This lesson is already retired.");

  for (const row of [rejected, retired]) {
    const reopen = plan(row, "reopen");
    assert.deepEqual([reopen.change.endsWith("→ waiting"), reopen.gains, reopen.loses, reopen.wouldBeRefused], [true, [], [], []]);
  }
  assert.equal(plan(waiting, "reopen").already, "This lesson is already waiting.");
  assert.deepEqual(plan(live, "reopen").wouldBeRefused, ["Only a rejected or retired lesson can be reopened."]);
});

// ─── review_bot_lesson ───────────────────────────────────────────────────────────────────

/** The store in memory: just enough to see what the tool asked of it. */
function fakeStore(rows: LessonRow[], opts: { used?: number; products?: string[]; refuse?: LessonError } = {}) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const reviews: ReviewArgs[] = [];
  const deps: ReviewDeps = {
    getLesson: async (id) => byId.get(id) ?? null,
    budget: async () => ({ used: opts.used ?? 1_000, max: 3_000 }),
    productExists: async (sku) => (opts.products ?? ["solar-4g"]).includes(sku),
    review: async (review): Promise<ReviewResult> => {
      reviews.push(review);
      if (opts.refuse) throw opts.refuse;
      const row = byId.get(review.id)!;
      const to = { approve: "active", reject: "rejected", retire: "retired", reopen: "pending" }[review.action] as LessonRow["status"];
      // As the store: asking for the state a lesson is already in writes nothing.
      if (row.status === to && !review.edit && !review.replaceLessonIds) return { lesson: row, changed: false, budget: { used: 1_000, max: 3_000 } };
      const saved: LessonRow = { ...row, status: to, answer: review.edit?.answer?.trim() ?? row.answer, updatedAt: at("2026-11-06T12:00:00Z"), decidedBy: review.actor };
      byId.set(row.id, saved);
      return { lesson: saved, changed: true, budget: { used: 1_000 + (to === "active" ? lessonChars(saved) : 0), max: 3_000 } };
    },
  };
  return { deps, reviews };
}

test("without confirm: a preview with the exact prompt line and the budget, and the store is not asked", async () => {
  const row = lesson({ sku: "solar-4g" });
  const store = fakeStore([row]);
  const preview = await reviewBotLesson({ lessonId: row.id, action: "approve" }, store.deps);
  assert.deepEqual(preview, {
    applied: false,
    action: "approve",
    lessonId: row.id,
    change: "waiting → the bot uses it",
    lesson: { question: row.question, answer: row.answer, product: "solar-4g" },
    prompt: { gains: [{ where: "under the facts of solar-4g", line: `Q: ${row.question} A: ${row.answer}` }] },
    budget: { usedNow: 1_000, usedAfter: 1_000 + lessonChars(row), max: 3_000, after: `${(1_000 + lessonChars(row)).toLocaleString("en-US")} of 3,000 characters` },
    note: "PREVIEW ONLY: nothing changed. Show the owner what would happen, and call again with confirm:true only after he approves.",
  });
  assert.deepEqual(store.reviews, []);

  // A product the catalog lacks, found before the owner is asked to confirm.
  const refused = await reviewBotLesson({ lessonId: row.id, action: "approve", sku: "wifi-9", confirm: false }, store.deps);
  if (refused.applied) return assert.fail("a preview applied");
  assert.deepEqual("wouldBeRefused" in refused ? refused.wouldBeRefused : null, ['No product with sku "wifi-9".']);
  const reject = await reviewBotLesson({ lessonId: row.id, action: "reject" }, store.deps);
  assert.deepEqual(reject.prompt, { unchanged: "The bot's prompt does not change." });
  assert.deepEqual(store.reviews, []);
});

test("with confirm: the store decides, and applied is true only when it wrote", async () => {
  const row = lesson();
  const store = fakeStore([row]);
  const done = await reviewBotLesson({ lessonId: ` ${row.id} `, action: "approve", answer: "დიახ, ქართულად არის.", confirm: true }, store.deps);
  assert.deepEqual(store.reviews, [{ id: row.id, actor: "mcp", action: "approve", edit: { answer: "დიახ, ქართულად არის." } }]);
  assert.deepEqual(done, {
    applied: true,
    action: "approve",
    lessonId: row.id,
    change: "waiting → the bot uses it",
    lesson: { question: row.question, answer: "დიახ, ქართულად არის.", product: "whole shop", status: "active" },
    prompt: { gains: [{ where: "after the FAQs, as an answer for the whole shop", line: `Q: ${row.question}\nA: დიახ, ქართულად არის.` }] },
    budget: { used: 1_000 + lessonChars({ question: row.question, answer: "დიახ, ქართულად არის." }), max: 3_000, text: "1,052 of 3,000 characters" },
  });

  // Asked again: the store returns the row untouched, and the tool does not claim a change.
  const again = await reviewBotLesson({ lessonId: row.id, action: "approve", confirm: true }, store.deps);
  assert.deepEqual([again.applied, "already" in again ? again.already : null], [false, "The bot already uses this lesson with this wording."]);
  assert.equal(store.reviews.length, 2);
});

test("a refusal by the store is applied:false with its reason in words", async () => {
  const row = lesson();
  const refuse = new LessonError("lint", "The text cannot be shown to customers: price. Edit it and approve again.", { problems: ["price"] });
  const store = fakeStore([row], { refuse });
  const result = await reviewBotLesson({ lessonId: row.id, action: "approve", confirm: true }, store.deps);
  assert.deepEqual(
    [result.applied, "refused" in result ? result.refused : null, "code" in result ? result.code : null],
    [false, `The text cannot be shown to customers: it has an amount: delete the number itself, not only the currency word. Edit it and approve again.`, "lint"],
  );
  assert.equal(store.reviews.length, 1);

  // Anything else is a failure of the tool, not an answer.
  const broken = fakeStore([row]);
  broken.deps.review = async () => {
    throw new Error("connection lost");
  };
  await assert.rejects(reviewBotLesson({ lessonId: row.id, action: "approve", confirm: true }, broken.deps), /connection lost/);
});

test("edit on a waiting card is refused by the tool itself, confirm or not: the store would have approved it", async () => {
  const row = lesson();
  const store = fakeStore([row]);
  const confirmed = await reviewBotLesson({ lessonId: row.id, action: "edit", answer: "დიახ, ქართულად არის.", confirm: true }, store.deps);
  assert.equal(confirmed.applied, false);
  assert.match("refused" in confirmed ? String(confirmed.refused) : "", /still waiting/);
  assert.deepEqual(store.reviews, []);
});

test("a lesson that does not exist, and fields that do not go with the action, are errors", async () => {
  const row = lesson();
  const { deps, reviews } = fakeStore([row]);
  await assert.rejects(reviewBotLesson({ lessonId: "nope", action: "approve" }, deps), /No lesson with id "nope"\. list_bot_lessons shows the ids\./);
  await assert.rejects(reviewBotLesson({ lessonId: row.id, action: "reject", answer: "ა", confirm: true }, deps), /go with approve or edit, not with reject/);
  await assert.rejects(reviewBotLesson({ lessonId: row.id, action: "retire", replaceLessonIds: ["x"], confirm: true }, deps), /replaceLessonIds goes with approve only/);
  assert.deepEqual(reviews, []);
});

test("the preview knows which contradicted lessons are still in use, and lists what a replacement retires", async () => {
  const old = lesson({ status: "active", answer: "დიახ, ინგლისურად არის ინსტრუქცია." });
  const card = lesson({ lane: "blocked", conflicts: [{ with: "lesson", ref: old.id, why: "It says English." }] });
  const store = fakeStore([old, card]);
  const bare = await reviewBotLesson({ lessonId: card.id, action: "approve" }, store.deps);
  assert.match(("wouldBeRefused" in bare ? bare.wouldBeRefused : [])?.[0] ?? "", new RegExp(`replaceLessonIds \\["${old.id}"\\]`));

  const replacing = await reviewBotLesson({ lessonId: card.id, action: "approve", replaceLessonIds: [old.id] }, store.deps);
  assert.equal("wouldBeRefused" in replacing, false);
  assert.deepEqual("retires" in replacing ? replacing.retires : null, [{ id: old.id, question: old.question, status: "active" }]);
  assert.deepEqual(replacing.prompt, {
    gains: [{ where: "after the FAQs, as an answer for the whole shop", line: promptLineOf(card) }],
    loses: [{ where: "after the FAQs, as an answer for the whole shop", line: promptLineOf(old) }],
  });
  assert.deepEqual(store.reviews, []);
});

test("review with override: the preview names what it goes through and warns; confirm hands the override and the note to the store", async () => {
  const card = lesson({ lane: "blocked", conflicts: [{ with: "faq", ref: "1", why: "The FAQ says 2-3 working days." }] });
  const store = fakeStore([card]);

  const bare = await reviewBotLesson({ lessonId: card.id, action: "approve" }, store.deps);
  assert.equal("overrides" in bare, false);
  assert.match(("wouldBeRefused" in bare ? (bare.wouldBeRefused ?? []) : [])[0] ?? "", /pass override:true and a note of at least 5 characters/);

  const preview = await reviewBotLesson({ lessonId: card.id, action: "approve", override: true, note: "I corrected FAQ 1" }, store.deps);
  assert.equal(preview.applied, false);
  assert.equal("wouldBeRefused" in preview, false);
  assert.deepEqual("overrides" in preview ? preview.overrides : null, [{ what: "FAQ 1", why: "The FAQ says 2-3 working days." }]);
  assert.match("note" in preview ? preview.note : "", /^PREVIEW ONLY: .*confirm only if the owner has fixed that source/);
  assert.deepEqual(store.reviews, []);

  const done = await reviewBotLesson({ lessonId: card.id, action: "approve", override: true, note: "I corrected FAQ 1", confirm: true }, store.deps);
  assert.deepEqual(store.reviews, [{ id: card.id, actor: "mcp", note: "I corrected FAQ 1", action: "approve", override: true }]);
  assert.equal(done.applied, true);

  // The override goes with approve only.
  const other = lesson();
  const s2 = fakeStore([other]);
  await assert.rejects(reviewBotLesson({ lessonId: other.id, action: "reject", override: true }, s2.deps), /override goes with approve only/);
  await assert.rejects(reviewBotLesson({ lessonId: other.id, action: "edit", override: false, answer: "ა" }, s2.deps), /override goes with approve only/);
  assert.deepEqual(s2.reviews, []);
});

test("the store's refusal of an override comes back as applied:false, in words", async () => {
  const card = lesson({ conflicts: [{ with: "rule", ref: "cash_on_delivery", why: "x" }] });
  const refuse = new LessonError("conflicts", "A lesson cannot overrule a rule in the bot's code (cash_on_delivery): the learner never changes what the code decides. Reject this card.", {
    conflicts: [{ with: "rule", ref: "cash_on_delivery", why: "x" }],
  });
  const store = fakeStore([card], { refuse });
  const result = await reviewBotLesson({ lessonId: card.id, action: "approve", override: true, note: "I know what I am doing", confirm: true }, store.deps);
  assert.deepEqual(
    [result.applied, "refused" in result ? result.refused : null, "code" in result ? result.code : null],
    [false, "It contradicts a rule in the bot's code. A lesson cannot overrule a rule in the code: reject this card.", "conflicts"],
  );
});

test("list_bot_lessons says when a waiting card can be approved anyway", async () => {
  const faq = lesson({ lane: "blocked", conflicts: [{ with: "faq", ref: "1", why: "The FAQ says 2-3 working days." }] });
  const rule = lesson({ lane: "blocked", conflicts: [{ with: "rule", ref: "cash_on_delivery", why: "x" }] });
  const ready = lesson();
  const listed = await listBotLessons({}, { view: async () => view({ lessons: [faq, rule, ready] }) });
  const byId = new Map(listed.lessons.map((l) => [l.id, l]));
  assert.deepEqual([byId.get(faq.id)?.canApprove, byId.get(faq.id)?.canApproveAnyway], [false, true]);
  assert.match(byId.get(faq.id)?.approveBlockedBy ?? "", /^It contradicts FAQ 1, so it cannot be approved as it is/);
  assert.deepEqual([byId.get(rule.id)?.canApprove, byId.get(rule.id)?.canApproveAnyway], [false, undefined]);
  assert.deepEqual([byId.get(ready.id)?.canApprove, byId.get(ready.id)?.canApproveAnyway], [true, undefined]);
});

// ─── SURF-5, STALE-1, SURF-1, LESSON-14 of the review of 7 Nov, as Claude sees them ─────────────────

test("applied is the store's own word: a write by someone else between the tool's read and the store's lock is not reported as this call's", async () => {
  const row = lesson({ updatedAt: at("2026-11-05T09:00:00Z") });
  const store = fakeStore([row]);
  // The page approved the same lesson a moment earlier, so the store hands back the row it holds and writes nothing:
  // its updatedAt is NOT the one the tool read, and comparing the two used to say "applied".
  store.deps.review = async (review) => {
    store.reviews.push(review);
    return { lesson: { ...row, status: "active", updatedAt: at("2026-11-06T12:00:00Z"), decidedBy: "owner" }, changed: false, budget: { used: 1_000, max: 3_000 } };
  };
  const result = await reviewBotLesson({ lessonId: row.id, action: "approve", confirm: true }, store.deps);
  assert.equal(result.applied, false);
  assert.match("already" in result ? String(result.already) : "", /Nothing changed: the lesson is the bot uses it\./);
  // And a write the store reports as made is applied, whatever the clocks say.
  const wrote = fakeStore([row]);
  wrote.deps.review = async (review) => {
    wrote.reviews.push(review);
    return { lesson: { ...row, status: "active", updatedAt: row.updatedAt, decidedBy: "mcp" }, changed: true, budget: { used: 1_000, max: 3_000 } };
  };
  assert.equal((await reviewBotLesson({ lessonId: row.id, action: "approve", confirm: true }, wrote.deps)).applied, true);
});

test("the caution on an override says that the source wins until it is fixed, and the tool's words say the same", async () => {
  const card = lesson({ lane: "blocked", conflicts: [{ with: "faq", ref: "1", why: "The FAQ says 2-3 working days." }] });
  const store = fakeStore([card]);
  const preview = await reviewBotLesson({ lessonId: card.id, action: "approve", override: true, note: "I corrected FAQ 1" }, store.deps);
  const note = "note" in preview ? preview.note : "";
  assert.match(note, /Until the owner has fixed that source so that it says the same, the bot follows an FAQ or a product's facts where they differ from this lesson/);
  assert.doesNotMatch(note, /follows[^.]*instructions/, "his own instructions are not ranked: whether a lesson may win over them is his question");
  const listed = await listBotLessons({}, { view: async () => view({ lessons: [card] }) });
  assert.match(listed.lessons[0]!.contradicts?.[0]?.toDo ?? "", /Until the FAQ says the same, the bot follows the FAQ where the two differ/);
});

test("a lesson whose FAQ was edited after the owner approved it over that FAQ is flagged to Claude, with the count", async () => {
  const faq = { n: 1, q: "მიწოდება?", a: "ახლა 3-4 სამუშაო დღეში." };
  const old = lesson({ status: "active", decidedBy: "owner", decidedAt: at("2026-11-01T08:00:00Z"), conflicts: [{ with: "faq", ref: "1", why: "x", faqQuestion: "მიწოდება?", seen: sourceFingerprint("2-3 სამუშაო დღეში.") }] });
  const fine = lesson({ status: "active", decidedBy: "owner", decidedAt: at("2026-11-02T08:00:00Z"), conflicts: [{ with: "faq", ref: "1", why: "x", faqQuestion: "მიწოდება?", seen: sourceFingerprint(faq.a) }] });
  const listed = await listBotLessons({}, { view: async () => view({ lessons: [old, fine], knowledge: { faqs: [faq], rules: [], factsBySku: new Map() } }) });
  const byId = new Map(listed.lessons.map((l) => [l.id, l]));
  assert.match(byId.get(old.id)?.mayBeOutOfDate ?? "", /^FAQ 1 was edited after you approved this lesson over it: check that the lesson still agrees with it, or retire the lesson\.$/);
  assert.equal(byId.get(fine.id)?.mayBeOutOfDate, undefined);
  assert.match(byId.get(old.id)?.contradicts?.[0]?.notice ?? "", /^Approved over this FAQ\. The bot follows the FAQ where the two differ\./);
  assert.deepEqual(listed.inUse, { lessons: 0, budget: "0 of 3,000 characters", mayBeOutOfDate: 1 });
});

test("a card's price and gift warnings, and the tool's instruction about an amount, are the ones the owner reads", async () => {
  const card = lesson({ lane: "needs_ok", risks: ["price", "discount_or_gift"] });
  const listed = await listBotLessons({}, { view: async () => view({ lessons: [card] }) });
  assert.match(String(listed.lessons[0]!.whyItWaits?.[0]), /told to every customer, but an order is always booked at the catalog price/);
  assert.match(String(listed.lessons[0]!.whyItWaits?.[1]), /an order cannot carry a free item/);
  const source = await import("node:fs").then((fs) => fs.readFileSync(new URL("./botLessonTools.ts", import.meta.url), "utf8"));
  assert.ok(source.includes("no price or amount at all, in any wording"), "the description no longer says only 'no amount in ₾'");
  assert.ok(!source.includes("no amount in ₾"));
});

test("the older of two contradicting lessons is told about the newer one once that one is in use: a plain approval is refused and the replacement is named", async () => {
  const newer = lesson({ status: "active", decidedBy: "owner", decidedAt: at("2026-11-06T08:00:00Z"), answer: "მიწოდებას ორი ან სამი დღე სჭირდება." });
  const older = lesson({ lane: "needs_ok", answer: "მიწოდებას ერთი ან ორი დღე სჭირდება.", conflicts: [{ with: "lesson", ref: newer.id, why: "1-2 days against 2-3 days" }] });
  const store = fakeStore([newer, older]);
  const bare = await reviewBotLesson({ lessonId: older.id, action: "approve" }, store.deps);
  assert.match(("wouldBeRefused" in bare ? bare.wouldBeRefused : [])?.[0] ?? "", new RegExp(`replaceLessonIds \\["${newer.id}"\\]`));
  const replacing = await reviewBotLesson({ lessonId: older.id, action: "approve", replaceLessonIds: [newer.id] }, store.deps);
  assert.equal("wouldBeRefused" in replacing, false);
  const listed = await listBotLessons({}, { view: async () => view({ lessons: [older, newer] }) });
  assert.equal(listed.lessons.find((l) => l.id === older.id)?.canApprove, true, "Approve is offered as 'approve and retire the old lesson'");
});

// ─── set_bot_learning ────────────────────────────────────────────────────────────────────

function fakeSwitches(initial: BotLearningToggle) {
  let current = initial;
  const saves: [{ enabled?: boolean; autoApply?: boolean }, string][] = [];
  const deps: SetBotLearningDeps = {
    read: async () => current,
    save: async (change, actor) => {
      saves.push([change, actor]);
      current = { enabled: change.enabled ?? current.enabled, autoApply: change.autoApply ?? current.autoApply, changedAt: "2026-11-06T10:05:00.000Z", changedBy: actor };
      return current;
    },
  };
  return { deps, saves, current: () => current };
}

const NEVER_SET: BotLearningToggle = { enabled: false, autoApply: false, changedAt: null, changedBy: null };

test("set_bot_learning without confirm: a preview of both switches, nothing written", async () => {
  const s = fakeSwitches(NEVER_SET);
  const preview = await setBotLearning({ enabled: true }, s.deps);
  if (preview.applied) return assert.fail("a call without confirm applied");
  assert.deepEqual(preview.change, { learning: "off → on", automaticLessons: "off → off" });
  assert.match(preview.effect, /Every card waits for his OK/);
  assert.match(preview.note, /^PREVIEW ONLY/);
  assert.match(preview.note, /paid read of the owner's replies of the last 14 days/);
  assert.match(preview.note, /confirm:true/);
  assert.equal(preview.lastChange, null);
  assert.equal("already" in preview, false);

  const auto = await setBotLearning({ enabled: true, autoApply: true, confirm: false }, s.deps);
  if (auto.applied) return assert.fail("confirm:false applied");
  assert.match(auto.effect, /goes live by itself after a second model check/);
  assert.match(auto.note, /an answer the owner has not looked at/);

  const off = await setBotLearning({ enabled: false }, s.deps);
  if (off.applied) return assert.fail("a call without confirm applied");
  assert.equal(off.already, "Both switches already read that way.");
  assert.doesNotMatch(off.note, /paid read/);
  assert.deepEqual(s.saves, []);
  await assert.rejects(setBotLearning({ confirm: true }, s.deps), /Pass enabled and\/or autoApply/);
});

test("set_bot_learning with confirm: written as the MCP, only the switch that was named", async () => {
  const s = fakeSwitches(NEVER_SET);
  const on = await setBotLearning({ enabled: true, confirm: true }, s.deps);
  assert.deepEqual(on, {
    applied: true,
    change: { learning: "off → on", automaticLessons: "off → off" },
    effect: "The owner's hand-typed replies are examined every 15 minutes and become cards. Every card waits for his OK before the bot uses it.",
    changedAt: "2026-11-06T10:05:00.000Z",
    changedBy: "mcp",
  });
  assert.deepEqual(s.saves, [[{ enabled: true }, "mcp"]]);

  const auto = await setBotLearning({ autoApply: true, confirm: true }, s.deps);
  assert.deepEqual(auto.change, { learning: "on → on", automaticLessons: "off → on" });
  assert.deepEqual(s.saves[1], [{ autoApply: true }, "mcp"]);
  assert.deepEqual([s.current().enabled, s.current().autoApply], [true, true]);

  // Learning off with automatic still on: said, so nobody reads it as "lessons go live".
  const off = await setBotLearning({ enabled: false, confirm: true }, s.deps);
  assert.match(off.effect, /not examined.*Automatic lessons have no effect while learning is off/);
  // Confirming the state it already has still records the decision.
  const s2 = fakeSwitches(NEVER_SET);
  assert.equal((await setBotLearning({ enabled: false, confirm: true }, s2.deps)).applied, true);
  assert.deepEqual(s2.saves, [[{ enabled: false }, "mcp"]]);
});

// ─── R2-LEARN-5 of the second review: the preview predicts the store's re-check of a card that is reworded ──────────────

const IN = "ბარათი კამერაში სლოტში ჩაიდება უკანა პანელზე ხრახნის გარეშე მარტივად.";
const OUT = "ბარათი კამერაში სლოტში არ ჩაიდება უკანა პანელზე ხრახნის გარეშე მარტივად.";

test("reworded into the reverse of a lesson the bot uses, a waiting card is previewed as refused, and as settled by a replacement or a note", () => {
  const live = lesson({ status: "active", answer: IN, decidedAt: at("2026-11-01T08:00:00Z") });
  const card = lesson({ lane: "needs_ok", answer: "ბარათი სადმე ჩაიდება კამერაში." });
  const ctx = context({ replaced: new Map([[live.id, live]]), lessonsInUse: [live] });
  const plain = planReview(card, args(card, { action: "approve", answer: OUT }), ctx);
  assert.deepEqual(plain.wouldBeRefused, [
    `It contradicts a lesson the bot uses: pass replaceLessonIds ["${live.id}"] to retire it in the same step, or reject this one. ` +
      "To keep both instead, pass override:true and a note of at least 5 characters saying what the owner fixed or why it is not a real conflict.",
  ]);
  const replacing = planReview(card, args(card, { action: "approve", answer: OUT, replaceLessonIds: [live.id] }), ctx);
  assert.deepEqual(replacing.wouldBeRefused, []);
  assert.equal(replacing.loses.length, 1);
  const keeping = planReview(card, args(card, { action: "approve", answer: OUT, override: true, note: "now the other way round" }), ctx);
  assert.deepEqual(keeping.wouldBeRefused, []);
  assert.equal(keeping.overrides.length, 1);
  assert.equal(keeping.overrides[0]!.ref, live.id);
  // The same card as it is, or with another wording that stands against nothing, or with no lessons given: nothing to refuse.
  assert.deepEqual(planReview(card, args(card, { action: "approve" }), ctx).wouldBeRefused, []);
  assert.deepEqual(planReview(card, args(card, { action: "approve", answer: "ბარათი ცალკე იყიდება." }), ctx).wouldBeRefused, []);
  assert.deepEqual(planReview(card, args(card, { action: "approve", answer: OUT }), context({ replaced: new Map() })).wouldBeRefused, []);
  // A lesson already in use is not judged again on an edit, as the store does not.
  const other = lesson({ status: "active", answer: IN, decidedAt: at("2026-11-01T09:00:00Z") });
  assert.deepEqual(planReview(other, args(other, { action: "edit", answer: OUT }), context({ lessonsInUse: [live, other] })).wouldBeRefused, []);
});

test("review_bot_lesson asks the store which lessons the bot uses, and the preview shows the refusal before the owner confirms", async () => {
  const live = lesson({ status: "active", answer: IN, decidedAt: at("2026-11-01T08:00:00Z") });
  const card = lesson({ lane: "needs_ok", answer: "ბარათი სადმე ჩაიდება კამერაში." });
  const store = fakeStore([live, card]);
  store.deps.lessonsInUse = async () => [live];
  const preview = await reviewBotLesson({ lessonId: card.id, action: "approve", answer: OUT }, store.deps);
  assert.equal(preview.applied, false);
  assert.match(("wouldBeRefused" in preview ? (preview.wouldBeRefused ?? []) : [])[0] ?? "", /It contradicts a lesson the bot uses: pass replaceLessonIds/);
  assert.deepEqual(store.reviews, []);
});
