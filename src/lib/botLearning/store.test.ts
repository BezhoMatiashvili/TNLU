import { test } from "node:test";
import assert from "node:assert/strict";
import { Prisma } from "@prisma/client";
import { resetSwitchWarnings } from "@/lib/bot/switches";
import { prisma } from "@/lib/db";
import { sourceFingerprint } from "./core/fingerprint";
import { MAX_ACTIVE_LESSON_CHARS, formatGeneralLessons, lessonChars, lessonLinesBySku } from "./core/format";
import { REVERSES_WHY, SAME_SITTING_WHY, SWAPS_WHY } from "./core/lint";
import { PROMPT_VERSION } from "./core/prompt";
import {
  LessonError,
  MAX_SCAN_ATTEMPTS,
  MIN_OVERRIDE_NOTE_CHARS,
  OVERRIDE_NOTE_PREFIX,
  activateReadyLesson,
  allLessons,
  isCodeRuleConflict,
  isSettled,
  judgeConflicts,
  listActiveLessonsForPrompt,
  pendingLessonCounts,
  reviewLesson,
  saveScan,
  saveScanError,
  spentSince,
  type ReviewArgs,
} from "./store";

/**
 * The review of a lesson, with the database in memory. The store's transaction and its lock are the
 * real ones; only the client under them is faked, so what is checked is the store's own logic:
 * what may go live, what is refused, what is written. (Two approvals at once, and the real SQL, are
 * scripts/verify-bot-learning.ts's job on the throwaway database.)
 */

const at = (iso: string) => new Date(iso);
const NOW = at("2026-11-07T10:00:00Z");

// ─── The pure gate ───────────────────────────────────────────────────────────────────────

type Gate = Parameters<typeof judgeConflicts>[0];
const gate = (over: Partial<Gate> = {}): Gate => ({
  conflicts: [],
  activeLessonIds: new Set(),
  replaceIds: [],
  live: false,
  override: false,
  note: undefined,
  ...over,
});
const FAQ = { with: "faq", ref: "2", why: "other delivery days" } as const;
const PRODUCT = { with: "product", ref: "solar-4g", why: "4 megapixels, not 6" } as const;
const RULE = { with: "rule", ref: "cash_on_delivery", why: "the owner offered a transfer" } as const;
// The id is the literal on purpose: it is what stored cards carry, so a rename would turn every
// such card into a rule of the code (reject-only) and this file must say so.
const OWN = { with: "rule", ref: "owner_instructions", why: "the prompt says a colleague will continue the conversation" } as const;
const LESSON_A = { with: "lesson", ref: "3f2a9c1b-0000-4000-8000-000000000001", why: "two days against three" } as const;

test("without an override: an FAQ, a product or a rule always stands in the way, a lesson only while the bot uses it", () => {
  assert.deepEqual(judgeConflicts(gate()), { ok: true, overridden: [] });
  for (const conflict of [FAQ, PRODUCT, RULE]) {
    const verdict = judgeConflicts(gate({ conflicts: [conflict] }));
    assert.equal(verdict.ok, false, conflict.with);
    if (!verdict.ok) assert.deepEqual([verdict.code, verdict.details.conflicts], ["conflicts", [conflict]]);
  }
  // The wording the owner already read before an override existed.
  const faq = judgeConflicts(gate({ conflicts: [FAQ] }));
  assert.equal(!faq.ok && faq.message, "It contradicts faq 2. Fix that first, or replace the other lesson.");

  const used = new Set([LESSON_A.ref]);
  assert.equal(judgeConflicts(gate({ conflicts: [LESSON_A], activeLessonIds: used })).ok, false);
  assert.deepEqual(judgeConflicts(gate({ conflicts: [LESSON_A], activeLessonIds: used, replaceIds: [LESSON_A.ref] })), { ok: true, overridden: [] }, "replacing it settles it");
  assert.deepEqual(judgeConflicts(gate({ conflicts: [LESSON_A] })), { ok: true, overridden: [] }, "a lesson nobody uses contradicts nothing");

  // A note is no substitute for the override: it changes nothing without it.
  assert.equal(judgeConflicts(gate({ conflicts: [FAQ], note: "I fixed the FAQ" })).ok, false);
});

test("an override lets an FAQ, a product and a lesson in use through, on a note of five characters", () => {
  const verdict = judgeConflicts(gate({ conflicts: [FAQ, PRODUCT, LESSON_A], activeLessonIds: new Set([LESSON_A.ref]), override: true, note: "  I fixed FAQ 2 and the product  " }));
  assert.deepEqual(verdict, { ok: true, overridden: [FAQ, PRODUCT, LESSON_A] });

  // What was not in the way is not listed as overridden: a lesson that is no longer used, one that is replaced.
  const partly = judgeConflicts(gate({ conflicts: [FAQ, LESSON_A], activeLessonIds: new Set([LESSON_A.ref]), replaceIds: [LESSON_A.ref], override: true, note: "fixed it" }));
  assert.deepEqual(partly, { ok: true, overridden: [FAQ] });
  assert.deepEqual(judgeConflicts(gate({ conflicts: [LESSON_A], override: true, note: "fixed it" })), { ok: true, overridden: [] });

  // The note: trimmed, and at least MIN_OVERRIDE_NOTE_CHARS.
  assert.equal(MIN_OVERRIDE_NOTE_CHARS, 5);
  for (const note of [undefined, "", "     ", "four", "  four  "]) {
    const refused = judgeConflicts(gate({ conflicts: [FAQ], override: true, note }));
    assert.equal(refused.ok, false, JSON.stringify(note));
    if (!refused.ok) assert.deepEqual([refused.code, refused.details], ["invalid_edit", {}]);
  }
  assert.equal(judgeConflicts(gate({ conflicts: [FAQ], override: true, note: "fixed" })).ok, true);
  assert.equal(judgeConflicts(gate({ conflicts: [FAQ], override: true, note: "  fixed  " })).ok, true);
  // Required even when nothing stands in the way: an override is a decision on record.
  assert.equal(judgeConflicts(gate({ override: true })).ok, false);
});

test("an override never lets a rule in the bot's code through, whatever else is on the card and however good the note", () => {
  for (const conflicts of [[RULE], [FAQ, RULE], [RULE, LESSON_A]]) {
    const verdict = judgeConflicts(gate({ conflicts, activeLessonIds: new Set([LESSON_A.ref]), override: true, note: "I changed the rule myself" }));
    assert.equal(verdict.ok, false);
    if (!verdict.ok) {
      assert.deepEqual([verdict.code, verdict.details.conflicts], ["conflicts", [RULE]], "only the rule is named");
      assert.match(verdict.message, /cannot overrule a rule in the bot's code \(cash_on_delivery\).*Reject this card/);
    }
  }
  // Said before the note is asked for.
  const both = judgeConflicts(gate({ conflicts: [RULE], override: true, note: "x" }));
  assert.equal(!both.ok && both.code, "conflicts");
  // A lesson in use is judged once, when it goes live: it is not a card any more.
  assert.equal(judgeConflicts(gate({ conflicts: [RULE], live: true, override: true, note: "I changed the rule myself" })).ok, false);
});

test("a lesson the bot already uses is not judged again on an edit, except for a rule", () => {
  const live = (conflicts: Gate["conflicts"]) => judgeConflicts(gate({ conflicts, activeLessonIds: new Set([LESSON_A.ref]), live: true }));
  assert.deepEqual(live([FAQ, PRODUCT, LESSON_A]), { ok: true, overridden: [] });
  assert.equal(live([FAQ, RULE]).ok, false);
});

test("the owner's own instructions stand in the way of a plain approval like an FAQ, whatever is replaced", () => {
  const plain = judgeConflicts(gate({ conflicts: [OWN] }));
  assert.equal(plain.ok, false);
  if (!plain.ok) assert.deepEqual([plain.code, plain.details.conflicts, plain.message], ["conflicts", [OWN], "It contradicts owner instructions. Fix that first, or replace the other lesson."]);
  // The id of a rule is not printed for them; every other rule keeps its id in the refusal.
  const both = judgeConflicts(gate({ conflicts: [FAQ, OWN, RULE] }));
  assert.equal(!both.ok && both.message, "It contradicts faq 2, owner instructions, rule cash_on_delivery. Fix that first, or replace the other lesson.");

  // A note alone changes nothing, and replacing a lesson settles a lesson, not the instructions.
  assert.equal(judgeConflicts(gate({ conflicts: [OWN], note: "I fixed my instructions" })).ok, false);
  assert.equal(judgeConflicts(gate({ conflicts: [OWN, LESSON_A], activeLessonIds: new Set([LESSON_A.ref]), replaceIds: [LESSON_A.ref] })).ok, false);

  // The store exports the question the page asks too: only a rule of the code is "reject-only".
  assert.equal(isCodeRuleConflict(OWN), false);
  assert.equal(isCodeRuleConflict(RULE), true);
});

test("an override lets the owner's instructions through on a note of five characters, and names them in what it went over", () => {
  assert.deepEqual(judgeConflicts(gate({ conflicts: [OWN], override: true, note: "fixed" })), { ok: true, overridden: [OWN] });
  assert.deepEqual(judgeConflicts(gate({ conflicts: [OWN], override: true, note: "  fixed  " })), { ok: true, overridden: [OWN] });
  // Beside an FAQ and a lesson in use: all three are gone through, in the order they were stored.
  assert.deepEqual(
    judgeConflicts(gate({ conflicts: [OWN, FAQ, LESSON_A], activeLessonIds: new Set([LESSON_A.ref]), override: true, note: "I fixed all of it" })),
    { ok: true, overridden: [OWN, FAQ, LESSON_A] },
  );

  // The note is as short as the store tolerates and no shorter, for them as for an FAQ.
  for (const note of [undefined, "", "     ", "four", "  four  "]) {
    const refused = judgeConflicts(gate({ conflicts: [OWN], override: true, note }));
    assert.equal(refused.ok, false, JSON.stringify(note));
    if (!refused.ok) assert.deepEqual([refused.code, refused.details], ["invalid_edit", {}]);
  }

  // A lesson already in use is not judged again on an edit: it got there over them, or they were fixed since.
  assert.deepEqual(judgeConflicts(gate({ conflicts: [OWN], live: true })), { ok: true, overridden: [] });
  assert.deepEqual(judgeConflicts(gate({ conflicts: [OWN, FAQ], live: true, override: true, note: "fixed" })), { ok: true, overridden: [] });
});

test("a rule of the code beside the owner's instructions still stops an override, and only that rule is named", () => {
  for (const conflicts of [[OWN, RULE], [RULE, OWN], [FAQ, OWN, RULE], [OWN, RULE, LESSON_A]]) {
    const verdict = judgeConflicts(gate({ conflicts, activeLessonIds: new Set([LESSON_A.ref]), override: true, note: "I changed my instructions" }));
    assert.equal(verdict.ok, false, JSON.stringify(conflicts.map((c) => c.ref)));
    if (!verdict.ok) {
      assert.deepEqual([verdict.code, verdict.details.conflicts], ["conflicts", [RULE]]);
      assert.match(verdict.message, /cannot overrule a rule in the bot's code \(cash_on_delivery\).*Reject this card/);
      assert.doesNotMatch(verdict.message, /owner_instructions/);
    }
  }
  // An edit in place is not a way round it: the code rule still stops, the instructions do not.
  assert.equal(judgeConflicts(gate({ conflicts: [OWN, RULE], live: true })).ok, false);
});

// ─── The review, against an in-memory client ─────────────────────────────────────────────

type Stored = Awaited<ReturnType<typeof prisma.botLesson.findUniqueOrThrow>>;

let seq = 0;
function stored(over: Partial<Stored> = {}): Stored {
  seq += 1;
  return {
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
    status: "pending",
    lane: "blocked",
    question: "მიწოდება რამდენ დღეში ხდება?",
    answer: "მიწოდებას ორი დღე სჭირდება.",
    sku: null,
    kind: "fact",
    risks: [],
    conflicts: null,
    scanId: "scan-1",
    conversationId: "t_100",
    ownerMessageIds: ["m_1"],
    ownerQuote: "ორ დღეში მოგივა",
    customerQuote: "რამდენ დღეში მოვა?",
    botSaid: null,
    relation: "no_bot_answer",
    confidence: 0.9 as never,
    seenCount: 1,
    lastSeenAt: at("2026-11-05T08:00:00Z"),
    edited: false,
    decidedBy: null,
    decidedAt: null,
    decisionNote: null,
    createdAt: at("2026-11-05T09:00:00Z"),
    updatedAt: at("2026-11-05T09:00:00Z"),
    ...over,
  } as Stored;
}

type Filter = { id?: string | { in?: string[]; notIn?: string[] }; status?: string | { in?: string[] } };

/** What a review reads besides the lessons: a product's facts (by sku) and app_setting rows (by key). */
type Extras = { facts?: Record<string, string | null>; settings?: Record<string, unknown> };

/** The calls the review makes, over a map of rows; `calls` is what was asked, in order. */
function fakeClient(rows: Stored[], products: string[] = ["solar-4g"], extras: Extras = {}) {
  const table = new Map(rows.map((row) => [row.id, { ...row }]));
  const calls: string[] = [];
  const matches = (row: Stored, where: Filter = {}) => {
    const { id, status } = where;
    if (typeof id === "string" && row.id !== id) return false;
    if (id && typeof id === "object" && ((id.in && !id.in.includes(row.id)) || id.notIn?.includes(row.id))) return false;
    if (typeof status === "string" && row.status !== status) return false;
    if (status && typeof status === "object" && status.in && !status.in.includes(row.status)) return false;
    return true;
  };
  const tx = {
    $executeRaw: async (strings: TemplateStringsArray) => {
      calls.push(`lock:${strings.join("?").trim()}`);
      return 0;
    },
    botLesson: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        calls.push("read");
        const row = table.get(where.id);
        return row ? { ...row } : null;
      },
      findMany: async ({ where }: { where?: Filter }) => [...table.values()].filter((row) => matches(row, where)).map((row) => ({ ...row })),
      update: async ({ where, data }: { where: { id: string }; data: Partial<Stored> }) => {
        calls.push("write");
        const row = table.get(where.id)!;
        Object.assign(row, data, { updatedAt: NOW });
        return { ...row };
      },
      updateMany: async ({ where, data }: { where: Filter; data: Partial<Stored> }) => {
        calls.push("write-many");
        for (const row of table.values()) if (matches(row, where)) Object.assign(row, data, { updatedAt: NOW });
        return { count: 0 };
      },
    },
    product: {
      findUnique: async ({ where }: { where: { sku: string } }) =>
        products.includes(where.sku) ? { id: `p-${where.sku}`, description: extras.facts?.[where.sku] ?? null } : null,
    },
    appSetting: {
      findUnique: async ({ where }: { where: { key: string } }) => (where.key in (extras.settings ?? {}) ? { key: where.key, value: extras.settings![where.key] } : null),
    },
  };
  const get = (id: string) => table.get(id)!;
  return { tx, calls, get };
}

