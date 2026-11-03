import { test } from "node:test";
import assert from "node:assert/strict";
import { CreditFloorError } from "@/lib/competitors/models";
import { makeIsTestConversation } from "@/lib/dashboard/filters";
import type { Exclusions } from "@/lib/dashboard/orders";
import { factsHashOf, type ChatAnswers } from "@/lib/chatLabels/taxonomy";
import { storedEpisodeStart, type FactsMessageRow, type FactsOrderRow } from "./facts";
import { REPEATED_RETRY_AFTER_MS, RETRY_AFTER_MS, newFailureMemory, type FailureMemory } from "./failures";
import {
  BATCH_SIZE,
  INTERRUPTED_MESSAGE,
  MIN_TRIED_FOR_ERROR,
  QUESTION_TOKENS,
  QUIET_MS,
  closeInterruptedLabelRuns,
  labelChats,
  parseStoredAnswers,
  selectCandidates,
  staleFactsLabels,
  type DecideFn,
  type LabelDb,
  type LabelWrite,
  type RunFinish,
  type StoredLabelHead,
} from "./label";
import type { ChatState } from "./transcript";

const NOW = new Date("2026-11-03T12:00:00Z");
const HOUR = 3_600_000;
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const later = (ms: number) => new Date(NOW.getTime() + ms);

function answers(stage: ChatAnswers["stage"]["choice"] = "request", flags: Partial<Record<"issue" | "needsReply", number>> = {}): ChatAnswers {
  const noul = (p = 0.05) => ({ type: "noul" as const, noul: p });
  return {
    stage: { type: "choice", choice: stage },
    productInterest: { type: "choice", choice: "solar_4g" },
    issue: noul(flags.issue),
    support: noul(),
    needsReply: noul(flags.needsReply),
    wantsInstallation: noul(),
    priceObjection: noul(),
    botMistake: noul(),
  };
}

type Chat = { messages: FactsMessageRow[]; orders: FactsOrderRow[]; participantName: string | null };
/** A stored label; orderFacts as JSON (a label written before episodes stored a bare array). */
type Stored = Omit<LabelWrite, "source" | "orderFacts"> & { source: string; orderFacts: unknown };

/** The whole job's storage in memory: chats in, labels and SyncRuns out. */
function fakeDb(exclusions: Exclusions = { conversationIds: [], orderRefs: [] }) {
  const chats = new Map<string, Chat>();
  const labels = new Map<string, Stored>();
  const runs: { id: string; startedAt: Date; finish: RunFinish | null }[] = [];
  const factUpdates: string[] = [];
  /** Another process's row still "running" (null: none). */
  let inFlight: Date | null = null;
  const closed: { bootedAt: Date; at: Date }[] = [];
  const chat = (id: string) => {
    let c = chats.get(id);
    if (!c) chats.set(id, (c = { messages: [], orders: [], participantName: null }));
    return c;
  };
  const db: LabelDb = {
    exclusions: async () => exclusions,
    messagesFor: async (ids) => ids.flatMap((id) => chats.get(id)?.messages ?? []),
    ordersFor: async (ids) => ids.flatMap((id) => chats.get(id)?.orders ?? []),
    participantNames: async (ids) => ids.flatMap((id) => (chats.has(id) ? [{ conversationId: id, participantName: chats.get(id)!.participantName }] : [])),
    lastMessageTimes: async () =>
      [...chats].flatMap(([conversationId, c]) =>
        c.messages.length ? [{ conversationId, lastMessageAt: new Date(Math.max(...c.messages.map((m) => m.createdTime.getTime()))) }] : [],
      ),
    labelHeads: async () =>
      [...labels.values()].map((l): StoredLabelHead => ({
        conversationId: l.conversationId,
        lastMessageAt: l.lastMessageAt,
        factsHash: l.factsHash,
        customerMessageCount: l.customerMessageCount,
        flags: [...l.flags],
        episodeStart: storedEpisodeStart(l.orderFacts),
      })),
    storedAnswers: async (ids) => new Map(ids.flatMap((id) => (labels.has(id) ? [[id, labels.get(id)!.answers as unknown] as const] : []))),
    chatOrders: async () => [...chats.values()].flatMap((c) => c.orders),
    saveLabel: async (row) => void labels.set(row.conversationId, { ...row }),
    updateFacts: async (row) => {
      factUpdates.push(row.conversationId);
      const label = labels.get(row.conversationId);
      if (label) labels.set(row.conversationId, { ...label, ...row, source: "facts" });
    },
    runInFlight: async (since) => (inFlight && inFlight >= since ? { startedAt: inFlight } : null),
    startRun: async (at) => {
      const id = `run-${runs.length + 1}`;
      runs.push({ id, startedAt: at, finish: null });
      return id;
    },
    finishRun: async (id, finish) => {
      runs.find((r) => r.id === id)!.finish = finish;
    },
    closeInterrupted: async (bootedAt, at) => {
      closed.push({ bootedAt, at });
      if (inFlight && inFlight < bootedAt) {
        inFlight = null;
        return 1;
      }
      return 0;
    },
  };
  const message = (id: string, senderType: string, messageText: string | null, at: Date, rawJson: unknown = {}) =>
    chat(id).messages.push({ conversationId: id, senderType, messageText, rawJson, createdTime: at });
  /** Booked 30 hours ago unless said otherwise: inside the test chats' episodes. */
  const order = (id: string, orderNumber: number, status: string, createdAt: Date = ago(30 * HOUR), customerName: string | null = null) =>
    chat(id).orders.push({
      id: `o-${orderNumber}`,
      orderNumber,
      conversationId: id,
      status,
      source: "bot",
      totalGel: "250",
      createdAt,
      customerName,
      items: [{ quantity: 1, product: { name: "Solar 4G camera" } }],
    });
  const named = (id: string, participantName: string) => void (chat(id).participantName = participantName);
  return { db, chats, labels, runs, factUpdates, closed, message, order, named, setInFlight: (d: Date | null) => (inFlight = d) };
}

