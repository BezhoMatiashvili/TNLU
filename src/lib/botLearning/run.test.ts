import { test } from "node:test";
import assert from "node:assert/strict";
import Anthropic from "@anthropic-ai/sdk";
import { ModelError } from "@/lib/competitors/models";
import { SHORT_RUNNING_GUARD_MS, type SyncRunStore } from "@/lib/sync/runAll";
import type { ExistingLesson } from "./core/decide";
import { CODE_RULES, type KnowledgeSnapshot } from "./core/prompt";
import { Extraction, type Generalisation, type LessonCandidate } from "./core/schema";
import type { SourceRow } from "./core/sources";
import { DAILY_CAP_USD, LEARNING_EFFORT, LEARNING_MODEL, LearningModelError, callStructured, costUsdOf, learningProvider, openRouterModel } from "./model";
import {
  AUTO_APPLY_MAX_AGE_MS,
  BOT_LEARNING_SYNC_TYPE,
  LEARNING_FLOOR,
  LOOKBACK_MS,
  RUN_DEADLINE_MS,
  TOO_OLD_NOTE,
  extractVia,
  learnFromOwnerReplies,
  runLogOf,
  type ExtractFn,
  type GeneraliseFn,
  type LearnOptions,
  type LearningDb,
} from "./run";
import { MAX_SCAN_ATTEMPTS, isSettled, listActiveLessonsForPrompt, type ScanWrite } from "./store";
import type { BotLearningToggle } from "./toggle";