/** Runs `work` with the app's Prisma client replaced by the fake's transaction, and puts the client back. */
async function withDb<T>(rows: Stored[], work: (db: ReturnType<typeof fakeClient>) => Promise<T>, products?: string[], extras?: Extras): Promise<T> {
  const db = fakeClient(rows, products, extras);
  const client = prisma as unknown as { $transaction: unknown };
  const real = client.$transaction;
  client.$transaction = async (fn: (tx: unknown) => Promise<unknown>) => fn(db.tx);
  try {
    return await work(db);
  } finally {
    client.$transaction = real;
  }
}

const review = (args: Partial<ReviewArgs> & Pick<ReviewArgs, "id">) => reviewLesson({ action: "approve", actor: "owner", ...args }, NOW);
const refusal = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (err) {
    if (err instanceof LessonError) return err;
    throw err;
  }
  return assert.fail("the review was not refused");
};

const FAQ_CONFLICT = [{ with: "faq", ref: "2", why: "other delivery days" }];
const OWN_CONFLICT = [{ with: "rule", ref: "owner_instructions", why: "The prompt tells the bot to say a colleague will continue the conversation" }];
/**
 * The owner's own example, worded the way a lesson may be: the shop's number is given where the bot
 * cannot answer. The digits themselves are not in it, the lint keeps every phone number out (see the test below).
 */
const GIVE_THE_NUMBER = {
  question: "რა ვქნა, თუ ბოტმა ჩემს კითხვაზე პასუხი არ იცის?",
  answer: "როცა პასუხი არ იცი, მომხმარებელს მაღაზიის ტელეფონის ნომერი მიაწოდე.",
};

test("the lock is taken before the lesson is read, and an approval writes the lesson once", async () => {
  const card = stored({ lane: "needs_ok" });
  await withDb([card], async (db) => {
    const result = await review({ id: card.id });
    assert.equal(result.lesson.status, "active");
    assert.match(db.calls[0], /^lock:SELECT pg_advisory_xact_lock\(hashtext\('bot-lessons'\)\)$/);
    assert.deepEqual(db.calls.slice(1), ["read", "write"]);
    assert.deepEqual(result.budget, { used: lessonChars(card), max: MAX_ACTIVE_LESSON_CHARS });
  });
});

test("without the override a card that contradicts an FAQ is refused exactly as before, and stays a waiting card", async () => {
  const card = stored({ conflicts: FAQ_CONFLICT });
  await withDb([card], async (db) => {
    const err = await refusal(review({ id: card.id }));
    assert.deepEqual([err.code, err.message], ["conflicts", "It contradicts faq 2. Fix that first, or replace the other lesson."]);
    // A note alone changes nothing.
    assert.equal((await refusal(review({ id: card.id, note: "I fixed the FAQ" }))).code, "conflicts");
    assert.equal(db.get(card.id).status, "pending");
  });
});

test("override: the card goes live, and its note says what it went live over and why", async () => {
  const card = stored({
    sku: "solar-4g",
    conflicts: [
      { with: "faq", ref: "2", why: "other delivery days" },
      { with: "product", ref: "solar-4g", why: "4 megapixels, not 6" },
    ],
  });
  await withDb([card], async (db) => {
    const result = await review({ id: card.id, override: true, note: "  I corrected\nFAQ 2 and the product  " });
    assert.equal(result.lesson.status, "active");
    assert.equal(result.lesson.decisionNote, `${OVERRIDE_NOTE_PREFIX}FAQ 2, product solar-4g: «I corrected FAQ 2 and the product»`);
    assert.deepEqual([result.lesson.decidedBy, result.lesson.decidedAt, result.lesson.edited], ["owner", NOW, false]);
    assert.deepEqual(result.budget, { used: lessonChars(card), max: MAX_ACTIVE_LESSON_CHARS });
    assert.equal(db.get(card.id).status, "active");
  });
});

test("override: a rule in the bot's code is never let through, and the card stays as it was", async () => {
  const card = stored({
    conflicts: [
      { with: "faq", ref: "2", why: "x" },
      { with: "rule", ref: "cash_on_delivery", why: "the owner offered a transfer" },
    ],
  });
  await withDb([card], async (db) => {
    const err = await refusal(review({ id: card.id, override: true, note: "I fixed all of it" }));
    assert.equal(err.code, "conflicts");
    assert.deepEqual(err.details.conflicts, [{ with: "rule", ref: "cash_on_delivery", why: "the owner offered a transfer" }]);
    assert.deepEqual([db.get(card.id).status, db.get(card.id).decisionNote], ["pending", null]);
    assert.deepEqual(db.calls.filter((call) => call.startsWith("write")), []);
  });
});

test("override: no note, or a short one, is refused", async () => {
  const card = stored({ conflicts: FAQ_CONFLICT });
  await withDb([card], async (db) => {
    for (const note of [undefined, "", "   ", "fix"]) {
      const err = await refusal(review({ id: card.id, override: true, ...(note !== undefined ? { note } : {}) }));
      assert.equal(err.code, "invalid_edit", JSON.stringify(note));
      assert.match(err.message, /needs a note of at least 5 characters/);
    }
    assert.equal(db.get(card.id).status, "pending");
    assert.equal((await review({ id: card.id, override: true, note: "fixed" })).lesson.status, "active", "five characters is enough");
  });
});

test("override does not waive the wording check: an amount in ₾ is fixed with an edit, and then the card goes live", async () => {
  const card = stored({ conflicts: FAQ_CONFLICT, answer: "მიწოდება 10 ლარი ღირს და ორ დღეში მოგივა." });
  await withDb([card], async (db) => {
    const err = await refusal(review({ id: card.id, override: true, note: "I fixed the FAQ" }));
    assert.deepEqual([err.code, err.details.problems], ["lint", ["price"]]);
    assert.equal(db.get(card.id).status, "pending");

    const done = await review({ id: card.id, override: true, note: "I fixed the FAQ", edit: { answer: "მიწოდებას ორი დღე სჭირდება." } });
    assert.deepEqual([done.lesson.status, done.lesson.edited, done.lesson.answer], ["active", true, "მიწოდებას ორი დღე სჭირდება."]);
  });
});