/** A decide() fake: records each state, answers `pick(state)`, costs $0.001. */
function fakeDecide(pick: (state: ChatState) => ChatAnswers = () => answers()) {
  const states: ChatState[] = [];
  const decide: DecideFn = async (state) => {
    states.push(state);
    return { answers: pick(state), model: "typesafe/jev-1.13", cost: 0.001 };
  };
  return { decide, states };
}

const plenty = async () => 50;
/** A fresh failure memory per run unless the test passes one: a module-wide one would leak between tests. */
const run = (db: LabelDb, decide: DecideFn, over: Partial<Parameters<typeof labelChats>[0]> = {}) =>
  labelChats({ limit: 100, source: "backfill", now: NOW, db, decideImpl: decide, creditImpl: plenty, failures: newFailureMemory(), ...over });

test("candidates: finished chats (24 quiet hours), tests left out, newest first, relabel only after a newer message", () => {
  const isTestConversation = makeIsTestConversation(["t_owner"]);
  const selection = selectCandidates({
    lastTimes: [
      { conversationId: "t_old", lastMessageAt: ago(30 * 24 * HOUR) },
      { conversationId: "t_new", lastMessageAt: ago(25 * HOUR) },
      { conversationId: "t_edge", lastMessageAt: ago(QUIET_MS) },
      { conversationId: "t_active", lastMessageAt: ago(23 * HOUR) },
      { conversationId: "t_owner", lastMessageAt: ago(48 * HOUR) },
      { conversationId: "verify-bundle-1", lastMessageAt: ago(48 * HOUR) },
      { conversationId: "t_done", lastMessageAt: ago(40 * HOUR) },
      { conversationId: "t_wrote_again", lastMessageAt: ago(26 * HOUR) },
    ],
    labels: new Map([
      ["t_done", { lastMessageAt: ago(40 * HOUR) }],
      ["t_wrote_again", { lastMessageAt: ago(50 * HOUR) }],
    ]),
    isTestConversation,
    now: NOW,
  });
  assert.deepEqual(
    selection.due.map((c) => [c.conversationId, c.relabel]),
    [
      ["t_edge", false],
      ["t_new", false],
      ["t_wrote_again", true],
      ["t_old", false],
    ],
  );
  assert.deepEqual({ test: selection.testChats, notFinished: selection.notFinished, upToDate: selection.upToDate }, { test: 2, notFinished: 1, upToDate: 1 });
});

test("a chat is labelled once, and again only when a newer message arrives (an empty last row too)", async () => {
  const f = fakeDb();
  f.message("t_1", "customer", "მზის კამერა რა ღირს?", ago(30 * HOUR));
  f.message("t_1", "page_bot", "250 ლარი", ago(29 * HOUR));
  // Graph's copy of a photo: no text, but the newest row: the watermark must still cover it.
  f.message("t_1", "customer", "", ago(28 * HOUR), { id: "m", from: { id: "1" }, message: "", created_time: "x" });
  const jev = fakeDecide(() => answers("hot_lead"));

  const first = await run(f.db, jev.decide);
  assert.equal(first.labeled, 1);
  const label = f.labels.get("t_1")!;
  assert.equal(label.category, "hot_lead");
  assert.deepEqual(label.lastMessageAt, ago(28 * HOUR));
  assert.equal(label.messageCount, 3);
  assert.equal(label.customerMessageCount, 1);
  assert.equal(label.source, "backfill");
  assert.equal(label.model, "typesafe/jev-1.13");
  assert.deepEqual(label.orderFacts, { episodeStart: ago(30 * HOUR).toISOString(), orders: [], earlierOrderNumbers: [] });

  const second = await run(f.db, jev.decide);
  assert.equal(second.candidates, 0);
  assert.equal(jev.states.length, 1, "no second Jev call for an unchanged chat");

  f.message("t_1", "customer", "ავიღებ, ნომერი 599 21 38 15", ago(25 * HOUR));
  const third = await run(f.db, jev.decide);
  assert.equal(third.labeled, 1);
  assert.equal(jev.states.length, 2);
  assert.ok(f.labels.get("t_1")!.flags.includes("leftPhone"));
  assert.ok(!JSON.stringify(jev.states[1]).includes("599"), "the phone never reaches Jev");
});