const NOW = new Date("2026-11-06T12:00:00Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const ago = (ms: number) => new Date(NOW.getTime() - ms);

const SNAPSHOT: KnowledgeSnapshot = {
  faqs: [{ n: 1, q: "მიწოდება", a: "მოგაწვდით 2-3 სამუშაო დღეში." }],
  ownerInstructions: null,
  products: [
    { sku: "solar-4g", name: "Solar-panel 4G camera", nameKa: "მზის პანელიანი 4G კამერა", aliases: [], kind: "item", priceGel: 250, facts: "Outdoor camera.", contents: [], family: "solar-4g", accessory: false },
  ],
  rules: [...CODE_RULES],
};

const OWNER_LINE = "მზის პანელზე ან ამ დამტენზე შეაერთებთ და დატოვებთ, შუქი თუ არ იქნება კამერა ბატარეაზე იმუშავებს";
const ANSWER = "კამერას მზის პანელზე ან დამტენზე შეაერთებთ და დატოვებთ: შუქი თუ არ იქნება, ბატარეაზე იმუშავებს.";
/** Harmless closing words (none is in the lexicon of core/lint.ts). */
const OWN_WORDS = ["მშვიდად", "თავისუფლად", "უპრობლემოდ", "ჩვეულებრივად", "მარტივად", "თამამად", "პირდაპირ"];

type StoredScan = { turnKey: string; ownerMessageIds: string[]; outcome: string; attempts: number; promptVersion: number; costUsd: number; updatedAt: Date; items: unknown; errorMessage: string | null };
type StoredLesson = ExistingLesson & { lane: string; note: string | null; seenCount: number; scanId: string };

/** The job's whole storage in memory. */
function fakeDb(toggle: BotLearningToggle = { enabled: true, autoApply: false, changedAt: null, changedBy: null }) {
  const messages: SourceRow[] = [];
  const chats = new Map<string, { platform: string; participantName: string | null }>();
  const scans = new Map<string, StoredScan>();
  const lessons: StoredLesson[] = [];
  const state = { testIds: [] as string[], botReplyIds: new Set<string>(), broadcasts: [] as { messageId: string | null; conversationId: string | null; text: string | null }[], activation: "ok" as "ok" | string, clock: NOW };
  let seq = 0;
  const say = (conversationId: string, senderType: string, messageText: string | null, at: Date, messageId = `m${++seq}`) => {
    if (!chats.has(conversationId)) chats.set(conversationId, { platform: "facebook", participantName: "Lali Beridze" });
    messages.push({ messageId, conversationId, senderType, messageText, createdTime: at });
    return messageId;
  };
  const db: LearningDb = {
    toggle: async () => toggle,
    testConversationIds: async () => state.testIds,
    pageRowsSince: async (since, ids) =>
      messages.filter((m) => m.senderType === "page_human" && m.createdTime >= since && (!ids || ids.includes(m.conversationId))),
    chats: async (ids) => ids.flatMap((id) => (chats.has(id) ? [{ conversationId: id, ...chats.get(id)! }] : [])),
    messagesFor: async (ids, since) => messages.filter((m) => ids.includes(m.conversationId) && m.createdTime >= since),
    botReplyMessageIds: async (ids) => ids.filter((id) => state.botReplyIds.has(id)),
    broadcastsSince: async () => state.broadcasts,
    orderDetails: async () => [],
    scanLedger: async () => [...scans.values()],
    lessons: async () => lessons.map(({ id, status, question, answer, sku }) => ({ id, status, question, answer, sku })),
    spentSince: async (since) => [...scans.values()].filter((s) => s.updatedAt >= since).reduce((sum, s) => sum + s.costUsd, 0),
    saveScan: async (write: ScanWrite) => {
      const existing = scans.get(write.turnKey);
      if (existing && isSettled(existing)) return { saved: false, reason: "already_examined" };
      const scanId = `scan:${write.turnKey}`;
      const lessonIds = write.creates.map((create) => {
        const id = `lesson-${lessons.length + 1}`;
        lessons.push({ id, status: "pending", lane: create.lane, question: create.lesson.question, answer: create.lesson.answer, sku: create.lesson.sku, note: null, seenCount: 1, scanId });
        return id;
      });
      for (const id of write.repeats) lessons.find((l) => l.id === id)!.seenCount += 1;
      scans.set(write.turnKey, {
        turnKey: write.turnKey,
        ownerMessageIds: write.ownerMessageIds,
        outcome: write.outcome,
        attempts: (existing?.attempts ?? 0) + 1,
        promptVersion: write.promptVersion,
        costUsd: (existing?.costUsd ?? 0) + (write.costUsd ?? 0),
        updatedAt: state.clock,
        items: write.items,
        errorMessage: null,
      });
      return { saved: true, scanId, lessonIds };
    },
    saveScanError: async (write) => {
      const existing = scans.get(write.turnKey);
      if (existing && isSettled(existing)) return null;
      const attempts = (existing && existing.promptVersion >= write.promptVersion ? existing.attempts : 0) + 1;
      scans.set(write.turnKey, {
        turnKey: write.turnKey,
        ownerMessageIds: write.ownerMessageIds,
        outcome: "error",
        attempts,
        promptVersion: write.promptVersion,
        costUsd: (existing?.costUsd ?? 0) + (write.costUsd ?? 0),
        updatedAt: state.clock,
        items: null,
        errorMessage: write.errorMessage,
      });
      return attempts;
    },
    addScanCost: async (scanId, usd) => {
      const scan = [...scans.values()].find((s) => `scan:${s.turnKey}` === scanId);
      if (scan) scan.costUsd += usd;
    },
    activateReadyLesson: async (id) => {
      const lesson = lessons.find((l) => l.id === id);
      if (!lesson || lesson.status !== "pending" || lesson.lane !== "ready") return { activated: false, reason: "not_ready" };
      if (state.activation !== "ok") return { activated: false, reason: state.activation };
      lesson.status = "active";
      return { activated: true };
    },
    noteLesson: async (id, note) => {
      const lesson = lessons.find((l) => l.id === id);
      if (lesson) lesson.note = note;
    },
  };
  /**
   * A chat about the solar camera in which the owner typed one answer, `quietMin` minutes ago. Each
   * chat's line ends in a word of its own: the same sentence in three chats would be a saved reply.
   */
  const chat = (id: string, quietMin = 60, ownerLine = `${OWNER_LINE} ${OWN_WORDS[chats.size % OWN_WORDS.length]}`) => {
    const base = ago((quietMin + 30) * MIN);
    say(id, "page_human", "Lali Beridze replied to an ad.", base);
    say(id, "page_human", "გამარჯობა Lali! 👋 მზის პანელიანი 4G კამერა", new Date(base.getTime() + 1_000));
    say(id, "customer", "ადგილზე უნდა ვცხოვრობდე?", new Date(base.getTime() + 5 * MIN));
    return say(id, "page_human", ownerLine, ago(quietMin * MIN), `owner:${id}`);
  };
  return { db, messages, chats, scans, lessons, state, say, chat };
}

function fakeRuns() {
  const rows: { id: string; syncType: string; finish: Parameters<SyncRunStore["finish"]>[1] | null }[] = [];
  let busy: Date | null = null;
  const runs: Pick<SyncRunStore, "claim" | "finish"> = {
    claim: async (syncType) => {
      if (busy) return { runningSince: busy };
      rows.push({ id: `run-${rows.length + 1}`, syncType, finish: null });
      return { id: rows[rows.length - 1]!.id };
    },
    finish: async (id, outcome) => {
      rows.find((r) => r.id === id)!.finish = outcome;
    },
  };
  return { runs, rows, setBusy: (at: Date | null) => (busy = at) };
}

function candidate(over: Partial<LessonCandidate> = {}): LessonCandidate {
  return {
    question: "კამერა მუდმივად დამტენზე შეიძლება იყოს შეერთებული?",
    answer: ANSWER,
    sku: "solar-4g",
    skuEvidenceLine: 2,
    kind: "fact",
    ownerLines: [4],
    customerLine: 3,
    botLine: null,
    relation: "no_bot_answer",
    ownerAddsContent: true,
    touches: [],
    timeLimited: false,
    customerSpecific: false,
    alreadyKnown: { where: "none", ref: null },
    conflicts: [],
    sameAsLessonId: null,
    confidence: 0.9,
    ...over,
  };
}

/** A model that proposes one lesson per sitting from its examined line, for $0.03. */
function fakeExtract(make: (input: Parameters<ExtractFn>[0]) => Extraction = () => ({ lessons: [candidate()], ignored: [] })) {
  const calls: Parameters<ExtractFn>[0][] = [];
  const extract: ExtractFn = async (input) => {
    calls.push(input);
    return { data: make(input), model: "claude-sonnet-5-5", costUsd: 0.03 };
  };
  return { extract, calls };
}

const CLEAN: Generalisation = { supported: true, addedClaims: [], generalizes: true, staleRisk: false, wrongProductRisk: false, note: "ok" };
const quiet = { warn: () => undefined, error: () => undefined };

function run(env: ReturnType<typeof fakeDb>, extract: ExtractFn, over: Partial<LearnOptions> = {}, runs = fakeRuns()) {
  return learnFromOwnerReplies({
    limit: 8,
    now: NOW,
    db: env.db,
    extractImpl: extract,
    snapshotImpl: async () => SNAPSHOT,
    runs: runs.runs,
    log: quiet,
    ...over,
  });
}

test("a sitting becomes one scan and one waiting card; a second run does nothing", async () => {
  const env = fakeDb();
  env.chat("t_1");
  const { extract, calls } = fakeExtract();
  const runs = fakeRuns();
  const first = await run(env, extract, {}, runs);
  assert.deepEqual(
    { examined: first.examined, lessons: first.lessons, activated: first.activated, remaining: first.remaining, costUsd: first.costUsd, error: first.error },
    { examined: 1, lessons: 1, activated: 0, remaining: 0, costUsd: 0.03, error: null },
  );
  assert.deepEqual(env.lessons.map((l) => [l.status, l.lane, l.answer]), [["pending", "ready", ANSWER]]);
  assert.deepEqual([...env.scans.values()].map((s) => [s.turnKey, s.ownerMessageIds, s.outcome, s.attempts]), [["owner:t_1", ["owner:t_1"], "lesson", 1]]);
  // What the model was shown: the excerpt with the examined line marked, the lessons so far after the stable block.
  assert.equal(calls.length, 1);
  assert.ok(calls[0]!.user.includes('"examine":true'));
  assert.ok(calls[0]!.system.includes("PRODUCTS"));
  assert.equal(calls[0]!.systemTail, "LESSONS SO FAR\n(none yet)");
  assert.deepEqual(calls[0]!.window.productsNamed, ["solar-4g"]);
  assert.deepEqual(runs.rows.map((r) => [r.syncType, r.finish?.status, r.finish?.recordsSynced, r.finish?.rawLog?.usd]), [[BOT_LEARNING_SYNC_TYPE, "success", 1, 0.03]]);

  const second = await run(env, extract, {}, runs);
  assert.deepEqual({ candidates: second.candidates, examined: second.examined, costUsd: second.costUsd }, { candidates: 0, examined: 0, costUsd: 0 });
  assert.equal(calls.length, 1, "no second model call");
  assert.equal(env.lessons.length, 1);
});

test("ready stays a waiting card unless the owner switched automatic lessons on and the second check passes", async () => {
  const outcome = async (toggle: Partial<BotLearningToggle>, generalise: GeneraliseFn, prepare: (env: ReturnType<typeof fakeDb>) => void = () => undefined) => {
    const env = fakeDb({ enabled: true, autoApply: false, changedAt: null, changedBy: null, ...toggle });
    env.chat("t_1");
    prepare(env);
    const result = await run(env, fakeExtract().extract, { generaliseImpl: generalise });
    return { status: env.lessons[0]!.status, note: env.lessons[0]!.note, activated: result.activated, cost: result.costUsd, scanCost: [...env.scans.values()][0]!.costUsd };
  };
  let asked = 0;
  const pass: GeneraliseFn = async ({ system, user }) => {
    asked += 1;
    assert.ok(system.includes("wrongProductRisk"));
    assert.ok(user.includes(OWNER_LINE) && !user.includes("ადგილზე უნდა ვცხოვრობდე"), "the owner's lines, no customer text");
    return { data: CLEAN, model: "claude-sonnet-5-5", costUsd: 0.01 };
  };
  // Automatic lessons off: not even asked.
  assert.deepEqual(await outcome({ autoApply: false }, pass), { status: "pending", note: null, activated: 0, cost: 0.03, scanCost: 0.03 });
  assert.equal(asked, 0);
  // Learning itself off (a run by hand): autoApply alone does not apply anything.
  assert.equal((await outcome({ enabled: false, autoApply: true }, pass)).status, "pending");
  assert.equal(asked, 0);
  // Both on and the check passes: live, and the check's cost is on the scan row.
  assert.deepEqual(await outcome({ autoApply: true }, pass), { status: "active", note: null, activated: 1, cost: 0.04, scanCost: 0.04 });
  assert.equal(asked, 1);
  // The check says no.
  const no = await outcome({ autoApply: true }, async () => ({ data: { ...CLEAN, staleRisk: true, note: "depends on a promotion" }, model: "m", costUsd: 0.01 }));
  assert.deepEqual([no.status, no.note, no.activated], ["pending", "Not applied automatically: depends on a promotion", 0]);
  // The check errors: the card waits, the run goes on.
  const failed = await outcome({ autoApply: true }, async () => Promise.reject(new LearningModelError("cut off twice", false, 0.02)));
  assert.deepEqual([failed.status, failed.activated, failed.cost], ["pending", 0, 0.05]);
  assert.match(failed.note ?? "", /the second check failed \(cut off twice\)/);
  // The budget is full: stays pending.
  const full = await outcome({ autoApply: true }, pass, (env) => (env.state.activation = "over_budget"));
  assert.deepEqual([full.status, full.note], ["pending", "Not applied automatically: over_budget"]);
});

test("only a ready card is ever checked: one that needs the owner's OK is never applied", async () => {
  const env = fakeDb({ enabled: true, autoApply: true, changedAt: null, changedBy: null });
  env.chat("t_1");
  let asked = 0;
  const result = await run(env, fakeExtract(() => ({ lessons: [candidate({ touches: ["warranty_or_returns"] })], ignored: [] })).extract, {
    generaliseImpl: async () => (asked++, { data: CLEAN, model: "m", costUsd: 0 }),
  });
  assert.deepEqual([env.lessons[0]!.lane, env.lessons[0]!.status, asked, result.activated], ["needs_ok", "pending", 0, 0]);
});

test("a failed sitting is tried again on later runs, three times in all, then counts as examined", async () => {
  const env = fakeDb();
  env.chat("t_1");
  let calls = 0;
  const failing: ExtractFn = async () => {
    calls += 1;
    throw new LearningModelError("lessons: the reply did not match", false, 0.01);
  };
  for (let attempt = 1; attempt <= MAX_SCAN_ATTEMPTS; attempt++) {
    const result = await run(env, failing);
    assert.deepEqual([result.failed, result.examined, result.error, result.costUsd], [1, 0, null, 0.01]);
    assert.deepEqual([...env.scans.values()].map((s) => [s.outcome, s.attempts]), [["error", attempt]]);
  }
  assert.equal(MAX_SCAN_ATTEMPTS, 3);
  const after = await run(env, failing);
  assert.deepEqual([after.candidates, after.failed, calls], [0, 0, 3]);
  // A sitting that failed twice is still learned when the third try works.
  const again = fakeDb();
  again.chat("t_2");
  await run(again, failing);
  await run(again, failing);
  const ok = await run(again, fakeExtract().extract);
  assert.deepEqual([ok.lessons, [...again.scans.values()][0]!.outcome, [...again.scans.values()][0]!.attempts], [1, "lesson", 3]);
});

test("the model unreachable stops the run and uses up no try", async () => {
  const env = fakeDb();
  env.chat("t_1", 90);
  env.chat("t_2", 60);
  let calls = 0;
  const runs = fakeRuns();
  const result = await run(env, async () => ((calls += 1), Promise.reject(new LearningModelError("Anthropic API error 401: invalid x-api-key", true))), {}, runs);
  assert.deepEqual([calls, result.failed, result.examined, env.scans.size], [1, 0, 0, 0]);
  assert.match(result.error ?? "", /401/);
  assert.equal(runs.rows[0]!.finish?.status, "error");
  assert.equal((await run(env, fakeExtract().extract)).examined, 2, "both sittings are still there for the next run");
});

test("the daily cap stops the run; what was spent in the last 24 hours counts", async () => {
  const env = fakeDb();
  for (const id of ["t_1", "t_2", "t_3"]) env.chat(id, 60 + Number(id.slice(2)));
  const { extract, calls } = fakeExtract();
  const result = await run(env, extract, { dailyCapUsd: 0.05 });
  assert.deepEqual([result.examined, result.stoppedForBudget, result.remaining, calls.length], [2, true, 1, 2]);
  assert.match(result.stopReason ?? "", /\$0\.05 cap/);
  // The next run starts over the cap: nothing is examined until the day rolls on.
  const next = await run(env, extract, { dailyCapUsd: 0.05 });
  assert.deepEqual([next.examined, next.stoppedForBudget, next.spentBeforeUsd, calls.length], [0, true, 0.06, 2]);
  env.state.clock = new Date(NOW.getTime() + 25 * HOUR);
  for (const scan of env.scans.values()) scan.updatedAt = ago(25 * HOUR);
  assert.equal((await run(env, extract, { dailyCapUsd: 0.05 })).examined, 1);
  assert.equal(DAILY_CAP_USD({}), 1);
  assert.equal(DAILY_CAP_USD({ BOT_LEARNING_DAILY_USD: "2.5" }), 2.5);
  assert.equal(DAILY_CAP_USD({ BOT_LEARNING_DAILY_USD: "lots" }), 1);
});

test("a card made earlier in a run is what a later sitting is compared with", async () => {
  const env = fakeDb();
  env.chat("t_1", 120);
  env.chat("t_2", 60);
  const { extract, calls } = fakeExtract();
  const result = await run(env, extract);
  assert.deepEqual([result.examined, result.lessons, result.repeats], [2, 1, 1]);
  assert.deepEqual(env.lessons.map((l) => l.seenCount), [2]);
  assert.match(calls[1]!.systemTail, /\[lesson-1\] pending — solar-4g — Q: /);
  assert.deepEqual([...env.scans.values()].map((s) => s.outcome), ["lesson", "known"]);
});

test("sittings are examined oldest first, a few per run; a run stops starting new ones at its deadline", async () => {
  const env = fakeDb();
  env.chat("t_new", 30);
  env.chat("t_old", 300);
  env.chat("t_mid", 100);
  // Nothing is proposed: this test is about which sittings are examined, and when.
  const { extract, calls } = fakeExtract(() => ({ lessons: [], ignored: [] }));
  const first = await run(env, extract, { limit: 2 });
  assert.deepEqual([first.candidates, first.examined, first.remaining], [3, 2, 1]);
  assert.deepEqual(calls.map((c) => c.window.conversationId), ["t_old", "t_mid"]);
  let elapsed = 0;
  const late = await run(env, async (input) => ((elapsed = 10 * MIN), extract(input)), { elapsedMs: () => elapsed, deadlineMs: 8 * MIN });
  assert.equal(late.examined, 1);
  const env2 = fakeDb();
  env2.chat("a", 200);
  env2.chat("b", 100);
  const stopped = await run(env2, async (input) => ((elapsed = 10 * MIN), extract(input)), { elapsedMs: () => elapsed, deadlineMs: 8 * MIN });
  assert.deepEqual([stopped.examined, stopped.remaining], [0, 2]);
  assert.match(stopped.stopReason ?? "", /stopped after 8 minutes/);
});

test("what the owner did not type is never examined: notices, greetings, broadcasts, the bot's rows, templates", async () => {
  const env = fakeDb();
  const base = ago(3 * HOUR);
  env.say("t_1", "page_human", "Lali Beridze replied to an ad.", base);
  env.say("t_1", "page_human", "გამარჯობა Lali! 👋 მზის პანელიანი 4G კამერა", new Date(base.getTime() + 1_000));
  env.say("t_1", "customer", "ფასი?", new Date(base.getTime() + MIN));
  env.say("t_1", "page_bot", "გამარჯობა 😊 მხოლოდ დღეს გვაქვს ფასდაკლება: 220 ₾", new Date(base.getTime() + 10 * MIN));
  env.say("t_1", "page_human", "Claude-ის გაგზავნილი შეთავაზება მხოლოდ თქვენთვის", new Date(base.getTime() + 20 * MIN), "m_mcp");
  env.say("t_1", "page_human", "ბოტის პასუხი რომელიც ადამიანის სახელით ინახება", new Date(base.getTime() + 30 * MIN), "m_misfiled");
  env.say("t_1", "page_human", null, new Date(base.getTime() + 40 * MIN));
  env.state.broadcasts.push({ messageId: "m_mcp", conversationId: "t_1", text: "Claude-ის გაგზავნილი შეთავაზება მხოლოდ თქვენთვის" });
  env.state.botReplyIds.add("m_misfiled");
  const preset = "მარტივად 😊 მოგვწერეთ სახელი, ტელეფონის ნომერი და მისამართი";
  for (const id of ["t_1", "t_2", "t_3"]) {
    env.say(id, "customer", "როგორ შევუკვეთო?", new Date(base.getTime() + 50 * MIN));
    env.say(id, "page_human", preset, new Date(base.getTime() + 60 * MIN));
  }
  const { extract, calls } = fakeExtract();
  const result = await run(env, extract);
  assert.deepEqual([result.candidates, result.waiting, calls.length, env.scans.size], [0, 0, 0, 0]);
});

test("website chats, test chats and a sitting younger than 20 minutes are left alone", async () => {
  const env = fakeDb();
  env.chat("web:abc");
  env.chat("t_site");
  env.chats.get("t_site")!.platform = "website";
  env.chat("verify-bundle-1");
  env.chat("t_owner_test");
  env.state.testIds = ["t_owner_test"];
  env.chat("t_fresh", 19);
  const { extract, calls } = fakeExtract();
  const result = await run(env, extract);
  assert.deepEqual([result.candidates, result.waiting, calls.length], [0, 1, 0]);
  const later = await run(env, extract, { now: new Date(NOW.getTime() + 2 * MIN) });
  assert.deepEqual([later.examined, calls[0]?.window.conversationId], [1, "t_fresh"]);
});

test("nothing before the floor is examined or shown, whatever --since says; the look-back is 14 days", async () => {
  assert.equal(LEARNING_FLOOR.toISOString(), "2026-10-25T00:00:00.000Z");
  assert.equal(LOOKBACK_MS, 14 * 24 * HOUR);
  const env = fakeDb();
  const before = new Date(LEARNING_FLOOR.getTime() - HOUR);
  env.say("t_1", "customer", "ძველი კითხვა ფლორამდე", new Date(before.getTime() - MIN));
  env.say("t_1", "page_human", "ძველი პასუხი რომელიც შეიძლება ძველი ბოტის იყოს", before, "old");
  env.say("t_1", "customer", "ახალი კითხვა", new Date(LEARNING_FLOOR.getTime() + HOUR));
  env.say("t_1", "page_human", OWNER_LINE, new Date(LEARNING_FLOOR.getTime() + 2 * HOUR), "new");
  const { extract, calls } = fakeExtract(() => ({ lessons: [], ignored: [] }));
  const result = await run(env, extract, { since: new Date("2026-01-01T00:00:00Z") });
  assert.equal(result.examined, 1);
  assert.deepEqual([...env.scans.values()].map((s) => s.ownerMessageIds), [["new"]]);
  assert.equal(calls[0]!.user.includes("ფლორამდე"), false);
  assert.equal(calls[0]!.user.includes("ძველი პასუხი"), false);
  // --since later than the floor narrows it further.
  const env2 = fakeDb();
  env2.chat("t_2", 26 * 60);
  assert.equal((await run(env2, extract, { since: ago(24 * HOUR) })).candidates, 0);
  assert.equal((await run(env2, extract, { since: ago(27 * HOUR) })).candidates, 1);
});

test("a dry run writes nothing; without the model it only lists the sittings", async () => {
  const env = fakeDb({ enabled: true, autoApply: true, changedAt: null, changedBy: null });
  env.chat("t_1");
  const runs = fakeRuns();
  const { extract, calls } = fakeExtract();
  const listed = await run(env, extract, { noModel: true }, runs);
  assert.deepEqual([listed.dryRun, listed.candidates, listed.sittings.length, listed.sittings[0]!.outcome, calls.length], [true, 1, 1, "listed", 0]);
  assert.ok(listed.sittings[0]!.window.lines.some((line) => line.target));
  // Counted, not asserted inside the call: the run catches whatever the second check throws and notes the card, so a call that
  // fails the test from inside it cannot fail the test. With automatic lessons on, a dry run must still ask nothing, activate
  // nothing and write no note.
  const asked = { generalise: 0, activate: 0, note: 0 };
  env.db.activateReadyLesson = async () => (asked.activate++, { activated: false });
  env.db.noteLesson = async () => void asked.note++;
  const dry = await run(env, extract, { dryRun: true, generaliseImpl: async () => (asked.generalise++, { data: CLEAN, model: "m", costUsd: 0 }) }, runs);
  assert.deepEqual([dry.lessons, dry.sittings[0]!.lessonIds, dry.sittings[0]!.decisions[0]!.action, calls.length], [1, ["dry-1"], "create", 1]);
  assert.deepEqual([env.scans.size, env.lessons.length, runs.rows.length], [0, 0, 0]);
  assert.deepEqual([asked.generalise, asked.activate, asked.note, dry.activated], [0, 0, 0, 0]);
});

test("a run stands down while another is in flight; a crash still closes its sync row", async () => {
  const env = fakeDb();
  env.chat("t_1");
  const runs = fakeRuns();
  runs.setBusy(ago(5 * MIN));
  const { extract, calls } = fakeExtract();
  const busy = await run(env, extract, {}, runs);
  assert.deepEqual([busy.busySince, calls.length, busy.examined], [ago(5 * MIN), 0, 0]);
  runs.setBusy(null);
  const broken = { ...env.db, pageRowsSince: async () => Promise.reject(new Error("db down")) };
  await assert.rejects(run(env, extract, { db: broken }, runs), /db down/);
  assert.deepEqual([runs.rows[0]!.finish?.status, runs.rows[0]!.finish?.errorMessage], ["error", "db down"]);
  assert.deepEqual(Object.keys(runLogOf(busy)).sort(), ["activated", "failed", "ignored", "known", "lessons", "remaining", "repeats", "sittings", "stoppedForBudget", "usd", "waiting"]);
});

// ─── model.ts ────────────────────────────────────────────────────────────────────────────

test("cost comes from the usage and a small price table; an unknown model is priced as the dearest", () => {
  const usage = { input_tokens: 1_000_000, output_tokens: 100_000, cache_read_input_tokens: 2_000_000, cache_creation_input_tokens: 400_000 };
  assert.equal(costUsdOf("claude-sonnet-5-5", usage), 2 + 1 + 0.4 + 1);
  assert.equal(costUsdOf("claude-opus-5-5", usage), 4 + 2 + 0.4 + 2);
  assert.equal(costUsdOf("claude-haiku-5-5", { input_tokens: 1_000_000, output_tokens: 1_000_000 }), 0.6);
  assert.equal(costUsdOf("claude-sonnet-5-5-20260930", { input_tokens: 5_000, output_tokens: 1_500 }), 0.025);
  assert.equal(costUsdOf("some-new-model", { input_tokens: 1_000_000, output_tokens: 0 }), 4);
});

test("the model, the effort and the provider come from the environment", () => {
  assert.deepEqual([LEARNING_MODEL({}), LEARNING_EFFORT({}), learningProvider({})], ["claude-sonnet-5-5", "medium", "openrouter"]);
  assert.equal(LEARNING_MODEL({ BOT_LEARNING_MODEL: "claude-opus-5-5" }), "claude-opus-5-5");
  assert.equal(LEARNING_EFFORT({ BOT_LEARNING_EFFORT: "high" }), "high");
  assert.equal(LEARNING_EFFORT({ BOT_LEARNING_EFFORT: "extreme" }), "medium");
  assert.equal(learningProvider({ ANTHROPIC_API_KEY: "k" }), "anthropic");
  assert.equal(learningProvider({ BOT_LEARNING_ANTHROPIC_API_KEY: "k" }), "anthropic");
  assert.equal(learningProvider({ ANTHROPIC_API_KEY: "k", BOT_LEARNING_PROVIDER: "openrouter" }), "openrouter");
  assert.equal(openRouterModel({}), "anthropic/claude-sonnet-5.5");
  assert.equal(openRouterModel({ BOT_LEARNING_MODEL: "claude-opus-5-5" }), "anthropic/claude-opus-5.5");
  assert.equal(openRouterModel({ BOT_LEARNING_MODEL: "google/gemini-3.8-flash-20260902" }), "google/gemini-3.8-flash-20260902");
  assert.equal(openRouterModel({ BOT_LEARNING_OPENROUTER_MODEL: "anthropic/claude-sonnet-5.5-20260930" }), "anthropic/claude-sonnet-5.5-20260930");
});

type Canned = { status?: number; body: unknown };

/** An Anthropic client whose fetch never leaves the process: it records each request and answers from `replies`. */
function fakeAnthropic(replies: Canned[]) {
  const requests: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
  const client = new Anthropic({
    apiKey: "test-key",
    maxRetries: 0,
    fetch: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requests.push({ url, headers: new Headers(init?.headers as HeadersInit), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      const reply = replies[Math.min(requests.length, replies.length) - 1]!;
      return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200, headers: { "content-type": "application/json" } });
    },
  });
  return { client, requests };
}