test("override does not waive an unknown product or a full budget", async () => {
  const card = stored({ conflicts: FAQ_CONFLICT });
  await withDb([card], async (db) => {
    const noProduct = await refusal(review({ id: card.id, override: true, note: "I fixed the FAQ", edit: { sku: "no-such" } }));
    assert.equal(noProduct.code, "unknown_sku");
    assert.equal(db.get(card.id).status, "pending");
  });

  // Active lessons that leave less room than the card needs.
  const room = lessonChars(card) - 1;
  const filler = stored({ status: "active", conflicts: null, question: "ა".repeat(100), answer: "ბ".repeat(MAX_ACTIVE_LESSON_CHARS - 100 - room) });
  await withDb([card, filler], async (db) => {
    const err = await refusal(review({ id: card.id, override: true, note: "I fixed the FAQ" }));
    assert.equal(err.code, "over_budget");
    assert.deepEqual(err.details.budget, { used: MAX_ACTIVE_LESSON_CHARS + 1, max: MAX_ACTIVE_LESSON_CHARS });
    assert.equal(db.get(card.id).status, "pending");
  });
});

test("override on a card that contradicts a lesson in use keeps both; with the replacement it retires the old one", async () => {
  const old = stored({ status: "active", conflicts: null, decidedBy: "owner", decidedAt: at("2026-11-01T08:00:00Z"), answer: "მიწოდებას სამი დღე სჭირდება." });
  const lessonConflict = [{ with: "lesson", ref: old.id, why: "two days against three" }];
  const keep = stored({ conflicts: lessonConflict });
  const swap = stored({ conflicts: lessonConflict });
  await withDb([old, keep, swap], async (db) => {
    // Plain approval is refused while the old one is in use ...
    assert.equal((await refusal(review({ id: keep.id }))).code, "conflicts");
    // ... an override keeps both ...
    const kept = await review({ id: keep.id, override: true, note: "not the same case" });
    assert.equal(kept.lesson.decisionNote, `${OVERRIDE_NOTE_PREFIX}lesson ${old.id.slice(0, 8)}: «not the same case»`);
    assert.deepEqual([db.get(old.id).status, db.get(keep.id).status], ["active", "active"]);
    // ... and a replacement retires the old lesson without any override or note.
    const replaced = await review({ id: swap.id, replaceLessonIds: [old.id] });
    assert.deepEqual([replaced.lesson.status, replaced.lesson.decisionNote, db.get(old.id).status, db.get(old.id).decisionNote], ["active", null, "retired", `replaced by ${swap.id.slice(0, 8)}`]);
  });
});

test("a lesson approved over a conflict can be reworded later, and the record of the override stays", async () => {
  // An FAQ and the owner's own instructions are both fixed at their source: both leave a lesson in use that is edited in place.
  for (const conflicts of [FAQ_CONFLICT, OWN_CONFLICT]) {
    const card = stored({ conflicts });
    await withDb([card], async (db) => {
      await review({ id: card.id, override: true, note: "I fixed the source" });
      const record = db.get(card.id).decisionNote;
      assert.ok(record?.startsWith(OVERRIDE_NOTE_PREFIX), conflicts[0].with);
      const before = db.get(card.id).decidedAt;
      assert.deepEqual(before, NOW);

      // No override, no note: the page's Edit on a lesson in use, an hour after the approval. (At the same instant, a store that
      // reset decidedAt on an edit would pass: the lesson keeps its place in the prompt, which is ordered by it.)
      const later = new Date(NOW.getTime() + 3_600_000);
      const reworded = await reviewLesson({ id: card.id, action: "approve", actor: "owner", edit: { answer: "მიწოდებას ორი სამუშაო დღე სჭირდება." } }, later);
      assert.deepEqual(
        [reworded.lesson.status, reworded.lesson.answer, reworded.lesson.edited, reworded.lesson.decisionNote, reworded.lesson.decidedAt],
        ["active", "მიწოდებას ორი სამუშაო დღე სჭირდება.", true, record, before],
      );
      assert.notDeepEqual(reworded.lesson.decidedAt, later);
      // The wording check still applies to it.
      assert.equal((await refusal(review({ id: card.id, edit: { answer: "მიწოდება 10 ლარი ღირს." } }))).code, "lint");
      // A note given with the edit is the owner's new note.
      assert.equal((await review({ id: card.id, edit: { answer: "მიწოდებას ორი-სამი სამუშაო დღე სჭირდება." }, note: "reworded after the call" })).lesson.decisionNote, "reworded after the call");
    });
  }
});

test("the owner's own instructions: a plain approval is refused, and the card stays a waiting card", async () => {
  const card = stored({ ...GIVE_THE_NUMBER, lane: "blocked", conflicts: OWN_CONFLICT });
  const other = stored({ status: "active", decidedBy: "owner", decidedAt: at("2026-11-01T08:00:00Z") });
  await withDb([card, other], async (db) => {
    const err = await refusal(review({ id: card.id }));
    assert.deepEqual(
      [err.code, err.message, err.details.conflicts],
      ["conflicts", "It contradicts owner instructions. Fix that first, or replace the other lesson.", OWN_CONFLICT],
    );
    // A note alone changes nothing, and neither does replacing a lesson: no lesson is what stands in the way.
    assert.equal((await refusal(review({ id: card.id, note: "I fixed my instructions" }))).code, "conflicts");
    assert.equal((await refusal(review({ id: card.id, replaceLessonIds: [other.id] }))).code, "conflicts");
    assert.deepEqual([db.get(card.id).status, db.get(card.id).decisionNote, db.get(other.id).status], ["pending", null, "active"]);
    assert.deepEqual(db.calls.filter((call) => call.startsWith("write")), []);
  });
});

test("override over the owner's own instructions: the card goes live, and its note says what it went live over and why", async () => {
  const card = stored({ ...GIVE_THE_NUMBER, lane: "blocked", conflicts: OWN_CONFLICT });
  const viaClaude = stored({ ...GIVE_THE_NUMBER, question: "ბოტმა რომ პასუხი არ იცის, მაშინ რა ხდება?", lane: "blocked", conflicts: OWN_CONFLICT });
  await withDb([card, viaClaude], async (db) => {
    const result = await review({ id: card.id, override: true, note: "  I changed\nthe line in Settings  " });
    assert.equal(result.lesson.status, "active");
    // The same shape as for an FAQ or a product; only their id is not printed.
    assert.equal(result.lesson.decisionNote, `${OVERRIDE_NOTE_PREFIX}owner instructions: «I changed the line in Settings»`);
    assert.equal(result.lesson.decisionNote, "Approved over owner instructions: «I changed the line in Settings»");
    assert.deepEqual([result.lesson.decidedBy, result.lesson.decidedAt, result.lesson.edited], ["owner", NOW, false]);
    assert.deepEqual(result.budget, { used: lessonChars(card), max: MAX_ACTIVE_LESSON_CHARS });
    assert.equal(db.get(card.id).status, "active");

    // Claude's approval of the same kind is recorded under its own actor, in the same words.
    const mcp = await reviewLesson({ id: viaClaude.id, action: "approve", actor: "mcp", override: true, note: "fixed it" }, NOW);
    assert.deepEqual([mcp.lesson.decidedBy, mcp.lesson.decisionNote], ["mcp", "Approved over owner instructions: «fixed it»"]);
  });

  // Beside an FAQ and a product, all of them are named, in the order the card stored them.
  const several = stored({
    sku: "solar-4g",
    conflicts: [
      { with: "rule", ref: "owner_instructions", why: "x" },
      { with: "faq", ref: "2", why: "y" },
      { with: "product", ref: "solar-4g", why: "z" },
    ],
  });
  await withDb([several], async () => {
    const done = await review({ id: several.id, override: true, note: "all three fixed" });
    assert.equal(done.lesson.decisionNote, "Approved over owner instructions, FAQ 2, product solar-4g: «all three fixed»");
  });
});

test("override over the owner's own instructions: no note, or a short one, is refused", async () => {
  const card = stored({ ...GIVE_THE_NUMBER, lane: "blocked", conflicts: OWN_CONFLICT });
  await withDb([card], async (db) => {
    for (const note of [undefined, "", "   ", "four", " four "]) {
      const err = await refusal(review({ id: card.id, override: true, ...(note !== undefined ? { note } : {}) }));
      assert.equal(err.code, "invalid_edit", JSON.stringify(note));
      assert.match(err.message, /needs a note of at least 5 characters/);
    }
    assert.deepEqual([db.get(card.id).status, db.get(card.id).decisionNote], ["pending", null]);
    assert.deepEqual(db.calls.filter((call) => call.startsWith("write")), []);
    assert.equal((await review({ id: card.id, override: true, note: "fixed" })).lesson.status, "active", "five characters is enough");
  });
});