test("orders decide the sale stage; an order delivered later updates the label without Jev", async () => {
  const f = fakeDb();
  f.message("t_1", "customer", "ვიყიდი", ago(30 * HOUR));
  f.order("t_1", 151, "pending");
  const jev = fakeDecide(() => answers("hot_lead", { needsReply: 0.9 }));
  await run(f.db, jev.decide);
  assert.equal(f.labels.get("t_1")!.category, "sale_booked");
  assert.deepEqual(jev.states[0]!.orders, [{ orderNumber: 151, status: "pending", totalGel: 250, items: ["Solar 4G camera"] }]);

  f.chats.get("t_1")!.orders[0]!.status = "delivered";
  const after = await run(f.db, jev.decide);
  assert.equal(after.factsOnly, 1);
  assert.equal(after.labeled, 0);
  assert.equal(jev.states.length, 1, "no model call for a status change");
  const label = f.labels.get("t_1")!;
  assert.equal(label.category, "sale_delivered");
  assert.equal(label.source, "facts");
  assert.deepEqual(label.flags, ["needsReply"], "flags come back from the stored answers");
  assert.equal(label.factsHash, factsHashOf({ orders: [{ orderNumber: 151, status: "delivered", totalGel: 250 }], customerMessageCount: 1, leftPhone: false }));
  assert.deepEqual(label.orderFacts, {
    episodeStart: ago(30 * HOUR).toISOString(),
    orders: [{ orderNumber: 151, status: "delivered", totalGel: 250 }],
    earlierOrderNumbers: [],
  });

  // Nothing changed since: nothing to do.
  const quiet = await run(f.db, jev.decide);
  assert.equal(quiet.factsOnly, 0);
});

test("a buyer from August asking for help in November is support, not a sale again; a new booking then makes it sale_booked", async () => {
  const f = fakeDb();
  f.message("t_1", "customer", "AUGUST: მზის კამერა მინდა", new Date("2026-08-10T09:00:00Z"));
  f.message("t_1", "page_bot", "შეკვეთა გაფორმდა", new Date("2026-08-10T09:05:00Z"));
  f.message("t_1", "customer", "მივიღე, მადლობა", new Date("2026-08-12T15:00:00Z"));
  f.order("t_1", 120, "delivered", new Date("2026-08-10T09:05:00Z"));
  f.message("t_1", "customer", "NOVEMBER: კამერა აღარ იწერს, რა ვქნა?", new Date("2026-11-01T10:00:00Z"));
  f.message("t_1", "page_bot", "გადატვირთეთ აპლიკაცია", new Date("2026-11-01T10:01:00Z"));
  // Jev sees the earlier order and answers support; it would say "request" without it.
  const jev = fakeDecide((state) => answers(state.earlierOrders?.length ? "support" : "request"));

  const first = await run(f.db, jev.decide);
  assert.equal(first.labeled, 1);
  const label = f.labels.get("t_1")!;
  assert.equal(label.category, "support", "the August delivery does not make November's chat a sale");
  assert.equal(label.customerMessageCount, 1, "November's messages only");
  assert.equal(label.messageCount, 5, "every row of the thread");
  assert.deepEqual(label.lastMessageAt, new Date("2026-11-01T10:01:00Z"));
  assert.deepEqual(label.orderFacts, { episodeStart: "2026-11-01T10:00:00.000Z", orders: [], earlierOrderNumbers: [120] });
  const state = jev.states[0]!;
  assert.ok(!JSON.stringify(state).includes("AUGUST"), "the August conversation is not in the transcript");
  assert.deepEqual(state.messages[0], { who: "note", text: "[3 messages from an earlier conversation, until 2026-08-12, not shown]" });
  assert.equal(state.messages[1]!.text, "NOVEMBER: კამერა აღარ იწერს, რა ვქნა?");
  assert.deepEqual(state.orders, []);
  assert.deepEqual(state.earlierOrders, [{ orderNumber: 120, status: "delivered", day: "2026-08-10", items: ["Solar 4G camera"] }]);

  // The next run: the August order must not turn it back into a sale through the facts-only pass.
  const again = await run(f.db, jev.decide);
  assert.equal(again.factsOnly, 0);
  assert.equal(f.labels.get("t_1")!.category, "support");

  // The owner books a second camera for them (no new message): the episode's order decides, without Jev.
  f.order("t_1", 160, "pending", ago(1 * HOUR));
  const booked = await run(f.db, jev.decide);
  assert.equal(booked.factsOnly, 1);
  assert.equal(jev.states.length, 1);
  assert.equal(f.labels.get("t_1")!.category, "sale_booked");
  assert.deepEqual(f.labels.get("t_1")!.orderFacts, {
    episodeStart: "2026-11-01T10:00:00.000Z",
    orders: [{ orderNumber: 160, status: "pending", totalGel: 250 }],
    earlierOrderNumbers: [120],
  });
});