const message = (text: string, over: Record<string, unknown> = {}) => ({
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "claude-sonnet-5-5",
  content: [{ type: "text", text }],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 5_000, output_tokens: 1_500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  ...over,
});
const ARGS = { schema: Extraction, schemaName: "lessons", system: "STABLE", systemTail: "LESSONS SO FAR", user: "<chat></chat>" };
const EMPTY = JSON.stringify({ lessons: [], ignored: [] });

test("the Anthropic call: two system blocks with the stable one cached, a schema, adaptive thinking, fallbacks", async () => {
  const { client, requests } = fakeAnthropic([{ body: message(EMPTY) }]);
  const result = await callStructured(ARGS, { client, env: { BOT_LEARNING_EFFORT: "high" } });
  assert.deepEqual(result.data, { lessons: [], ignored: [] });
  assert.deepEqual([result.model, result.costUsd, result.provider], ["claude-sonnet-5-5", 0.025, "anthropic"]);
  assert.equal(requests.length, 1);
  const { url, headers, body } = requests[0]!;
  assert.ok(url.startsWith("https://api.anthropic.com/v1/messages"), url);
  assert.match(headers.get("anthropic-beta") ?? "", /server-side-fallback-2026-07-01/);
  assert.equal(body.model, "claude-sonnet-5-5");
  assert.deepEqual(body.system, [
    { type: "text", text: "STABLE", cache_control: { type: "ephemeral" } },
    { type: "text", text: "LESSONS SO FAR" },
  ]);
  assert.deepEqual(body.messages, [{ role: "user", content: "<chat></chat>" }]);
  assert.deepEqual(body.thinking, { type: "adaptive" });
  assert.equal(body.fallbacks, "default");
  assert.equal(body.tools, undefined, "the call has no tools");
  const config = body.output_config as { effort: string; format: { type: string; schema: { type: string }; parse?: unknown } };
  assert.deepEqual([config.effort, config.format.type, config.format.schema.type, config.format.parse], ["high", "json_schema", "object", undefined]);
  assert.equal(body.max_tokens, 8_000);
  // A model without server-side fallbacks is not sent the parameter.
  const haiku = fakeAnthropic([{ body: message(EMPTY, { model: "claude-haiku-5-5" }) }]);
  await callStructured(ARGS, { client: haiku.client, env: { BOT_LEARNING_MODEL: "claude-haiku-5-5" } });
  assert.equal(haiku.requests[0]!.body.fallbacks, undefined);
});