test("override never goes through a rule of the code, whatever else is on the card: the owner's instructions beside it do not help", async () => {
  for (const conflicts of [
    [...OWN_CONFLICT, { with: "rule", ref: "cash_on_delivery", why: "the owner offered a transfer" }],
    [{ with: "rule", ref: "cash_on_delivery", why: "the owner offered a transfer" }, ...OWN_CONFLICT, ...FAQ_CONFLICT],
  ]) {
    const card = stored({ ...GIVE_THE_NUMBER, lane: "blocked", conflicts });
    await withDb([card], async (db) => {
      const err = await refusal(review({ id: card.id, override: true, note: "I changed my instructions and the rule" }));
      assert.equal(err.code, "conflicts");
      // Only the rule of the code is named: the rest was never the problem.
      assert.deepEqual(err.details.conflicts, [{ with: "rule", ref: "cash_on_delivery", why: "the owner offered a transfer" }]);
      assert.match(err.message, /cannot overrule a rule in the bot's code \(cash_on_delivery\)/);
      assert.deepEqual([db.get(card.id).status, db.get(card.id).decisionNote, db.get(card.id).decidedBy], ["pending", null, null]);
      assert.deepEqual(db.calls.filter((call) => call.startsWith("write")), []);
    });
  }
});

test("the owner's own example: the lesson that gives the shop's number goes live over the line that promises a colleague, and the number itself never can", async () => {
  // Worded as GIVE_THE_NUMBER is, it passes the same wording check as every lesson and goes live on the override ...
  const card = stored({ ...GIVE_THE_NUMBER, lane: "blocked", conflicts: OWN_CONFLICT });
  await withDb([card], async () => {
    assert.equal((await review({ id: card.id, override: true, note: "I changed the prompt line" })).lesson.status, "active");
  });
  // ... but a lesson holding the digits is kept out of the prompt for every customer, override or not (core/lint.ts PHONE).
  const digits = stored({ ...GIVE_THE_NUMBER, answer: "როცა პასუხი არ იცი, მომხმარებელს დაურეკე 592 221 684 ნომერზე.", lane: "blocked", conflicts: OWN_CONFLICT });
  await withDb([digits], async (db) => {
    const err = await refusal(review({ id: digits.id, override: true, note: "I changed the prompt line" }));
    assert.deepEqual([err.code, err.details.problems], ["lint", ["phone"]]);
    assert.equal(db.get(digits.id).status, "pending");
    const done = await review({ id: digits.id, override: true, note: "I changed the prompt line", edit: { answer: GIVE_THE_NUMBER.answer } });
    assert.deepEqual([done.lesson.status, done.lesson.edited, done.lesson.answer], ["active", true, GIVE_THE_NUMBER.answer]);
  });
});

test("the job never overrides the owner's instructions either: a ready card that contradicts them stays a waiting card", async () => {
  const card = stored({ lane: "ready", conflicts: OWN_CONFLICT });
  await withDb([card], async (db) => {
    assert.deepEqual(await activateReadyLesson(card.id, "Applied automatically", NOW), { activated: false, reason: "conflicts" });
    assert.deepEqual([db.get(card.id).status, db.get(card.id).decidedBy], ["pending", null]);
  });
});

test("approving again what is already live is not an error and writes nothing, an override or not", async () => {
  const live = stored({ status: "active", conflicts: FAQ_CONFLICT, decidedBy: "owner", decidedAt: at("2026-11-06T08:00:00Z"), decisionNote: `${OVERRIDE_NOTE_PREFIX}FAQ 2: «fixed»` });
  await withDb([live], async (db) => {
    for (const args of [{}, { override: true, note: "fixed" }, { override: true }]) {
      const result = await review({ id: live.id, ...args });
      assert.equal(result.lesson.status, "active");
    }
    assert.deepEqual(db.calls.filter((call) => call.startsWith("write")), []);
  });
});

test("a rule conflict stops even a lesson that is already live from being edited (it cannot have got there through the store)", async () => {
  const odd = stored({ status: "active", conflicts: [{ with: "rule", ref: "cash_on_delivery", why: "x" }], decidedAt: at("2026-11-06T08:00:00Z") });
  await withDb([odd], async () => {
    assert.equal((await refusal(review({ id: odd.id, edit: { answer: "მიწოდებას ორი სამუშაო დღე სჭირდება." } }))).code, "conflicts");
  });
});

test("the job never overrides: a ready card with a conflict stays a waiting card", async () => {
  const card = stored({ lane: "ready", conflicts: FAQ_CONFLICT });
  const blocked = stored({ lane: "blocked", conflicts: null });
  await withDb([card, blocked], async (db) => {
    assert.deepEqual(await activateReadyLesson(card.id, "Applied automatically", NOW), { activated: false, reason: "conflicts" });
    assert.equal(db.get(card.id).status, "pending");
    assert.deepEqual(await activateReadyLesson(blocked.id, "Applied automatically", NOW), { activated: false, reason: "not_ready" });
  });
});

test("reject, retire and reopen do not read the override", async () => {
  const card = stored({ conflicts: FAQ_CONFLICT });
  await withDb([card], async (db) => {
    assert.equal((await review({ id: card.id, action: "reject", override: true, note: "no thanks" })).lesson.status, "rejected");
    assert.equal(db.get(card.id).decisionNote, "no thanks");
    assert.equal((await review({ id: card.id, action: "reopen" })).lesson.status, "pending");
  });
});

// ─── SURF-1 of the review of 7 Nov: a conflict between two lessons is written on both sides ────────────

const ONE_TWO_DAYS = "მიწოდებას ერთი ან ორი დღე სჭირდება.";
const TWO_THREE_DAYS = "მიწოდებას ორი ან სამი დღე სჭირდება.";
const liveAnswers = (db: ReturnType<typeof fakeClient>, ids: string[]) => ids.filter((id) => db.get(id).status === "active");

test("a card that goes live next to a waiting one it contradicts turns that one's plain Approve into a refusal", async () => {
  const p1 = stored({ lane: "needs_ok", answer: ONE_TWO_DAYS });
  const p2 = stored({ lane: "blocked", answer: TWO_THREE_DAYS, conflicts: [{ with: "lesson", ref: p1.id, why: "1-2 days against 2-3 days" }] });
  await withDb([p1, p2], async (db) => {
    // The older card may wait while the newer goes live: a waiting lesson stands in nobody's way.
    assert.equal((await review({ id: p2.id })).lesson.status, "active");
    assert.deepEqual(db.get(p1.id).conflicts, [{ with: "lesson", ref: p2.id, why: "1-2 days against 2-3 days" }]);
    // From then on the older card, which the owner reads next, no longer offers a plain approval ...
    const err = await refusal(review({ id: p1.id }));
    assert.deepEqual([err.code, err.details.conflicts?.map((c) => c.ref)], ["conflicts", [p2.id]]);
    assert.deepEqual(liveAnswers(db, [p1.id, p2.id]), [p2.id]);
    // ... and has its two honest ways out.
    const swapped = await review({ id: p1.id, replaceLessonIds: [p2.id] });
    assert.deepEqual([swapped.lesson.status, db.get(p2.id).status], ["active", "retired"]);
  });
  await withDb([stored({ ...p1, id: "00000000-0000-4000-8000-0000000000a1" }), stored({ ...p2, id: "00000000-0000-4000-8000-0000000000a2", conflicts: [{ with: "lesson", ref: "00000000-0000-4000-8000-0000000000a1", why: "x" }] })], async (db) => {
    await review({ id: "00000000-0000-4000-8000-0000000000a2" });
    const kept = await review({ id: "00000000-0000-4000-8000-0000000000a1", override: true, note: "keep both on purpose" });
    assert.match(kept.lesson.decisionNote ?? "", /^Approved over lesson /);
    assert.equal(liveAnswers(db, ["00000000-0000-4000-8000-0000000000a1", "00000000-0000-4000-8000-0000000000a2"]).length, 2, "a noted override still keeps both");
  });
});

test("a lesson replaced by another carries the conflict too, so reopening it does not walk into a plain approval", async () => {
  const l1 = stored({ status: "active", decidedBy: "owner", decidedAt: at("2026-11-01T08:00:00Z"), answer: ONE_TWO_DAYS });
  const p2 = stored({ answer: TWO_THREE_DAYS, conflicts: [{ with: "lesson", ref: l1.id, why: "1-2 days against 2-3 days" }] });
  const unrelated = stored({ status: "active", decidedBy: "owner", decidedAt: at("2026-11-01T09:00:00Z"), answer: "ხრახნებიც მოყვება." });
  await withDb([l1, p2, unrelated], async (db) => {
    await review({ id: p2.id, replaceLessonIds: [l1.id, unrelated.id] });
    assert.equal(db.get(l1.id).status, "retired");
    assert.deepEqual(db.get(l1.id).conflicts, [{ with: "lesson", ref: p2.id, why: "1-2 days against 2-3 days" }]);
    // One the card never named is still marked: it was replaced by this lesson.
    assert.deepEqual(db.get(unrelated.id).conflicts, [{ with: "lesson", ref: p2.id, why: "It was replaced by this lesson." }]);
    await review({ id: l1.id, action: "reopen" });
    assert.equal((await refusal(review({ id: l1.id }))).code, "conflicts");
    assert.equal(db.get(l1.id).status, "pending");
  });
});

test("the back-reference costs nothing where there is none, and keeps what the other card already recorded", async () => {
  // An ordinary approval is still one write.
  const plain = stored({ lane: "needs_ok" });
  await withDb([plain], async (db) => {
    await review({ id: plain.id });
    assert.deepEqual(db.calls.slice(1), ["read", "write"]);
  });

  const faq = { with: "faq", ref: "2", why: "other days", faqQuestion: "მიწოდება", seen: "0badc0de" };
  const p1 = stored({ answer: ONE_TWO_DAYS, conflicts: [faq] });
  const p2 = stored({ answer: TWO_THREE_DAYS, conflicts: [{ with: "lesson", ref: p1.id, why: "opposite" }] });
  await withDb([p1, p2], async (db) => {
    await review({ id: p2.id });
    // Both kinds of record survive on the older card (the FAQ's question and fingerprint are not dropped by the rewrite) ...
    assert.deepEqual(db.get(p1.id).conflicts, [faq, { with: "lesson", ref: p2.id, why: "opposite" }]);
    // ... an edit in place of the live card writes nothing to the other one ...
    const writes = db.calls.filter((call) => call.startsWith("write")).length;
    await review({ id: p2.id, edit: { answer: "მიწოდებას ორიდან სამ დღემდე სჭირდება." } });
    assert.equal((db.get(p1.id).conflicts as unknown[]).length, 2);
    assert.equal(db.calls.filter((call) => call.startsWith("write")).length, writes + 1, "the edit is one write");
    // ... and once the newer lesson is not in use any more the older card is free again.
    await review({ id: p2.id, action: "retire" });
    const status = await review({ id: p1.id, override: true, note: "the FAQ is fixed" });
    assert.equal(status.lesson.status, "active");
  });
});

// ─── STALE-1 and SURF-3: what an FAQ or a product said when a card was approved over it ──────────────

const FAQ_TEXT = "მიწოდება ორ სამუშაო დღეში ხდება.";
const FACTS_TEXT = "Outdoor camera. The memory card is NOT included: it is sold separately.";

test("approved over an FAQ or a product's facts, the card records what they say now, found by the FAQ's question and not its place", async () => {
  const card = stored({
    sku: "solar-4g",
    conflicts: [
      { with: "faq", ref: "9", why: "other days", faqQuestion: "მიწოდება", seen: "00000001" },
      { with: "product", ref: "solar-4g", why: "card", seen: "00000002" },
      { with: "lesson", ref: "00000000-0000-4000-8000-00000000ffff", why: "a lesson nobody uses" },
    ],
  });
  const settings = { bot_faqs: [{ q: "მისამართი", a: "ონლაინ მაღაზია ვართ." }, { q: "მიწოდება", a: FAQ_TEXT }] };
  await withDb([card], async (db) => {
    await review({ id: card.id, override: true, note: "I fixed both" });
    assert.deepEqual(db.get(card.id).conflicts, [
      { with: "faq", ref: "9", why: "other days", faqQuestion: "მიწოდება", seen: sourceFingerprint(FAQ_TEXT) },
      { with: "product", ref: "solar-4g", why: "card", seen: sourceFingerprint(FACTS_TEXT) },
      { with: "lesson", ref: "00000000-0000-4000-8000-00000000ffff", why: "a lesson nobody uses" },
    ]);
  }, ["solar-4g"], { facts: { "solar-4g": ` ${FACTS_TEXT}\n` }, settings });

  // An FAQ that is no longer there (removed, or its question reworded) leaves nothing to compare with: no fingerprint.
  const gone = stored({ conflicts: [{ with: "faq", ref: "2", why: "x", faqQuestion: "მიწოდება", seen: "00000001" }] });
  await withDb([gone], async (db) => {
    await review({ id: gone.id, override: true, note: "the FAQ is gone" });
    assert.deepEqual(db.get(gone.id).conflicts, [{ with: "faq", ref: "2", why: "x", faqQuestion: "მიწოდება" }]);
  }, ["solar-4g"], { settings: { bot_faqs: [{ q: "მიწოდების დრო", a: FAQ_TEXT }] } });

  // A card an older build stored has no question: its place is all there is to find the FAQ by.
  const legacy = stored({ conflicts: [{ with: "faq", ref: "2", why: "x" }] });
  await withDb([legacy], async (db) => {
    await review({ id: legacy.id, override: true, note: "the FAQ is fixed" });
    assert.deepEqual(db.get(legacy.id).conflicts, [{ with: "faq", ref: "2", why: "x", seen: sourceFingerprint(FAQ_TEXT) }]);
  }, ["solar-4g"], { settings: { bot_faqs: [{ q: "მისამართი", a: "ონლაინ მაღაზია ვართ." }, { q: "მიწოდება", a: FAQ_TEXT }] } });
});

test("nothing is recorded when the approval is refused, when no override was needed, or for a lesson already in use", async () => {
  const card = stored({ conflicts: [{ with: "faq", ref: "1", why: "x", faqQuestion: "მიწოდება", seen: "00000001" }] });
  const settings = { bot_faqs: [{ q: "მიწოდება", a: FAQ_TEXT }] };
  await withDb([card], async (db) => {
    assert.equal((await refusal(review({ id: card.id }))).code, "conflicts");
    assert.equal((await refusal(review({ id: card.id, override: true, note: "no" }))).code, "invalid_edit");
    assert.deepEqual(db.get(card.id).conflicts, [{ with: "faq", ref: "1", why: "x", faqQuestion: "მიწოდება", seen: "00000001" }]);
    // Approved over it; a later edit of the live lesson does not move the record.
    await review({ id: card.id, override: true, note: "I fixed the FAQ" });
    const recorded = JSON.stringify(db.get(card.id).conflicts);
    settings.bot_faqs[0]!.a = "მიწოდება სამ დღეში ხდება.";
    await review({ id: card.id, edit: { answer: "მიწოდებას ორი სამუშაო დღე სჭირდება." } });
    assert.equal(JSON.stringify(db.get(card.id).conflicts), recorded);
  }, ["solar-4g"], { settings });
});

// ─── SURF-5: no version on a write, and an "applied" for a write another actor made ────────────────────

test("an approval that carries what the card showed is refused when the lesson has changed since, and never overwrites it", async () => {
  const shown = { status: "pending" as const, question: "მიწოდება რამდენ დღეში ხდება?", answer: "მიწოდებას ორი დღე სჭირდება.", sku: null };
  // Claude approved it with a corrected wording while the owner's tab still showed the first one.
  const approvedMeanwhile = stored({ status: "active", question: shown.question, answer: "მიწოდებას ორი სამუშაო დღე სჭირდება.", decidedBy: "mcp", decidedAt: at("2026-11-07T08:00:00Z") });
  await withDb([approvedMeanwhile], async (db) => {
    const err = await refusal(review({ id: approvedMeanwhile.id, edit: { answer: "მიწოდებას ორი დღე სჭირდება, ხოლო ბარათი ცალკეა." }, expect: shown }));
    assert.equal(err.code, "bad_transition");
    assert.match(err.message, /changed meanwhile/);
    assert.equal(db.get(approvedMeanwhile.id).answer, "მიწოდებას ორი სამუშაო დღე სჭირდება.", "the wording approved meanwhile is still there");
    assert.deepEqual(db.calls.filter((call) => call.startsWith("write")), []);
    // The same words of a lesson that did not change are no obstacle.
    const same = await review({
      id: approvedMeanwhile.id,
      edit: { answer: "მიწოდებას ორი სამუშაო დღე სჭირდება და უფასოა." },
      expect: { status: "active", question: approvedMeanwhile.question, answer: approvedMeanwhile.answer, sku: null },
    });
    assert.equal(same.lesson.answer, "მიწოდებას ორი სამუშაო დღე სჭირდება და უფასოა.");
  });
});

test("the form's own product is part of what it saw: a stale 'save' cannot file a product's lesson under the whole shop", async () => {
  const live = stored({ status: "active", sku: "solar-4g", decidedBy: "owner", decidedAt: at("2026-11-07T08:00:00Z") });
  await withDb([live], async (db) => {
    const stale = { status: "active" as const, question: live.question, answer: live.answer, sku: null };
    const err = await refusal(review({ id: live.id, edit: { sku: null, answer: "მიწოდებას ორი სამუშაო დღე სჭირდება." }, expect: stale }));
    assert.equal(err.code, "bad_transition");
    assert.equal(db.get(live.id).sku, "solar-4g");
  });
});

test("a stale 'approve and retire the old lesson' does not retire a lesson that was kept on purpose meanwhile", async () => {
  const old = stored({ status: "active", decidedBy: "owner", decidedAt: at("2026-11-01T08:00:00Z") });
  // The card the tab showed was still waiting; it was approved over its conflict (old kept) since.
  const card = stored({ status: "active", conflicts: [{ with: "lesson", ref: old.id, why: "x" }], decidedBy: "mcp", decidedAt: at("2026-11-07T08:00:00Z") });
  await withDb([old, card], async (db) => {
    const err = await refusal(review({ id: card.id, replaceLessonIds: [old.id], expect: { status: "pending", question: card.question, answer: card.answer, sku: null } }));
    assert.equal(err.code, "bad_transition");
    assert.deepEqual([db.get(old.id).status, db.get(card.id).status], ["active", "active"]);
  });
});

test("a second identical approval is not an error and not a change, and says so", async () => {
  const card = stored({ lane: "needs_ok" });
  await withDb([card], async () => {
    const first = await review({ id: card.id, expect: { status: "pending", question: card.question, answer: card.answer, sku: null } });
    assert.equal(first.changed, true);
    // The tab pressed twice, or the page and Claude at once: the lesson is live with the same wording.
    const second = await review({ id: card.id, expect: { status: "pending", question: card.question, answer: card.answer, sku: null } });
    assert.deepEqual([second.lesson.status, second.changed], ["active", false]);
    assert.equal((await review({ id: card.id, action: "retire" })).changed, true);
    assert.equal((await review({ id: card.id, action: "retire" })).changed, false, "retiring twice changes nothing the second time");
  });
});

// ─── ENUM-1: a sitting that ran out of tries under an older prompt may be tried again ─────────────────

test("three failed tries settle a sitting only under the prompt that failed; a newer prompt reopens it", () => {
  const at = (over: Partial<Parameters<typeof isSettled>[0]>) => isSettled({ outcome: "error", attempts: MAX_SCAN_ATTEMPTS, promptVersion: PROMPT_VERSION, ...over });
  assert.equal(at({}), true);
  assert.equal(at({ attempts: MAX_SCAN_ATTEMPTS - 1 }), false);
  assert.equal(at({ promptVersion: PROMPT_VERSION - 1 }), false, "the instructions changed since: it is examined again");
  assert.equal(at({ outcome: "lesson", attempts: 1, promptVersion: PROMPT_VERSION - 1 }), true, "a sitting that was examined stays examined");
  assert.equal(at({ outcome: "ignored", attempts: 1 }), true);
});

test("the first try under a newer prompt starts the count again, and the database's own 'covered' query agrees with isSettled", async () => {
  type Scan = { id: string; turnKey: string; ownerMessageIds: string[]; outcome: string; attempts: number; promptVersion: number; costUsd: number | null; errorMessage: string | null; items?: unknown };
  const rows = new Map<string, Scan>([["k", { id: "s1", turnKey: "k", ownerMessageIds: ["k"], outcome: "error", attempts: MAX_SCAN_ATTEMPTS, promptVersion: PROMPT_VERSION - 1, costUsd: 0.02, errorMessage: "old failure" }]]);
  const wheres: unknown[] = [];
  const tx = {
    $executeRaw: async () => 0,
    botLessonScan: {
      findUnique: async ({ where }: { where: { turnKey: string } }) => (rows.has(where.turnKey) ? { ...rows.get(where.turnKey)! } : null),
      findFirst: async ({ where }: { where: unknown }) => (wheres.push(where), null),
      update: async ({ where, data }: { where: { id: string }; data: Partial<Scan> }) => Object.assign([...rows.values()].find((r) => r.id === where.id)!, data),
      create: async ({ data }: { data: Scan }) => (rows.set(data.turnKey, data), data),
      deleteMany: async () => ({ count: 0 }),
    },
    botLesson: { create: async () => ({ id: "x" }), updateMany: async () => ({ count: 0 }), update: async () => ({}) },
  };
  const client = prisma as unknown as { $transaction: unknown };
  const real = client.$transaction;
  client.$transaction = async (fn: (t: unknown) => Promise<unknown>) => fn(tx);
  try {
    const head = { turnKey: "k", conversationId: "t_1", ownerMessageIds: ["k"], turnAt: NOW, model: null, costUsd: 0.01, promptVersion: PROMPT_VERSION, errorMessage: "new failure" };
    assert.equal(await saveScanError(head), 1, "the old three tries do not count under the new prompt");
    assert.deepEqual([rows.get("k")!.attempts, rows.get("k")!.promptVersion, Number(rows.get("k")!.costUsd)], [1, PROMPT_VERSION, 0.03]);
    assert.equal(await saveScanError(head), 2);
    assert.equal(await saveScanError(head), 3);
    assert.equal(await saveScanError(head), null, "settled again under this prompt: nothing more is written");
    // The overlap query of saveScan reads the same rule: an error row settles a sitting only with its tries used up under this prompt.
    await saveScan({ turnKey: "other", conversationId: "t_1", ownerMessageIds: ["other"], turnAt: NOW, outcome: "ignored", items: [], creates: [], repeats: [], model: null, costUsd: null, promptVersion: PROMPT_VERSION });
    assert.deepEqual(wheres[0], {
      ownerMessageIds: { hasSome: ["other"] },
      turnKey: { not: "other" },
      OR: [{ outcome: { not: "error" } }, { attempts: { gte: MAX_SCAN_ATTEMPTS }, promptVersion: { gte: PROMPT_VERSION } }],
    });
  } finally {
    client.$transaction = real;
  }
});

// ─── MUT-1, MUT-14, MUT-10 of the review of 7 Nov: the queries that decide what is told, learned and nagged ──

type AnyFn = (...args: never[]) => unknown;
/** Replaces a method of the app's Prisma client for the length of `work`. */
async function stubbed<T>(target: object, name: string, impl: AnyFn, work: () => Promise<T>): Promise<T> {
  const t = target as Record<string, unknown>;
  const real = t[name];
  t[name] = impl;
  try {
    return await work();
  } finally {
    t[name] = real;
  }
}

/**
 * Evaluates a where clause on bot_lesson's status the way Postgres would, and FAILS CLOSED: a shape
 * it does not interpret throws, so a rewritten clause (status notIn, NOT, a second condition) cannot
 * slip through as "no filter".
 */
type StatusWhere = { status?: string | { in?: string[]; not?: string; notIn?: string[] } } | undefined;
function statusAllowed(status: string, where: StatusWhere): boolean {
  if (where === undefined) return true;
  for (const key of Object.keys(where)) if (key !== "status") throw new Error(`the stub does not understand where.${key}`);
  const wanted = where.status;
  if (wanted === undefined) return true;
  if (typeof wanted === "string") return status === wanted;
  for (const key of Object.keys(wanted)) if (!["in", "not", "notIn"].includes(key)) throw new Error(`the stub does not understand where.status.${key}`);
  return !((wanted.in && !wanted.in.includes(status)) || (wanted.not !== undefined && status === wanted.not) || wanted.notIn?.includes(status));
}

test("the prompt reads the lessons the owner approved and no others: not a waiting card, not a rejected or a retired one", async () => {
  const day = new Date("2026-11-06T10:00:00Z");
  const row = (id: string, status: string, question: string, answer: string, sku: string | null = null) => ({ id, status, question, answer, sku, decidedAt: status === "active" ? day : null, createdAt: day });
  const table = [
    row("A-active", "active", "გარანტია აქვს?", "დიახ, გარანტია აქვს."),
    row("P1-needs-ok", "pending", "მიწოდება რამდენ დღეში ხდება?", "მიწოდება ერთ დღეში ხდება."),
    row("P2-blocked", "pending", "გადარიცხვით შეიძლება გადახდა?", "დიახ, ბანკით გადარიცხვაც შეიძლება."),
    row("P3-product", "pending", "მეხსიერების ბარათი მოყვება?", "დიახ, მოყვება.", "solar-4g"),
    row("R-rejected", "rejected", "დღეს მოიტანთ?", "დიახ, დღესვე."),
    row("T-retired", "retired", "ფერი რა აქვს?", "თეთრია."),
  ];
  const wheres: unknown[] = [];
  const findMany = (async (args: { where?: StatusWhere }) => (wheres.push(args?.where), table.filter((r) => statusAllowed(r.status, args?.where)))) as AnyFn;
  await stubbed(prisma.botLesson, "findMany", findMany, async () => {
    const lessons = await listActiveLessonsForPrompt();
    assert.deepEqual(lessons.map((l) => l.id), ["A-active"]);
    assert.deepEqual(wheres, [{ status: "active" }], "the one filter that keeps a waiting card out of every customer's prompt");
    const general = formatGeneralLessons(lessons) ?? "";
    assert.ok(general.includes("გარანტია აქვს"));
    for (const waiting of ["ერთ დღეში", "გადარიცხვაც", "დღესვე", "თეთრია"]) assert.ok(!general.includes(waiting), waiting);
    assert.equal(lessonLinesBySku(lessons).size, 0, "the waiting product card is not under its product either");
  });
});

test("a card the owner rejected, or a lesson he retired, is still compared with: the same answer is never offered as new", async () => {
  const table = [
    { id: "11111111-aaaa-4aaa-8aaa-111111111111", status: "rejected", question: "ა?", answer: "ბ.", sku: null },
    { id: "44444444-dddd-4ddd-8ddd-444444444444", status: "retired", question: "გ?", answer: "დ.", sku: null },
    { id: "22222222-bbbb-4bbb-8bbb-222222222222", status: "active", question: "ე?", answer: "ვ.", sku: null },
    { id: "33333333-cccc-4ccc-8ccc-333333333333", status: "pending", question: "ზ?", answer: "თ.", sku: null },
  ];
  const wheres: unknown[] = [];
  const findMany = (async (args: { where?: StatusWhere }) => (wheres.push(args?.where), table.filter((r) => statusAllowed(r.status, args?.where)))) as AnyFn;
  const loaded = await stubbed(prisma.botLesson, "findMany", findMany, () => allLessons());
  assert.deepEqual(wheres, [undefined], "no filter on status at all: every lesson, whatever its status");
  assert.deepEqual(loaded.map((l) => l.status).sort(), ["active", "pending", "rejected", "retired"]);
});

test("what the learner spent more than 24 hours ago does not count against today's cap", async () => {
  const now = new Date("2026-11-06T12:00:00Z");
  const table = [
    { costUsd: 5, updatedAt: new Date(now.getTime() - 30 * 3_600_000) },
    { costUsd: 0.25, updatedAt: new Date(now.getTime() - 1 * 3_600_000) },
  ];
  const since = new Date(now.getTime() - 24 * 3_600_000);
  const wheres: unknown[] = [];
  const aggregate = (async (args: { where?: { updatedAt?: { gte?: Date } } }) => {
    wheres.push(args?.where);
    const w = args?.where;
    // Fail closed: only a window on updatedAt is understood; anything else changes what "spent today" means.
    if (!w || Object.keys(w).some((key) => key !== "updatedAt") || Object.keys(w.updatedAt ?? {}).some((key) => key !== "gte") || !(w.updatedAt?.gte instanceof Date)) {
      throw new Error(`spentSince asked for something other than updatedAt >= since: ${JSON.stringify(w)}`);
    }
    const from = w.updatedAt.gte;
    return { _sum: { costUsd: table.filter((s) => s.updatedAt >= from).reduce((sum, s) => sum + s.costUsd, 0) } };
  }) as AnyFn;
  assert.equal(await stubbed(prisma.botLessonScan, "aggregate", aggregate, () => spentSince(since)), 0.25);
  assert.deepEqual(wheres, [{ updatedAt: { gte: since } }]);
});

for (const status of ["rejected", "retired"] as const) {
  test(`a ${status} lesson cannot be approved without being reopened first, and the card stays as it was`, async () => {
    const card = stored({ status });
    await withDb([card], async (db) => {
      const err = await refusal(review({ id: card.id }));
      assert.deepEqual([err.code, err.message], ["bad_transition", `A ${status} lesson has to be reopened before it can be approved.`]);
      assert.equal(db.get(card.id).status, status);
      assert.deepEqual(db.calls.filter((call) => call.startsWith("write")), []);
      assert.equal((await review({ id: card.id, action: "reopen" })).lesson.status, "pending");
      assert.equal((await review({ id: card.id })).lesson.status, "active");
    });
  });
}

test("a repeat counts on the lesson it repeats, and never moves 'last said' backwards", async () => {
  const lessons = new Map([["l1", { seenCount: 1, lastSeenAt: new Date("2026-11-06T09:00:00Z") }]]);
  const tx = {
    $executeRaw: async () => 0,
    botLessonScan: {
      findUnique: async () => null,
      findFirst: async () => null,
      create: async ({ data }: { data: Record<string, unknown> }) => ({ id: "scan-new", ...data }),
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => ({ id: where.id, ...data }),
      deleteMany: async () => ({ count: 0 }),
    },
    botLesson: {
      updateMany: async ({ where, data }: { where: { id: string; lastSeenAt?: { lt: Date } }; data: { seenCount?: { increment: number }; lastSeenAt?: Date } }) => {
        const row = lessons.get(where.id);
        if (!row || (where.lastSeenAt && !(row.lastSeenAt < where.lastSeenAt.lt))) return { count: 0 };
        if (data.seenCount) row.seenCount += data.seenCount.increment;
        if (data.lastSeenAt) row.lastSeenAt = data.lastSeenAt;
        return { count: 1 };
      },
    },
  };
  const client = prisma as unknown as { $transaction: unknown };
  const real = client.$transaction;
  client.$transaction = async (fn: (t: unknown) => Promise<unknown>) => fn(tx);
  try {
    const write = { conversationId: "t_1", ownerMessageIds: ["k1"], outcome: "known" as const, items: [], creates: [], repeats: ["l1"], model: "m", costUsd: 0.01, promptVersion: PROMPT_VERSION };
    assert.equal((await saveScan({ ...write, turnKey: "k1", turnAt: new Date("2026-11-06T10:00:00Z") })).saved, true);
    assert.deepEqual([lessons.get("l1")!.seenCount, lessons.get("l1")!.lastSeenAt.toISOString()], [2, "2026-11-06T10:00:00.000Z"]);
    await saveScan({ ...write, turnKey: "k2", ownerMessageIds: ["k2"], turnAt: new Date("2026-11-06T08:00:00Z") });
    assert.deepEqual([lessons.get("l1")!.seenCount, lessons.get("l1")!.lastSeenAt.toISOString()], [3, "2026-11-06T10:00:00.000Z"]);
  } finally {
    client.$transaction = real;
  }
});

test("the To-do row counts only the cards waiting for the owner, and the oldest of those", async () => {
  const day = 86_400_000;
  const now = Date.now();
  const rows = [
    { status: "pending", lane: "ready", createdAt: new Date(now - 1 * day) },
    { status: "pending", lane: "needs_ok", createdAt: new Date(now - 2 * day) },
    { status: "pending", lane: "blocked", createdAt: new Date(now - 3 * day) },
    { status: "active", lane: "ready", createdAt: new Date(now - 60 * day) },
    { status: "rejected", lane: "needs_ok", createdAt: new Date(now - 90 * day) },
    { status: "retired", lane: "blocked", createdAt: new Date(now - 120 * day) },
  ];
  const groupBy = (async (args: { where?: StatusWhere }) => {
    const kept = rows.filter((r) => statusAllowed(r.status, args?.where));
    return [...new Set(kept.map((r) => r.lane))].map((lane) => {
      const mine = kept.filter((r) => r.lane === lane);
      return { lane, _count: { _all: mine.length }, _min: { createdAt: new Date(Math.min(...mine.map((r) => r.createdAt.getTime()))) } };
    });
  }) as AnyFn;
  const counts = await stubbed(prisma.botLesson, "groupBy", groupBy, () => pendingLessonCounts());
  assert.deepEqual([counts.total, counts.ready, counts.needsOk, counts.blocked], [3, 1, 1, 1]);
  assert.equal(counts.oldestCreatedAt?.getTime(), now - 3 * day, "the oldest waiting card, not the oldest card ever made");
});

// ─── SWITCH-2 of the review of 7 Nov: the lessons switch reads the spellings every other switch reads ─────

/** What an operator types into .env in an incident: BOT_LESSONS=off used to leave every lesson in the prompt. */
const OFF_SPELLINGS = ["0", "off", "OFF", "Off", "false", "FALSE", "no", "No", " off ", "0 ", " 0", "\toff\n"];
/** On, unset, empty or not a word the switch knows: the lessons stay in the prompt (a typo must not switch them off). */
const STAY_ON_SPELLINGS = [undefined, "", "   ", "1", "on", "ON", "true", "yes", "maybe", "disabled", "2", "of"];

test("BOT_LESSONS takes every lesson out of the prompt in any off spelling, without reading a row", async () => {
  const keep = process.env.BOT_LESSONS;
  const lesson = { id: "a", question: "?", answer: "!", sku: null, decidedAt: null, createdAt: NOW };
  // Counted, not asserted inside the loader: listActiveLessonsForPrompt catches whatever the loader throws
  // and answers no lessons, so a loader that fails the test from inside it makes the test pass.
  let reads = 0;
  const load = async () => {
    reads += 1;
    return [lesson];
  };
  try {
    for (const spelling of OFF_SPELLINGS) {
      process.env.BOT_LESSONS = spelling;
      assert.deepEqual(await listActiveLessonsForPrompt(load), [], JSON.stringify(spelling));
    }
    assert.equal(reads, 0, "no lesson row is read while the switch is off");
  } finally {
    if (keep === undefined) delete process.env.BOT_LESSONS;
    else process.env.BOT_LESSONS = keep;
  }
});

test("BOT_LESSONS left on, empty or mistyped keeps the lessons in the prompt: only an off spelling switches them off", async () => {
  const keep = process.env.BOT_LESSONS;
  const lesson = { id: "a", question: "?", answer: "!", sku: null, decidedAt: null, createdAt: NOW };
  const realWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(" "));
  resetSwitchWarnings();
  try {
    for (const spelling of STAY_ON_SPELLINGS) {
      if (spelling === undefined) delete process.env.BOT_LESSONS;
      else process.env.BOT_LESSONS = spelling;
      assert.deepEqual(await listActiveLessonsForPrompt(async () => [lesson]), [lesson], JSON.stringify(spelling));
    }
    // A word the switch does not know is not silent: the operator who typed it reads it in the log, once.
    process.env.BOT_LESSONS = "disabled";
    await listActiveLessonsForPrompt(async () => [lesson]);
    const typo = warnings.filter((line) => line.includes('BOT_LESSONS="disabled"'));
    assert.equal(typo.length, 1, warnings.join(" | "));
    assert.match(typo[0]!, /stays on/);
    assert.equal(warnings.filter((line) => line.includes("BOT_LESSONS=\"on\"") || line.includes("BOT_LESSONS=\"1\"")).length, 0, "an on spelling is not a typo");
  } finally {
    console.warn = realWarn;
    resetSwitchWarnings();
    if (keep === undefined) delete process.env.BOT_LESSONS;
    else process.env.BOT_LESSONS = keep;
  }
});