test("a returning customer: a new order in the new conversation is sale_booked; an old lost order leaves Jev's hot lead", async () => {
  const f = fakeDb();
  f.message("t_back", "customer", "პირველი კამერა", new Date("2026-08-01T09:00:00Z"));
  f.order("t_back", 110, "delivered", new Date("2026-08-01T09:30:00Z"));
  f.message("t_back", "customer", "მეორეც მინდა, ბათუმში", new Date("2026-11-01T08:00:00Z"));
  f.order("t_back", 161, "pending", new Date("2026-11-01T08:10:00Z"));
  f.message("t_lost", "customer", "ვიყიდი", new Date("2026-09-01T09:00:00Z"));
  f.order("t_lost", 130, "lost", new Date("2026-09-01T09:10:00Z"));
  f.message("t_lost", "customer", "ისევ მარაგშია? ავიღებ", new Date("2026-11-01T08:00:00Z"));
  await run(f.db, fakeDecide(() => answers("hot_lead")).decide);
  assert.equal(f.labels.get("t_back")!.category, "sale_booked", "not sale_delivered from August");
  assert.deepEqual(f.labels.get("t_back")!.orderFacts, {
    episodeStart: "2026-11-01T08:00:00.000Z",
    orders: [{ orderNumber: 161, status: "pending", totalGel: 250 }],
    earlierOrderNumbers: [110],
  });
  assert.equal(f.labels.get("t_lost")!.category, "hot_lead", "back after the restock: a lead to follow up, not cancelled_lost");
});

test("a new conversation only the shop wrote in (a broadcast nobody answered) is 'other', whatever was bought before", async () => {
  const f = fakeDb();
  f.message("t_1", "customer", "ვიყიდი", new Date("2026-09-01T09:00:00Z"));
  f.order("t_1", 140, "delivered", new Date("2026-09-01T09:10:00Z"));
  f.message("t_1", "page_human", "დღეს 220 ლარად!", new Date("2026-10-31T07:15:00Z"));
  const jev = fakeDecide();
  const result = await run(f.db, jev.decide);
  assert.equal(jev.states.length, 0);
  assert.equal(result.otherNoText, 1);
  assert.equal(f.labels.get("t_1")!.category, "other");
  assert.deepEqual(f.labels.get("t_1")!.orderFacts, { episodeStart: "2026-10-31T07:15:00.000Z", orders: [], earlierOrderNumbers: [140] });
});

test("the customer's name never reaches Jev: the profile name, also in Georgian letters, and the order's name", async () => {
  const f = fakeDb();
  f.named("t_1", "Giorgi Beridze");
  f.message("t_1", "customer", "გიორგი ბერიძე, ქუთაისი, 599 21 38 15", ago(30 * HOUR));
  f.message("t_1", "page_bot", "მადლობა, ნინო კაპანაძის სახელზე გავაფორმე", ago(29 * HOUR));
  f.order("t_1", 151, "pending", ago(29 * HOUR), "ნინო კაპანაძე");
  const jev = fakeDecide();
  await run(f.db, jev.decide);
  const text = JSON.stringify(jev.states[0]);
  for (const leaked of ["გიორგი", "ბერიძე", "ნინო", "კაპანაძ", "599"]) assert.ok(!text.includes(leaked), `${leaked} reached Jev`);
  assert.equal(jev.states[0]!.messages[0]!.text, "[customer] [customer], ქუთაისი, [number]");
  assert.ok(f.labels.get("t_1")!.flags.includes("leftPhone"), "facts read the raw text");
});