test("a declined, cut-off or malformed reply is this sitting's failure and still costs; an API error is the setup's", async () => {
  const failure = async (replies: Canned[]) => {
    const { client, requests } = fakeAnthropic(replies);
    const err = await callStructured(ARGS, { client, env: {} }).then(
      () => assert.fail("should have thrown"),
      (e: unknown) => e as LearningModelError,
    );
    assert.ok(err instanceof LearningModelError, String(err));
    return { message: err.message, systemic: err.systemic, costUsd: err.costUsd, calls: requests.length, lastMaxTokens: requests[requests.length - 1]!.body.max_tokens };
  };
  const declined = await failure([{ body: message("", { stop_reason: "refusal", stop_details: { type: "refusal", category: "cyber", explanation: null } }) }]);
  assert.deepEqual([declined.systemic, declined.costUsd, declined.calls], [false, 0.025, 1]);
  assert.match(declined.message, /declined to answer \(cyber\)/);
  // Cut off: asked once more with twice the room, then given up.
  const cut = await failure([{ body: message('{"lessons": [', { stop_reason: "max_tokens" }) }]);
  assert.deepEqual([cut.systemic, cut.costUsd, cut.calls, cut.lastMaxTokens], [false, 0.05, 2, 16_000]);
  const wrong = await failure([{ body: message(JSON.stringify({ lessons: [{ kind: "opinion" }], ignored: [] })) }]);
  assert.deepEqual([wrong.systemic, wrong.costUsd], [false, 0.025]);
  assert.match(wrong.message, /^lessons: /);
  const notJson = await failure([{ body: message("I could not find any lessons.") }]);
  assert.equal(notJson.systemic, false);
  const badKey = await failure([{ status: 401, body: { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } } }]);
  assert.deepEqual([badKey.systemic, badKey.costUsd, badKey.calls], [true, 0, 1]);
  assert.match(badKey.message, /Anthropic API error 401/);
  // A cut-off reply followed by a good one is a success that cost two calls.
  const { client } = fakeAnthropic([{ body: message("{", { stop_reason: "max_tokens" }) }, { body: message(EMPTY) }]);
  assert.equal((await callStructured(ARGS, { client, env: {} })).costUsd, 0.05);
});