// ─── R2-LEARN-5 of the second review: a card reworded into the reverse of a live lesson is judged against it ──────

/** Two answers about one thing that differ in a negation: the code's own check (core/lint.ts contradicts) says they contradict. */
const CARD_GOES_IN = "ბარათი კამერაში სლოტში ჩაიდება უკანა პანელზე ხრახნის გარეშე მარტივად.";
const CARD_DOES_NOT = "ბარათი კამერაში სლოტში არ ჩაიდება უკანა პანელზე ხრახნის გარეშე მარტივად.";
/** Nine content words, one of them swapped for another: 8 of 10 in common, the overlap at which the wording alone says "the same". */
const CARD_FRONT = "ბარათი კამერაში სლოტში ჩაიდება წინა პანელზე ხრახნის გარეშე მარტივად.";

test("a waiting card edited into the reverse of a lesson the bot uses is refused like a card made that way, and settled the same ways", async () => {
  const live = stored({ status: "active", question: "ბარათი სად ჩაიდება?", answer: CARD_GOES_IN, decidedBy: "owner", decidedAt: at("2026-11-01T08:00:00Z") });
  const card = stored({ question: "ბარათი სად იდება?", answer: "ბარათი კამერაში სლოტში ჩაიდება უკანა პანელზე ხრახნის გარეშე და მარტივად.", lane: "needs_ok" });
  await withDb([live, card], async (db) => {
    // The card as it was made: nothing stood against it, and a plain approval of it as it is goes through the way it always did.
    const reverse = { edit: { answer: CARD_DOES_NOT } };
    const err = await refusal(review({ id: card.id, ...reverse }));
    assert.deepEqual([err.code, err.details.conflicts?.map((c) => [c.with, c.ref, c.why])], ["conflicts", [["lesson", live.id, REVERSES_WHY]]]);
    assert.match(err.message, /It contradicts lesson 00000000/);
    assert.deepEqual([db.get(card.id).status, db.get(live.id).status], ["pending", "active"]);
    assert.deepEqual(db.calls.filter((call) => call.startsWith("write")), []);

    // Replace it: the new wording is live and the old lesson retired, in one step.
    const replaced = await review({ id: card.id, ...reverse, replaceLessonIds: [live.id] });
    assert.deepEqual([replaced.lesson.status, replaced.lesson.answer, db.get(live.id).status], ["active", CARD_DOES_NOT, "retired"]);
  });
  const live2 = stored({ status: "active", question: "ბარათი სად ჩაიდება?", answer: CARD_GOES_IN, decidedBy: "owner", decidedAt: at("2026-11-01T08:00:00Z") });
  const card2 = stored({ question: "ბარათი სად იდება?", answer: "ბარათი კამერაში სლოტში ჩაიდება უკანა პანელზე ხრახნის გარეშე და მარტივად.", lane: "needs_ok" });
  await withDb([live2, card2], async (db) => {
    // ...or approve it anyway, on a note: both stay, and the card says what it went over.
    const kept = await review({ id: card2.id, edit: { answer: CARD_DOES_NOT }, override: true, note: "the card is now the other way round" });
    assert.equal(kept.lesson.decisionNote, `${OVERRIDE_NOTE_PREFIX}lesson ${live2.id.slice(0, 8)}: «the card is now the other way round»`);
    assert.deepEqual([db.get(card2.id).status, db.get(live2.id).status], ["active", "active"]);
    // The record of what it was approved over is on the card.
    assert.deepEqual(db.get(card2.id).conflicts, [{ with: "lesson", ref: live2.id, why: REVERSES_WHY }]);
  });
});