test("stored answers that don't fit today's questions are relabelled by Jev, never reused", async () => {
  const f = fakeDb();
  f.message("t_1", "customer", "კამერა მინდა", ago(30 * HOUR));
  f.order("t_1", 160, "cancelled");
  f.labels.set("t_1", {
    conversationId: "t_1",
    category: "hot_lead",
    flags: [],
    productInterest: null,
    answers: { stage: { type: "choice", choice: "browsing" } } as unknown as ChatAnswers,
    orderFacts: { episodeStart: ago(30 * HOUR).toISOString(), orders: [], earlierOrderNumbers: [] },
    factsHash: "v1||c1|p0",
    lastMessageAt: ago(30 * HOUR),
    messageCount: 1,
    customerMessageCount: 1,
    model: "typesafe/jev-1.12",
    costUsd: 0.001,
    source: "backfill",
    labeledAt: ago(100 * HOUR),
  });
  const jev = fakeDecide(() => answers("request"));
  const result = await run(f.db, jev.decide);
  assert.equal(result.factsOnly, 0);
  assert.equal(result.labeled, 1);
  assert.equal(jev.states.length, 1);
  assert.equal(f.labels.get("t_1")!.category, "cancelled_lost");
  assert.equal(parseStoredAnswers(null).ok, true, "no answers (no customer text) is a valid label");
  assert.equal(parseStoredAnswers(answers()).ok, true);
  assert.equal(parseStoredAnswers({ ...answers(), issue: { type: "noul", noul: 3 } }).ok, false);
});

test("a chat where the customer typed nothing is 'other' without a Jev call; an order still decides", async () => {
  const f = fakeDb();
  f.message("t_silent", "page_human", "Giorgi Beridze replied to an ad.", ago(40 * HOUR));
  f.message("t_silent", "page_human", "გამარჯობა", ago(39 * HOUR));
  f.message("t_silent", "customer", "", ago(38 * HOUR));
  f.message("t_phone", "page_human", "შეკვეთა გაფორმდა", ago(40 * HOUR));
  f.order("t_phone", 170, "delivered");
  const jev = fakeDecide();
  const result = await run(f.db, jev.decide);
  assert.equal(jev.states.length, 0);
  assert.equal(result.otherNoText, 2);
  assert.equal(result.costUsd, 0);
  const silent = f.labels.get("t_silent")!;
  assert.deepEqual(
    { category: silent.category, answers: silent.answers, model: silent.model, costUsd: silent.costUsd },
    { category: "other", answers: null, model: null, costUsd: 0 },
  );
  assert.equal(f.labels.get("t_phone")!.category, "sale_delivered");
});

test("credit below floor + margin before a batch stops the run and says what is left", async () => {
  const f = fakeDb();
  for (let i = 0; i < BATCH_SIZE + 5; i++) f.message(`t_${String(i).padStart(2, "0")}`, "customer", "ფასი?", ago((30 + i) * HOUR));
  const reads = [10, 2.3];
  const jev = fakeDecide();
  const result = await run(f.db, jev.decide, { creditImpl: async () => reads.shift() ?? 0, minCreditMarginUsd: 0.5 });
  assert.equal(result.labeled, BATCH_SIZE);
  assert.equal(result.stoppedForCredit, true);
  assert.equal(result.remaining, 5);
  assert.equal(result.creditUsd, 2.3);
  assert.equal(result.avgCostUsd, 0.001);
  assert.ok(result.pricedTokens > BATCH_SIZE * QUESTION_TOKENS);
  assert.match(result.stopReason!, /\$2\.30.*5 chats left/);
  const finish = f.runs[0]!.finish!;
  assert.equal(finish.status, "success");
  assert.equal(finish.errorMessage, result.stopReason);
  assert.deepEqual(finish.rawLog, { labeled: BATCH_SIZE, otherNoText: 0, factsOnly: 0, failed: 0, waiting: 0, costUsd: 0.025, remaining: 5, stoppedForCredit: true });
  // The newest chats went first.
  assert.equal(f.labels.has("t_00"), true);
  assert.equal(f.labels.has(`t_${BATCH_SIZE + 4}`), false);
});

test("a CreditFloorError from Jev stops the run cleanly, counted as no failure", async () => {
  const f = fakeDb();
  for (let i = 0; i < 6; i++) f.message(`t_${i}`, "customer", "ფასი?", ago((30 + i) * HOUR));
  let calls = 0;
  const decide: DecideFn = async () => {
    calls += 1;
    if (calls > 2) throw new CreditFloorError(1.5);
    return { answers: answers(), model: "typesafe/jev-1.13", cost: 0.002 };
  };
  const failures = newFailureMemory();
  const result = await run(f.db, decide, { concurrency: 1, failures });
  assert.equal(result.labeled, 2);
  assert.equal(result.failed, 0);
  assert.equal(result.stoppedForCredit, true);
  assert.equal(result.creditUsd, 1.5);
  assert.equal(result.remaining, 4);
  assert.equal(f.runs[0]!.finish!.status, "success");
  assert.equal(failures.entries().size, 0, "a credit stop is not the chat's failure");
});