test("without an Anthropic key the call goes to OpenRouter's structured output; no key at all is a setup failure", async () => {
  const seen: Record<string, unknown>[] = [];
  const openRouter = (async (args: Record<string, unknown>) => {
    seen.push(args);
    return { data: { lessons: [], ignored: [] }, model: "anthropic/claude-sonnet-5.5", cost: 0.02, usage: {} };
  }) as never;
  const result = await callStructured(ARGS, { env: { OPENROUTER_API_KEY: "k" }, openRouter });
  assert.deepEqual([result.provider, result.costUsd, result.model], ["openrouter", 0.02, "anthropic/claude-sonnet-5.5"]);
  assert.deepEqual(
    [seen[0]!.model, seen[0]!.system, seen[0]!.schemaName, seen[0]!.reasoning],
    ["anthropic/claude-sonnet-5.5", "STABLE\n\nLESSONS SO FAR", "lessons", { effort: "medium" }],
  );
  const thrown = async (env: Record<string, string>, impl: () => Promise<never>) =>
    callStructured(ARGS, { env, openRouter: impl as never }).then(() => assert.fail("should have thrown"), (e: unknown) => e as LearningModelError);
  assert.equal((await thrown({}, async () => assert.fail("not called"))).systemic, true);
  assert.equal((await thrown({ OPENROUTER_API_KEY: "k" }, async () => Promise.reject(new ModelError("HTTP 503", true)))).systemic, true);
  assert.equal((await thrown({ OPENROUTER_API_KEY: "k" }, async () => Promise.reject(new ModelError("never matched", false)))).systemic, false);
});