test("the re-check is the code's own question: one word swapped counts, another product's lesson and a lesson nobody uses do not", async () => {
  const live = stored({ status: "active", answer: CARD_GOES_IN, sku: "solar-4g", decidedAt: at("2026-11-01T08:00:00Z") });
  const waiting = (over: Partial<Stored> = {}) => stored({ answer: "ბარათი სადმე ჩაიდება კამერაში.", sku: "solar-4g", lane: "needs_ok", ...over });
  const swapCard = waiting();
  await withDb([live, swapCard], async () => {
    // "front" for "back" in a long answer: swapsAWord, found as in decide(): "this may correct it".
    const err = await refusal(review({ id: swapCard.id, edit: { answer: CARD_FRONT } }));
    assert.deepEqual(err.details.conflicts?.map((c) => [c.ref, c.why]), [[live.id, SWAPS_WHY]]);
  }, ["solar-4g"]);
  const otherProduct = waiting({ sku: null });
  await withDb([live, otherProduct], async () => {
    assert.equal((await review({ id: otherProduct.id, edit: { answer: CARD_DOES_NOT } })).lesson.status, "active", "the whole shop is another scope than the solar camera");
  }, ["solar-4g"]);
  for (const status of ["retired", "rejected", "pending"] as const) {
    const gone = stored({ status, answer: CARD_GOES_IN, sku: "solar-4g" });
    const card = waiting();
    await withDb([gone, card], async () => {
      assert.equal((await review({ id: card.id, edit: { answer: CARD_DOES_NOT } })).lesson.status, "active", `a ${status} lesson stands in nobody's way`);
    }, ["solar-4g"]);
  }
  // Filing a card under the product of a live lesson is a change too, whatever the words.
  const moved = stored({ answer: CARD_DOES_NOT, sku: null, lane: "needs_ok" });
  await withDb([live, moved], async () => {
    assert.equal((await refusal(review({ id: moved.id, edit: { sku: "solar-4g" } }))).code, "conflicts");
  }, ["solar-4g"]);
});