test("one or two failing chats are counted, not a failed run; a run is an error only when 3+ were tried and all failed", async () => {
  const f = fakeDb();
  f.message("t_ok", "customer", "ფასი?", ago(30 * HOUR));
  f.message("t_bad", "customer", "ფასი?", ago(31 * HOUR));
  let n = 0;
  const oneFails: DecideFn = async () => {
    n += 1;
    if (n === 2) throw new Error("Jev answered outside its questions");
    return { answers: answers(), model: "m", cost: 0.001 };
  };
  const partial = await run(f.db, oneFails, { concurrency: 1 });
  assert.deepEqual({ labeled: partial.labeled, failed: partial.failed, remaining: partial.remaining, error: partial.error }, { labeled: 1, failed: 1, remaining: 1, error: null });
  assert.deepEqual(partial.errors, ["Jev answered outside its questions"]);
  assert.equal(f.runs[0]!.finish!.status, "success");

  const allFail: DecideFn = async () => {
    throw new Error("OPENROUTER_API_KEY is not set");
  };
  // The only due chat failing (a 15-minute run usually has 0-2): a success with the failure counted.
  const lone = fakeDb();
  lone.message("t_1", "customer", "ფასი?", ago(30 * HOUR));
  lone.message("t_2", "customer", "ფასი?", ago(31 * HOUR));
  const two = await run(lone.db, allFail);
  assert.equal(MIN_TRIED_FOR_ERROR, 3);
  assert.deepEqual({ failed: two.failed, error: two.error, status: lone.runs[0]!.finish!.status }, { failed: 2, error: null, status: "success" });
  assert.equal(lone.runs[0]!.finish!.rawLog.failed, 2);

  const g = fakeDb();
  for (let i = 0; i < BATCH_SIZE * 2; i++) g.message(`t_${i}`, "customer", "ფასი?", ago((30 + i) * HOUR));
  const failed = await run(g.db, allFail);
  assert.equal(failed.failed, BATCH_SIZE, "stopped after the first batch");
  assert.match(failed.error!, /all 25 chats tried failed: OPENROUTER_API_KEY/);
  assert.equal(failed.stopReason, null, "the error says it on its own");
  assert.equal(g.runs[0]!.finish!.status, "error");
  assert.equal(g.runs[0]!.finish!.errorMessage, failed.error);

  // A whole batch failing after one that worked (the API went down mid-run): stop, but a success that says why.
  const h = fakeDb();
  for (let i = 0; i < BATCH_SIZE + 5; i++) h.message(`t_${String(i).padStart(2, "0")}`, "customer", "ფასი?", ago((30 + i) * HOUR));
  let calls = 0;
  const downAfterFirstBatch: DecideFn = async () => {
    calls += 1;
    if (calls > BATCH_SIZE) throw new Error("OpenRouter 503");
    return { answers: answers(), model: "m", cost: 0.001 };
  };
  const midway = await run(h.db, downAfterFirstBatch);
  assert.deepEqual({ labeled: midway.labeled, failed: midway.failed, error: midway.error }, { labeled: BATCH_SIZE, failed: 5, error: null });
  assert.match(midway.stopReason!, /every chat of a batch failed \(OpenRouter 503\)/);
  assert.equal(h.runs[0]!.finish!.status, "success");
  assert.equal(h.runs[0]!.finish!.errorMessage, midway.stopReason);
});

test("a chat that keeps failing waits 6 hours, then 24 once it failed 3 times (logged once); a success clears it", async () => {
  const f = fakeDb();
  f.message("t_bad", "customer", "BAD", ago(30 * HOUR));
  f.message("t_ok", "customer", "OK", ago(31 * HOUR));
  let badWorks = false;
  const tried: string[] = [];
  // Fails for t_bad every time (a content error that repeats), until badWorks.
  const decide: DecideFn = async (state) => {
    const text = state.messages.at(-1)!.text;
    tried.push(text);
    if (text === "BAD" && !badWorks) throw new Error("Jev answered outside its questions");
    return { answers: answers(), model: "m", cost: 0.001 };
  };
  const warnings: string[] = [];
  const failures: FailureMemory = newFailureMemory();
  const at = (ms: number) => run(f.db, decide, { now: later(ms), failures, log: { warn: (line: string) => void warnings.push(line) } });

  const first = await at(0);
  assert.deepEqual({ labeled: first.labeled, failed: first.failed, error: first.error }, { labeled: 1, failed: 1, error: null });
  assert.equal(failures.entries().get("t_bad")!.failures, 1);

  // 15 minutes later: t_bad waits; nothing is tried, nothing fails.
  const soon = await at(15 * 60_000);
  assert.deepEqual({ attempted: soon.attempted, failed: soon.failed, waiting: soon.excluded.waiting, remaining: soon.remaining }, { attempted: 0, failed: 0, waiting: 1, remaining: 1 });
  assert.equal(f.runs.at(-1)!.finish!.rawLog.waiting, 1);
  assert.equal(f.runs.at(-1)!.finish!.status, "success");
  assert.deepEqual(tried, ["BAD", "OK"], "no call for a waiting chat");

  // After 6 hours it is tried again; a second and a third failure.
  await at(RETRY_AFTER_MS);
  assert.equal(failures.entries().get("t_bad")!.failures, 2);
  assert.equal(warnings.length, 0);
  await at(2 * RETRY_AFTER_MS);
  assert.equal(failures.entries().get("t_bad")!.failures, 3);
  assert.equal(warnings.length, 1, "logged once, when it moves to the daily retry");
  assert.match(warnings[0]!, /t_bad failed 3 times in a row/);

  // Now a day between tries: 6 hours later it still waits.
  const waits = await at(3 * RETRY_AFTER_MS);
  assert.equal(waits.attempted, 0);
  await at(2 * RETRY_AFTER_MS + REPEATED_RETRY_AFTER_MS);
  assert.equal(failures.entries().get("t_bad")!.failures, 4);
  assert.equal(warnings.length, 1, "not logged again");

  // It works at last: labelled, and forgotten.
  badWorks = true;
  const fixed = await at(2 * RETRY_AFTER_MS + 2 * REPEATED_RETRY_AFTER_MS);
  assert.equal(fixed.labeled, 1);
  assert.equal(failures.entries().has("t_bad"), false);

  // A dry run estimates every due chat, waiting or not.
  const g = fakeDb();
  g.message("t_1", "customer", "ფასი?", ago(30 * HOUR));
  const waitingMemory = newFailureMemory();
  waitingMemory.failed("t_1", "boom", NOW);
  const dry = await run(g.db, decide, { dryRun: true, failures: waitingMemory });
  assert.deepEqual({ jevCalls: dry.estimate!.jevCalls, waiting: dry.excluded.waiting }, { jevCalls: 1, waiting: 0 });
});