// ─── store.ts, the part the reply path calls ─────────────────────────────────────────────

test("the lessons read for the prompt never throws: any failure is no lessons", async () => {
  const lesson = { id: "a", question: "?", answer: "!", sku: null, decidedAt: null, createdAt: NOW };
  assert.deepEqual(await listActiveLessonsForPrompt(async () => [lesson]), [lesson]);
  const original = console.error;
  const logged: unknown[][] = [];
  console.error = (...args: unknown[]) => void logged.push(args);
  try {
    const missingTable = async () => Promise.reject(new Error('relation "bot_lesson" does not exist'));
    assert.deepEqual(await listActiveLessonsForPrompt(missingTable), []);
    assert.deepEqual(await listActiveLessonsForPrompt(missingTable), []);
    assert.equal(logged.length, 1, "logged once, not on every reply");
  } finally {
    console.error = original;
  }
  // Counted, not asserted inside the loader: listActiveLessonsForPrompt catches whatever the loader throws and answers no lessons,
  // so a loader that fails the test from inside it makes the test pass with the switch ignored.
  const keep = process.env.BOT_LESSONS;
  process.env.BOT_LESSONS = "0";
  try {
    let reads = 0;
    assert.deepEqual(
      await listActiveLessonsForPrompt(async () => {
        reads += 1;
        return [lesson];
      }),
      [],
    );
    assert.equal(reads, 0, "not read when switched off");
  } finally {
    if (keep === undefined) delete process.env.BOT_LESSONS;
    else process.env.BOT_LESSONS = keep;
  }
});

// ─── snapshot.ts ─────────────────────────────────────────────────────────────────────────

test("the catalog as the learner sees it: an offer counts as its camera, the card it includes is an accessory; FAQs keep their place", async () => {
  const { parseFaqs, toSnapshotProducts } = await import("./snapshot");
  const row = (sku: string, kind = "item", parts: string[] = []) => ({
    sku,
    name: sku,
    nameKa: null,
    aliases: [],
    description: sku === "solar-4g" ? "  Outdoor camera.  " : null,
    kind,
    salePriceGel: "250.00",
    bundleComponents: parts.map((part) => ({ product: { sku: part } })),
  });
  const products = toSnapshotProducts([row("wifi-indoor"), row("solar-kit", "bundle", ["solar-4g", "sd-64gb"]), row("sd-64gb"), row("solar-4g")]);
  assert.deepEqual(
    products.map((p) => [p.sku, p.kind, p.family, p.accessory, p.contents, p.facts, p.priceGel]),
    [
      ["sd-64gb", "item", "sd-64gb", true, [], null, 250],
      ["solar-4g", "item", "solar-4g", false, [], "Outdoor camera.", 250],
      ["solar-kit", "bundle", "solar-4g", false, ["solar-4g", "sd-64gb"], null, 250],
      ["wifi-indoor", "item", "wifi-indoor", false, [], null, 250],
    ],
  );
  assert.deepEqual(parseFaqs([{ q: " მიწოდება ", a: "2-3 დღე" }, { q: "", a: "x" }, "junk", { q: "გარანტია", a: "1 წელი" }]), [
    { n: 1, q: "მიწოდება", a: "2-3 დღე" },
    { n: 4, q: "გარანტია", a: "1 წელი" },
  ]);
  assert.deepEqual(parseFaqs("not a list"), []);
});

// ─── POISON-1 of the review of 7 Nov: a sitting the model cannot finish, or the save cannot take, must not block the queue ──

const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const PING_OK = message("p", { stop_reason: "max_tokens", usage: { input_tokens: 5, output_tokens: 1 } });

/**
 * An API whose big requests never answer (the SDK's timeout aborts them) and whose one-token request
 * (the ping the learner sends after a timeout) answers as `ping` says.
 */