test("a card nobody changed is judged by the conflicts it carries, not read again; a lesson in use is not judged again on an edit", async () => {
  const live = stored({ status: "active", answer: CARD_GOES_IN, decidedAt: at("2026-11-01T08:00:00Z") });
  const card = stored({ answer: CARD_DOES_NOT, lane: "needs_ok" });
  await withDb([live, card], async (db) => {
    assert.equal((await review({ id: card.id })).lesson.status, "active", "the conflict check is made when the card is made (decide); only a change sends it back to it");
    assert.equal(db.get(live.id).status, "active");
    // Both are in use now. Rewording one of them is not refused for what it was approved next to (judgeConflicts: a lesson in use is let through once).
    assert.equal((await review({ id: card.id, edit: { answer: "ბარათი კამერაში სლოტში არ ჩაიდება უკანა პანელზე ხრახნის გარეშე, აჩვენეთ ვიდეოში." } })).lesson.status, "active");
  });
});

test("the job never activates a ready card that reverses a lesson the bot uses, and says why on the card", async () => {
  const live = stored({ status: "active", answer: CARD_GOES_IN, decidedAt: at("2026-11-01T08:00:00Z") });
  const ready = stored({ answer: CARD_DOES_NOT, lane: "ready" });
  await withDb([live, ready], async (db) => {
    assert.deepEqual(await activateReadyLesson(ready.id, "Applied automatically", NOW), { activated: false, reason: "conflicts" });
    assert.deepEqual([db.get(ready.id).status, db.get(ready.id).decidedBy], ["pending", null]);
  });
  // With nothing in use that it reverses, the same card goes live.
  const alone = stored({ answer: CARD_DOES_NOT, lane: "ready" });
  await withDb([alone], async () => assert.deepEqual(await activateReadyLesson(alone.id, "Applied automatically", NOW), { activated: true }));
});

test("the re-check costs nothing where nothing changed: an unchanged approval is still one read, one write and the two sums of the budget", async () => {
  const plain = stored({ lane: "needs_ok" });
  await withDb([plain], async (db) => {
    // Counted on the client itself: `calls` only holds the single-row reads and writes.
    let lists = 0;
    const real = db.tx.botLesson.findMany;
    db.tx.botLesson.findMany = async (args: { where?: Filter }) => (lists++, real(args));
    await review({ id: plain.id });
    assert.deepEqual(db.calls.slice(1), ["read", "write"]);
    assert.equal(lists, 2, "the budget is summed twice (the room check, and the figure handed back): nothing else was listed");
  });
  const reworded = stored({ lane: "needs_ok" });
  await withDb([reworded], async (db) => {
    let lists = 0;
    const real = db.tx.botLesson.findMany;
    db.tx.botLesson.findMany = async (args: { where?: Filter }) => (lists++, real(args));
    await review({ id: reworded.id, edit: { answer: "მიწოდებას ორი სამუშაო დღე სჭირდება." } });
    assert.equal(lists, 3, "a reworded card is read against the lessons in use once more");
  });
});