test("one SyncRun per run: every label write counted, the job's own counts in rawLog", async () => {
  const f = fakeDb();
  f.message("t_1", "customer", "ფასი?", ago(30 * HOUR));
  f.message("t_2", "page_human", "გამარჯობა", ago(30 * HOUR));
  let started: string | null = null;
  const result = await run(f.db, fakeDecide().decide, { onRunStarted: (id) => (started = id) });
  assert.equal(f.runs.length, 1);
  assert.equal(result.syncRunId, "run-1");
  assert.equal(started, "run-1", "the backfill script learns its row before the first batch");
  const finish = f.runs[0]!.finish!;
  assert.equal(finish.recordsSynced, 2);
  assert.equal(finish.errorMessage, null);
  assert.deepEqual(Object.keys(finish.rawLog).sort(), ["costUsd", "factsOnly", "failed", "labeled", "otherNoText", "remaining", "stoppedForCredit", "waiting"]);
  assert.ok(finish.finishedAt instanceof Date);
});

test("another run in flight (the backfill next to the scheduler): nothing is done", async () => {
  const f = fakeDb();
  f.message("t_1", "customer", "ფასი?", ago(30 * HOUR));
  f.setInFlight(ago(10 * 60_000));
  const jev = fakeDecide();
  const result = await run(f.db, jev.decide);
  assert.deepEqual(result.busySince, ago(10 * 60_000));
  assert.equal(f.runs.length, 0);
  assert.equal(jev.states.length, 0);
  // A "running" row older than an hour is a run that died, not one in flight.
  f.setInFlight(ago(2 * HOUR));
  assert.equal((await run(f.db, jev.decide)).labeled, 1);
});

test("after a restart: a row started before this process booted holds nothing back, and the scheduler closes it", async () => {
  const f = fakeDb();
  f.message("t_1", "customer", "ფასი?", ago(30 * HOUR));
  // The previous process died 10 minutes into a run; this one booted 5 minutes ago.
  f.setInFlight(ago(10 * 60_000));
  const jev = fakeDecide();
  const scheduled = await run(f.db, jev.decide, { source: "auto", bootedAt: ago(5 * 60_000) });
  assert.equal(scheduled.busySince, null);
  assert.equal(scheduled.labeled, 1);
  // A run of this process (started after it booted) still counts as in flight.
  f.setInFlight(ago(60_000));
  assert.ok((await run(f.db, jev.decide, { source: "auto", bootedAt: ago(5 * 60_000) })).busySince);

  f.setInFlight(ago(10 * 60_000));
  assert.equal(await closeInterruptedLabelRuns(ago(5 * 60_000), { db: f.db, now: NOW }), 1);
  assert.deepEqual(f.closed, [{ bootedAt: ago(5 * 60_000), at: NOW }]);
  assert.equal(INTERRUPTED_MESSAGE, "interrupted: the server restarted");
  // The backfill (no bootedAt) is no longer held back by it.
  f.message("t_2", "customer", "ფასი?", ago(31 * HOUR));
  assert.equal((await run(f.db, jev.decide)).busySince, null);
});