function slowApi(ping: "ok" | "overloaded") {
  const seen = { big: 0, ping: 0 };
  const fetchImpl: typeof fetch = (_input, init) => {
    const maxTokens = (JSON.parse(String(init?.body)) as { max_tokens: number }).max_tokens;
    if (maxTokens === 1) {
      seen.ping += 1;
      return Promise.resolve(ping === "ok" ? jsonResponse(PING_OK) : jsonResponse({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, 529));
    }
    seen.big += 1;
    return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
  };
  return { client: new Anthropic({ apiKey: "sk-test", fetch: fetchImpl }), seen };
}

/** The real model call for one chat (with an 80 ms timeout standing in for 90 s), the scripted one for the others. */
function slowFor(conversationId: string, client: Anthropic, others: ExtractFn): ExtractFn {
  const real = extractVia({ client, env: {} }, { timeoutMs: 80 });
  return (input) => (input.window.conversationId === conversationId ? real(input) : others(input));
}

test("a call that times out while the API answers is the sitting's own failure: counted, priced, settled after three tries, and the queue behind it moves on", async () => {
  const env = fakeDb();
  env.chat("t_slow", 120);
  env.chat("t_ok1", 90);
  env.chat("t_ok2", 60);
  const { client, seen } = slowApi("ok");
  const good = fakeExtract();
  const extract = slowFor("t_slow", client, good.extract);
  const ticks: number[] = [];
  for (let tick = 1; tick <= 4; tick++) {
    const result = await run(env, extract);
    ticks.push(result.examined);
    assert.equal(result.error, null, `tick ${tick}`);
  }
  const slow = env.scans.get("owner:t_slow")!;
  assert.deepEqual([slow.outcome, slow.attempts], ["error", MAX_SCAN_ATTEMPTS]);
  assert.ok(slow.costUsd >= 0.3 - 1e-9, `its estimated cost is on its scan row, where the cap reads it: ${slow.costUsd}`);
  assert.ok((await env.db.spentSince(new Date(0))) >= 0.3);
  assert.deepEqual(ticks, [2, 0, 0, 0], "the two sittings behind it were examined in the first run, not held up");
  assert.equal(good.calls.length, 2);
  assert.equal(seen.big, 2 * MAX_SCAN_ATTEMPTS, "three runs, the SDK's one retry each; then the sitting is left alone");
  assert.equal(seen.ping, MAX_SCAN_ATTEMPTS);
  assert.match(slow.errorMessage ?? "", /^lessons: no answer within /);
});

test("a timeout in a real outage (the one-token ping fails too) charges nothing, stops the run and uses up no try", async () => {
  const env = fakeDb();
  env.chat("t_slow", 120);
  env.chat("t_ok1", 90);
  const { client, seen } = slowApi("overloaded");
  const good = fakeExtract();
  const extract = slowFor("t_slow", client, good.extract);
  for (let tick = 1; tick <= 3; tick++) {
    const result = await run(env, extract);
    assert.deepEqual([result.examined, result.failed], [0, 0]);
    assert.match(result.error ?? "", /Request timed out/);
  }
  assert.deepEqual([env.scans.size, good.calls.length, seen.ping], [0, 0, 3]);
  assert.equal(await env.db.spentSince(new Date(0)), 0);
});

test("a failure after a paid call (the save throws) is one counted try with its cost, not an exception that leaves the sitting unpriced", async () => {
  const env = fakeDb();
  env.chat("t_boom", 120);
  env.chat("t_ok1", 90);
  const realSave = env.db.saveScan;
  env.db.saveScan = async (write) => {
    if (write.conversationId === "t_boom") throw new Error("invalid input syntax for type json");
    return realSave(write);
  };
  const warnings: string[] = [];
  const good = fakeExtract();
  const examined: number[] = [];
  for (let tick = 1; tick <= 4; tick++) {
    const result = await run(env, good.extract, { log: { warn: (line: string) => void warnings.push(line), error: () => undefined } });
    examined.push(result.examined);
    assert.equal(result.error, null);
  }
  const boom = env.scans.get("owner:t_boom")!;
  assert.deepEqual([boom.outcome, boom.attempts], ["error", MAX_SCAN_ATTEMPTS]);
  assert.ok(boom.costUsd >= 0.09 - 1e-9, `the call that was paid for is on the scan row: ${boom.costUsd}`);
  assert.deepEqual(examined, [1, 0, 0, 0], "the sitting behind it is examined in the very first run");
  assert.equal(warnings.length, MAX_SCAN_ATTEMPTS);
  assert.match(warnings[0]!, /failed after the call \(try 1\): invalid input syntax for type json/);
});

// ─── ENUM-1: one value outside a list must not cost the whole sitting ────────────────────────────

const lessonJson = (over: Record<string, unknown> = {}) => ({
  question: "კამერა მუდმივად დამტენზე შეიძლება იყოს შეერთებული?",
  answer: ANSWER,
  sku: "solar-4g",
  skuEvidenceLine: 2,
  kind: "fact",
  ownerLines: [4],
  customerLine: 3,
  botLine: null,
  relation: "no_bot_answer",
  ownerAddsContent: true,
  touches: [],
  timeLimited: false,
  customerSpecific: false,
  alreadyKnown: { where: "none", ref: null },
  conflicts: [],
  sameAsLessonId: null,
  confidence: 0.92,
  ...over,
});

test("a reply with a value outside its lists is read, not thrown away: the lesson waits for the owner and the owner's line is examined", async () => {
  const env = fakeDb();
  env.chat("t_1", 60);
  const { client } = fakeAnthropic([{ body: message(JSON.stringify({ lessons: [lessonJson({ touches: ["installation"], kind: "feature" })], ignored: [] })) }]);
  const warnings: string[] = [];
  const realWarn = console.warn;
  console.warn = (line: string) => void warnings.push(String(line));
  let result;
  try {
    result = await run(env, extractVia({ client, env: {} }));
  } finally {
    console.warn = realWarn;
  }
  assert.deepEqual([result.examined, result.failed, result.lessons], [1, 0, 1]);
  assert.deepEqual(env.lessons.map((l) => [l.status, l.lane]), [["pending", "needs_ok"]], "never ready: a lesson that had to be read waits");
  assert.equal([...env.scans.values()][0]!.outcome, "lesson");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /lessons\.0\.kind: "feature" read as policy; lessons\.0\.touches\.0: "installation" read as nothing/);
});

test("a reply that does not fit even after that still fails, and says which field and what the model wrote", async () => {
  const { client } = fakeAnthropic([{ body: message(JSON.stringify({ lessons: [lessonJson({ ownerLines: "four", customerLine: 3.5 })], ignored: [] })) }]);
  const err = await extractVia({ client, env: {} })({ system: "S", systemTail: "T", user: "U", window: { conversationId: "t", lines: [], productsNamed: [] } }).then(
    () => assert.fail("should have thrown"),
    (e: unknown) => e as LearningModelError,
  );
  assert.ok(err instanceof LearningModelError && !err.systemic && err.costUsd === 0.025);
  assert.match(err.message, /^lessons: lessons\.0\.ownerLines: .* \(got "four"\), and 1 more$/);
});

test("when every sitting of a run fails, the run's sync row says so, so that get_sync_status stops reporting health", async () => {
  const env = fakeDb();
  env.chat("t_1", 90);
  env.chat("t_2", 60);
  const runs = fakeRuns();
  const result = await run(env, async () => Promise.reject(new LearningModelError("lessons: the reply did not match", false, 0.01)), {}, runs);
  assert.deepEqual([result.examined, result.failed], [0, 2]);
  const finish = runs.rows[0]!.finish!;
  assert.equal(finish.status, "success", "the run itself ran; it is the sittings that failed");
  assert.match(finish.errorMessage ?? "", /^none of the 2 sittings could be examined \(the first: lessons: the reply did not match\)/);
  assert.equal(finish.rawLog?.failed, 2);
  // A run in which some were examined is a plain success: the failures are in its counts.
  const some = fakeDb();
  some.chat("t_1", 90);
  some.chat("t_2", 60);
  const partial = fakeRuns();
  let n = 0;
  await run(some, async (input) => (++n === 1 ? Promise.reject(new LearningModelError("lessons: the reply did not match", false, 0.01)) : fakeExtract().extract(input)), {}, partial);
  assert.equal(partial.rows[0]!.finish!.errorMessage, undefined);
  assert.equal(partial.rows[0]!.finish!.rawLog?.failed, 1);
});

// ─── MUT-14 of the review of 7 Nov: the owner's veto sticks, even with automatic lessons on ──────────

test("a card the owner rejected, or a lesson he retired, is not offered again as new: the same answer is counted on it, nothing goes live", async () => {
  const env = fakeDb({ enabled: true, autoApply: true, changedAt: null, changedBy: null });
  env.chat("t_1");
  // The owner rejected this exact answer on an earlier day; another lesson of his was retired.
  env.lessons.push({ id: "11111111-aaaa-4aaa-8aaa-111111111111", status: "rejected", lane: "ready", question: "კამერა მუდმივად დამტენზე შეიძლება იყოს შეერთებული?", answer: ANSWER, sku: "solar-4g", note: null, seenCount: 1, scanId: "scan:old" });
  env.lessons.push({ id: "44444444-dddd-4ddd-8ddd-444444444444", status: "retired", lane: "ready", question: "სხვა კითხვა?", answer: "სრულიად სხვა პასუხი ბატარეის შესახებ.", sku: "solar-4g", note: null, seenCount: 1, scanId: "scan:old" });
  const { extract } = fakeExtract();
  const result = await run(env, extract, { generaliseImpl: async () => ({ data: CLEAN, model: "m", costUsd: 0 }) });
  assert.deepEqual([result.lessons, result.repeats, result.activated], [0, 1, 0]);
  assert.deepEqual(env.lessons.map((l) => [l.status, l.seenCount]), [["rejected", 2], ["retired", 1]]);
});

test("a reply already in an FAQ is recorded with the FAQ's question as well as its number", async () => {
  const env = fakeDb();
  env.chat("t_1");
  const { extract } = fakeExtract(() => ({ lessons: [candidate({ alreadyKnown: { where: "faq", ref: "1" } })], ignored: [] }));
  await run(env, extract);
  const scan = [...env.scans.values()][0]!;
  assert.deepEqual((scan.items as { reason: string; note?: string }[]).map((item) => [item.reason, item.note]), [["known_faq", "1 «მიწოდება»"]]);
});