// ─── R2-LEARN-5: two cards of one sitting that say the opposite point at each other, from the first write ──────────────

type CreatedRow = { data: Record<string, unknown> };

/** saveScan against a recording client: what each card was written with. */
async function savedWith(creates: Parameters<typeof saveScan>[0]["creates"]): Promise<CreatedRow[]> {
  const written: CreatedRow[] = [];
  const tx = {
    $executeRaw: async () => 0,
    botLessonScan: {
      findUnique: async () => null,
      findFirst: async () => null,
      create: async ({ data }: { data: Record<string, unknown> }) => ({ id: "scan-new", ...data }),
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => ({ id: where.id, ...data }),
      deleteMany: async () => ({ count: 0 }),
    },
    botLesson: {
      create: async (args: CreatedRow & { select?: unknown }) => (written.push({ data: args.data }), { id: args.data.id as string }),
      updateMany: async () => ({ count: 0 }),
    },
  };
  const client = prisma as unknown as { $transaction: unknown };
  const real = client.$transaction;
  client.$transaction = async (fn: (t: unknown) => Promise<unknown>) => fn(tx);
  try {
    const items = creates.map((create) => ({ action: "create" as const, reason: create.lane, ownerQuote: create.lesson.ownerQuote }));
    const result = await saveScan({ turnKey: "k1", conversationId: "t_1", ownerMessageIds: ["k1"], turnAt: NOW, outcome: "lesson", items, creates, repeats: [], model: "m", costUsd: 0.01, promptVersion: PROMPT_VERSION });
    assert.equal(result.saved, true);
    assert.deepEqual(result.saved && result.lessonIds, written.map((row) => row.data.id));
  } finally {
    client.$transaction = real;
  }
  return written;
}

const newCard = (answer: string, over: { opposes?: number[]; conflicts?: { with: "faq"; ref: string; why: string }[] } = {}) => ({
  item: 0,
  lane: "needs_ok" as const,
  risks: ["unverified_conflict"],
  lesson: { question: "ბარათი სად ჩაიდება?", answer, sku: null, kind: "fact" as const, conflicts: over.conflicts ?? [], conversationId: "t_1", ownerMessageIds: ["k1"], ownerQuote: "x", customerQuote: null, botSaid: null, relation: "no_bot_answer" as const, confidence: 0.9 },
  ...(over.opposes ? { opposes: over.opposes } : {}),
});

test("saveScan writes two opposed cards with ids of its own and a pointer to each other in the very write that creates them", async () => {
  const written = await savedWith([newCard(CARD_GOES_IN, { opposes: [1] }), newCard(CARD_DOES_NOT, { opposes: [0] }), newCard("ბარათი ცალკე იყიდება.")]);
  const [first, second, alone] = written.map((row) => row.data);
  assert.ok(typeof first!.id === "string" && typeof second!.id === "string" && first!.id !== second!.id);
  assert.deepEqual(first!.conflicts, [{ with: "lesson", ref: second!.id, why: SAME_SITTING_WHY }]);
  assert.deepEqual(second!.conflicts, [{ with: "lesson", ref: first!.id, why: SAME_SITTING_WHY }]);
  assert.equal(alone!.conflicts, Prisma.DbNull, "a card that opposes nobody is written as before");
  // What the model reported stays, the pointers come after it; a card that points at itself or at nothing gets none.
  const kept = await savedWith([newCard(CARD_GOES_IN, { opposes: [0, 7, 1], conflicts: [{ with: "faq", ref: "2", why: "x" }] }), newCard(CARD_DOES_NOT)]);
  assert.deepEqual((kept[0]!.data.conflicts as { with: string }[]).map((c) => c.with), ["faq", "lesson"]);
  assert.equal(kept[1]!.data.conflicts, Prisma.DbNull);
});

test("of two cards that oppose each other the first approval goes through and the second then needs a replacement or a note", async () => {
  const [first, second] = (await savedWith([newCard(CARD_GOES_IN, { opposes: [1] }), newCard(CARD_DOES_NOT, { opposes: [0] })])).map((row) => row.data);
  const cards = [first!, second!].map((data) => stored({ id: data.id as string, question: data.question as string, answer: data.answer as string, lane: "needs_ok", conflicts: data.conflicts as never }));
  await withDb(cards, async (db) => {
    // Both are waiting: neither stands in the other's way yet, so the owner may approve either.
    assert.equal((await review({ id: cards[0]!.id })).lesson.status, "active");
    // Now the other one is a card that reverses a lesson in use.
    const err = await refusal(review({ id: cards[1]!.id }));
    assert.deepEqual([err.code, err.details.conflicts?.map((c) => c.ref)], ["conflicts", [cards[0]!.id]]);
    assert.deepEqual([db.get(cards[0]!.id).status, db.get(cards[1]!.id).status], ["active", "pending"]);
    const swapped = await review({ id: cards[1]!.id, replaceLessonIds: [cards[0]!.id] });
    assert.deepEqual([swapped.lesson.status, db.get(cards[0]!.id).status], ["active", "retired"]);
  });
});

// ─── R2-LEARN-1: approving the new card over the stale lesson must not leave the card that waited beside it a plain approval ──

test("the card that waited beside a stale lesson is refused once the new card has replaced it", async () => {
  const stale = stored({ status: "active", question: "მიწოდება რამდენ დღეში ხდება?", answer: "მიწოდება ხდება 2-3 სამუშაო დღეში.", decidedBy: "owner", decidedAt: at("2026-11-01T08:00:00Z") });
  const waiting = stored({ question: "მიწოდება რამდენ დღეში ხდება?", answer: "მიწოდება ხდება 3-4 სამუშაო დღეში.", lane: "blocked", conflicts: [{ with: "lesson", ref: stale.id, why: "3-4 days against 2-3" }] });
  const newer = stored({
    question: "მიწოდება რამდენ დღეში ხდება?",
    answer: "კურიერი შეკვეთას 1-2 სამუშაო დღეში მოგიტანთ.",
    lane: "blocked",
    // decide() keeps the waiting card on it now: a stale lesson no longer hides a conflict beside it.
    conflicts: [{ with: "lesson", ref: stale.id, why: "1-2 days against 2-3" }, { with: "lesson", ref: waiting.id, why: "1-2 days against 3-4" }],
  });
  await withDb([stale, waiting, newer], async (db) => {
    assert.equal((await review({ id: newer.id, replaceLessonIds: [stale.id] })).lesson.status, "active");
    assert.deepEqual(db.get(waiting.id).conflicts, [
      { with: "lesson", ref: stale.id, why: "3-4 days against 2-3" },
      { with: "lesson", ref: newer.id, why: "1-2 days against 3-4" },
    ]);
    const err = await refusal(review({ id: waiting.id }));
    assert.deepEqual([err.code, err.details.conflicts?.map((c) => c.ref)], ["conflicts", [newer.id]]);
    assert.deepEqual(liveAnswers(db, [stale.id, waiting.id, newer.id]), [newer.id]);
  });
});

// ─── R2-LEARN-6 at approval: a price hidden by an invisible character is refused ────────────────────────────────

test("an edit that hides an amount behind a zero-width space is refused at approval like the plain one", async () => {
  const card = stored({ lane: "needs_ok" });
  await withDb([card], async (db) => {
    for (const hidden of ["მიწოდება 10 ლა\u{200B}რი ღირს და ორ დღეში მოგივა.", "მიწოდება １０ ლარი ღირს და ორ დღეში მოგივა.", "დაგვირეკეთ 592\u{200B}221\u{200B}684 ნომერზე"]) {
      const err = await refusal(review({ id: card.id, edit: { answer: hidden } }));
      assert.equal(err.code, "lint", hidden);
    }
    assert.equal(db.get(card.id).status, "pending");
    assert.equal((await review({ id: card.id, edit: { answer: "მიწოდებას ორი დღე სჭირდება." } })).lesson.status, "active");
  });
});

// ─── T2-TRANSITIONS: which status moves the store allows, one row for each (status, action) ───────────────────────────

type Outcome = { to: LessonStatusName; changed: boolean } | { refused: "bad_transition" };
type LessonStatusName = "pending" | "active" | "rejected" | "retired";

/**
 * What the code does today for every pair. A move to the state a lesson is already in changes nothing and is no error (a double
 * click, two tabs); a move the table does not allow is refused and writes nothing. 'rejected' means "never offered again", so a
 * live lesson is retired, not rejected: the table has no row from active to rejected, and none that takes a lesson out of use but retire.
 */
const TRANSITIONS: Record<LessonStatusName, Record<"approve" | "reject" | "retire" | "reopen", Outcome>> = {
  pending: {
    approve: { to: "active", changed: true },
    reject: { to: "rejected", changed: true },
    retire: { refused: "bad_transition" },
    reopen: { to: "pending", changed: false },
  },
  active: {
    approve: { to: "active", changed: false },
    reject: { refused: "bad_transition" },
    retire: { to: "retired", changed: true },
    reopen: { refused: "bad_transition" },
  },
  rejected: {
    approve: { refused: "bad_transition" },
    reject: { to: "rejected", changed: false },
    retire: { refused: "bad_transition" },
    reopen: { to: "pending", changed: true },
  },
  retired: {
    approve: { refused: "bad_transition" },
    reject: { refused: "bad_transition" },
    retire: { to: "retired", changed: false },
    reopen: { to: "pending", changed: true },
  },
};

for (const status of Object.keys(TRANSITIONS) as LessonStatusName[]) {
  for (const action of Object.keys(TRANSITIONS[status]) as ("approve" | "reject" | "retire" | "reopen")[]) {
    test(`lesson status ${status}, asked to ${action}: ${"refused" in TRANSITIONS[status][action] ? "refused, nothing written" : (TRANSITIONS[status][action] as { changed: boolean }).changed ? "moves" : "already so, nothing written"}`, async () => {
      const expected = TRANSITIONS[status][action];
      const card = stored({ status, decidedBy: status === "pending" ? null : "owner", decidedAt: status === "pending" ? null : at("2026-11-01T08:00:00Z") });
      await withDb([card], async (db) => {
        if ("refused" in expected) {
          const err = await refusal(review({ id: card.id, action }));
          assert.equal(err.code, expected.refused);
          assert.equal(db.get(card.id).status, status);
          assert.deepEqual(db.calls.filter((call) => call.startsWith("write")), []);
          return;
        }
        const result = await review({ id: card.id, action });
        assert.deepEqual([result.lesson.status, result.changed], [expected.to, expected.changed]);
        assert.equal(db.get(card.id).status, expected.to);
        assert.equal(db.calls.filter((call) => call.startsWith("write")).length, expected.changed ? 1 : 0);
      });
    });
  }
}