test("limit caps the chats labelled per run; the newest go first", async () => {
  const f = fakeDb();
  for (let i = 0; i < 8; i++) f.message(`t_${i}`, "customer", "ფასი?", ago((30 + i) * HOUR));
  const result = await run(f.db, fakeDecide().decide, { limit: 3, source: "auto" });
  assert.equal(result.labeled, 3);
  assert.equal(result.remaining, 5);
  assert.deepEqual([...f.labels.keys()].sort(), ["t_0", "t_1", "t_2"]);
  assert.equal(f.labels.get("t_0")!.source, "auto");
});

test("a dry run calls no model, reads no balance and writes nothing", async () => {
  const f = fakeDb();
  f.message("t_1", "customer", "ფასი?", ago(30 * HOUR));
  f.message("t_2", "page_human", "გამარჯობა", ago(30 * HOUR));
  f.message("t_3", "customer", "ჯერ ვფიქრობ", ago(1 * HOUR));
  // A label written before episodes: orderFacts was the bare array, and every order counts for it.
  f.labels.set("t_9", {
    conversationId: "t_9",
    category: "sale_booked",
    flags: [],
    productInterest: null,
    answers: answers(),
    orderFacts: [{ orderNumber: 180, status: "pending", totalGel: 250 }],
    factsHash: "stale",
    lastMessageAt: ago(50 * HOUR),
    messageCount: 1,
    customerMessageCount: 1,
    model: "m",
    costUsd: 0.001,
    source: "backfill",
    labeledAt: ago(50 * HOUR),
  });
  f.message("t_9", "customer", "ვიყიდი", ago(50 * HOUR));
  let spent = 0;
  const result = await labelChats({
    limit: Number.POSITIVE_INFINITY,
    source: "backfill",
    now: NOW,
    db: f.db,
    dryRun: true,
    failures: newFailureMemory(),
    decideImpl: async () => {
      spent += 1;
      throw new Error("must not be called");
    },
    creditImpl: async () => {
      spent += 1;
      return 0;
    },
  });
  assert.equal(spent, 0);
  assert.equal(f.runs.length, 0);
  assert.equal(f.factUpdates.length, 0);
  assert.equal(f.labels.size, 1);
  assert.equal(f.labels.get("t_9")!.factsHash, "stale");
  assert.equal(result.candidates, 2);
  assert.equal(result.otherNoText, 1);
  assert.equal(result.factsOnly, 1, "counted, not written");
  assert.equal(result.excluded.notFinished, 1);
  assert.equal(result.estimate!.jevCalls, 1);
  assert.equal(result.estimate!.totalTokens, result.estimate!.stateTokens + QUESTION_TOKENS);
  // The question set goes with every call: it must be estimated, and stay well under the transcript budget.
  assert.ok(QUESTION_TOKENS > 300 && QUESTION_TOKENS < 2_000, `question tokens ${QUESTION_TOKENS}`);
});

test("staleFactsLabels keeps the stored message facts, counts only the label's episode, and skips chats being relabelled", () => {
  const start = ago(30 * HOUR);
  const heads: StoredLabelHead[] = [
    { conversationId: "t_1", lastMessageAt: ago(30 * HOUR), factsHash: factsHashOf({ orders: [], customerMessageCount: 2, leftPhone: true }), customerMessageCount: 2, flags: ["leftPhone"], episodeStart: start },
    { conversationId: "t_2", lastMessageAt: ago(30 * HOUR), factsHash: "old", customerMessageCount: 1, flags: [], episodeStart: start },
    { conversationId: "t_3", lastMessageAt: ago(30 * HOUR), factsHash: "old", customerMessageCount: 1, flags: [], episodeStart: start },
  ];
  const delivered = { orderNumber: 1, status: "delivered", totalGel: 250, createdAt: ago(29 * HOUR) };
  const fromAugust = { orderNumber: 0, status: "delivered", totalGel: 150, createdAt: new Date("2026-08-01T00:00:00Z") };
  const stale = staleFactsLabels(
    heads,
    new Map([
      ["t_1", [fromAugust]],
      ["t_2", [fromAugust, delivered]],
    ]),
    new Set(["t_3"]),
    () => false,
  );
  assert.deepEqual(stale.map((s) => s.conversationId), ["t_2"], "t_1's only order is from before its episode: unchanged");
  assert.deepEqual(stale[0]!.facts, { orders: [{ orderNumber: 1, status: "delivered", totalGel: 250 }], customerMessageCount: 1, leftPhone: false });
  assert.deepEqual(stale[0]!.orderFacts, { episodeStart: start.toISOString(), orders: [{ orderNumber: 1, status: "delivered", totalGel: 250 }], earlierOrderNumbers: [0] });
  // A label from before episodes (no stored start) counts every order, as when it was written.
  const legacy = staleFactsLabels([{ ...heads[0]!, episodeStart: null }], new Map([["t_1", [fromAugust]]]), new Set(), () => false);
  assert.deepEqual(legacy.map((s) => s.facts.orders.length), [1]);
});