// ─── T2-CAP-1 of the second review: the numbers the cap and the run's clock stand on ─────────────────

test("the daily cap reads exactly the last 24 hours: that is the window run.ts hands the store", async () => {
  const env = fakeDb();
  env.chat("t_1");
  const asked: Date[] = [];
  const read = env.db.spentSince;
  env.db.spentSince = async (since) => (asked.push(since), read(since));
  await run(env, fakeExtract().extract);
  assert.deepEqual(asked.map((since) => NOW.getTime() - since.getTime()), [24 * HOUR]);
});

test("a run that starts no sitting after its deadline still ends well inside the 20 minutes its sync row counts as in flight", () => {
  assert.equal(RUN_DEADLINE_MS, 8 * MIN);
  // One sitting begun just before the deadline (a call bounded at 3 minutes, and its second check) must still finish under the guard.
  assert.ok(RUN_DEADLINE_MS + 2 * 3 * MIN <= SHORT_RUNNING_GUARD_MS, "a run could outlive the guard that lets another run start");
});

test("a learner call is bounded at 90 s with one retry unless its caller says otherwise", async () => {
  const seen: { timeout?: number; maxRetries?: number }[] = [];
  const reply = { model: "claude-sonnet-5-5", stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 }, parsed_output: { ok: true, data: { lessons: [], ignored: [] } } };
  const client = {
    beta: { messages: { parse: async (_body: unknown, options: { timeout?: number; maxRetries?: number }) => (seen.push(options), reply) } },
  } as unknown as Anthropic;
  await callStructured({ schema: Extraction, schemaName: "lessons", system: "s", systemTail: "t", user: "u" }, { client, env: {} });
  await callStructured({ schema: Extraction, schemaName: "lessons", system: "s", systemTail: "t", user: "u", timeoutMs: 1_234 }, { client, env: {} });
  assert.deepEqual(seen, [
    { timeout: 90_000, maxRetries: 1 },
    { timeout: 1_234, maxRetries: 1 },
  ]);
});

// ─── R2-LEARN-7: nothing the owner said more than three days ago goes live by itself ──────────────────────────

test("a card made from an owner reply older than three days waits with a note, and is not even sent to the second check; a younger one goes live", async () => {
  assert.equal(AUTO_APPLY_MAX_AGE_MS, 3 * 24 * HOUR);
  assert.equal(TOO_OLD_NOTE, "Not applied automatically: older than 3 days: check it");
  const env = fakeDb({ enabled: true, autoApply: true, changedAt: null, changedBy: null });
  // The backfill of the first run after the switch-on: a reply from 10 days ago, one just over 3 days, one just under, one from an hour ago.
  // Four different facts (the same fact four times would be one card and three repeats), each in the owner's own words.
  const facts = [
    "ბატარეა ზამთარშიც კარგად მუშაობს და სიცივეს უძლებს",
    "ობიექტივი ღამითაც ნათლად ხედავს და გამოსახულება მკაფიოა",
    "აპლიკაცია ტელეფონზე უპრობლემოდ იხსნება და მარტივია",
    "კორპუსი წვიმასაც უძლებს და მტვრისგანაც დაცულია",
  ];
  env.chat("t_ten_days", 10 * 24 * 60, facts[0]);
  env.chat("t_just_over", 3 * 24 * 60 + 5, facts[1]);
  env.chat("t_just_under", 3 * 24 * 60 - 5, facts[2]);
  env.chat("t_fresh", 60, facts[3]);
  const asked: string[] = [];
  const extract = fakeExtract((input) => ({ lessons: [candidate({ answer: `${input.window.lines.find((line) => line.target)!.text}.` })], ignored: [] })).extract;
  const result = await run(env, extract, {
    generaliseImpl: async ({ user }) => {
      asked.push(user);
      return { data: CLEAN, model: "m", costUsd: 0.01 };
    },
  });
  assert.deepEqual([result.examined, result.lessons, result.activated], [4, 4, 2]);
  const byChat = (id: string) => env.lessons.find((lesson) => lesson.scanId === `scan:owner:${id}`)!;
  for (const id of ["t_ten_days", "t_just_over"]) {
    assert.deepEqual([byChat(id).status, byChat(id).lane, byChat(id).note], ["pending", "ready", TOO_OLD_NOTE], id);
  }
  for (const id of ["t_just_under", "t_fresh"]) assert.deepEqual([byChat(id).status, byChat(id).note], ["active", null], id);
  assert.equal(asked.length, 2, "the two old cards cost no second check");
  // The cards were all made: the backfill still reads the whole of the look-back.
  assert.equal(env.scans.size, 4);
});

test("how old a reply is, is the age of the newest line the card cites, and the clock is the run's", async () => {
  const env = fakeDb({ enabled: true, autoApply: true, changedAt: null, changedBy: null });
  env.chat("t_1", 4 * 24 * 60);
  const generalise: GeneraliseFn = async () => ({ data: CLEAN, model: "m", costUsd: 0 });
  const old = await run(env, fakeExtract().extract, { generaliseImpl: generalise });
  assert.deepEqual([old.activated, env.lessons[0]!.status], [0, "pending"]);
  // The same reply, three days and a minute before a later run, with the sitting already examined: nothing more to decide.
  const env2 = fakeDb({ enabled: true, autoApply: true, changedAt: null, changedBy: null });
  env2.chat("t_2", 2 * 24 * 60);
  const young = await run(env2, fakeExtract().extract, { generaliseImpl: generalise });
  assert.deepEqual([young.activated, env2.lessons[0]!.status], [1, "active"]);
  // Not automatic at all: the age changes nothing (and writes nothing).
  const env3 = fakeDb({ enabled: true, autoApply: false, changedAt: null, changedBy: null });
  env3.chat("t_3", 5 * 24 * 60);
  await run(env3, fakeExtract().extract, { generaliseImpl: generalise });
  assert.deepEqual([env3.lessons[0]!.status, env3.lessons[0]!.note], ["pending", null]);
});

// ─── R2-LEARN-5: two opposite answers of one sitting reach the store with where the other will be ───────────

test("two answers of one sitting that say the opposite go to the store with pointers to each other, so each card can name the other", async () => {
  const env = fakeDb();
  env.chat("t_1");
  const writes: ScanWrite[] = [];
  const save = env.db.saveScan;
  env.db.saveScan = async (write) => (writes.push(write), save(write));
  const own = "კამერას მზის პანელზე ან დამტენზე შეაერთებთ და დატოვებთ: შუქი თუ არ იქნება, ბატარეაზე იმუშავებს.";
  const opposite = own.replace("თუ არ იქნება", "თუ არ იქნება არ");
  const { extract } = fakeExtract(() => ({ lessons: [candidate({ answer: own }), candidate({ answer: opposite })], ignored: [] }));
  const result = await run(env, extract);
  assert.equal(result.lessons, 2);
  assert.deepEqual(writes[0]!.creates.map((create) => [create.lane, create.opposes]), [["needs_ok", [1]], ["needs_ok", [0]]]);
  // A sitting whose cards oppose nobody carries no pointer at all.
  const env2 = fakeDb();
  env2.chat("t_2");
  const writes2: ScanWrite[] = [];
  const save2 = env2.db.saveScan;
  env2.db.saveScan = async (write) => (writes2.push(write), save2(write));
  await run(env2, fakeExtract().extract);
  assert.deepEqual(writes2[0]!.creates.map((create) => "opposes" in create), [false]);
});
