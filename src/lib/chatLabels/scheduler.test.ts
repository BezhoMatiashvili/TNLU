import { test } from "node:test";
import assert from "node:assert/strict";
import type { LabelChatsOptions, LabelRunResult } from "./label";
import {
  FIRST_RUN_DELAY_MS,
  LIMIT_PER_RUN,
  RUN_EVERY_MS,
  SCHEDULER_MARGIN_USD,
  chatLabelsSchedulerEnabled,
  newSchedulerState,
  runChatLabelsTick,
  runSummary,
  startChatLabelsScheduler,
} from "./scheduler";
import { readToggleValue, type ChatLabelsToggle } from "./toggle";

const ON: ChatLabelsToggle = { enabled: true, changedAt: null, changedBy: null };
const OFF: ChatLabelsToggle = { enabled: false, changedAt: "2026-11-03T08:00:00.000Z", changedBy: "owner" };

function result(over: Partial<LabelRunResult> = {}): LabelRunResult {
  return {
    source: "auto",
    dryRun: false,
    busySince: null,
    candidates: 0,
    relabels: 0,
    attempted: 0,
    labeled: 0,
    otherNoText: 0,
    factsOnly: 0,
    failed: 0,
    costUsd: 0,
    avgCostUsd: null,
    pricedTokens: 0,
    remaining: 0,
    stoppedForCredit: false,
    creditUsd: null,
    stopReason: null,
    error: null,
    errors: [],
    excluded: { testChats: 0, notFinished: 0, upToDate: 0, waiting: 0 },
    estimate: null,
    syncRunId: "run-1",
    ...over,
  };
}

function quietLog() {
  const lines: string[] = [];
  return { lines, log: { info: (...a: unknown[]) => void lines.push(a.join(" ")), error: (...a: unknown[]) => void lines.push(`ERROR ${a.join(" ")}`) } };
}

test("off unless TNLU_CHAT_LABELS=1; started once per process", async () => {
  const timers: [string, number][] = [];
  const cleanups: Date[] = [];
  const bootedAt = new Date("2026-11-03T08:00:00Z");
  const deps = {
    setTimeout: (_fn: () => void, ms: number) => void timers.push(["timeout", ms]),
    setInterval: (_fn: () => void, ms: number) => void timers.push(["interval", ms]),
    closeInterrupted: async (at: Date) => (cleanups.push(at), 0),
    bootedAt,
    log: quietLog().log,
  };
  assert.equal(chatLabelsSchedulerEnabled({}), false);
  assert.equal(chatLabelsSchedulerEnabled({ TNLU_CHAT_LABELS: "true" }), false);
  assert.equal(startChatLabelsScheduler({ ...deps, env: {}, state: newSchedulerState() }), false);
  assert.deepEqual(timers, []);
  assert.deepEqual(cleanups, [], "a server that doesn't run the job doesn't touch its rows");

  const state = newSchedulerState();
  assert.equal(startChatLabelsScheduler({ ...deps, env: { TNLU_CHAT_LABELS: "1" }, state }), true);
  assert.equal(startChatLabelsScheduler({ ...deps, env: { TNLU_CHAT_LABELS: "1" }, state }), false, "a second start is a no-op");
  assert.deepEqual(timers, [
    ["timeout", FIRST_RUN_DELAY_MS],
    ["interval", RUN_EVERY_MS],
  ]);
  assert.equal(FIRST_RUN_DELAY_MS, 2 * 60_000);
  assert.equal(RUN_EVERY_MS, 15 * 60_000);
  // The rows the previous process left running are closed at start, not two minutes later.
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(cleanups, [bootedAt]);
  assert.deepEqual({ bootedAt: state.bootedAt, cleanedUp: state.cleanedUp }, { bootedAt, cleanedUp: true });
});

test("after a restart: rows of the dead process are closed once, before any labelling, even when switched off; retried if it fails", async () => {
  const state = { ...newSchedulerState(), bootedAt: new Date("2026-11-03T08:00:00Z") };
  const { lines, log } = quietLog();
  const calls: string[] = [];
  let cleanupFails = true;
  const deps = {
    readToggle: async () => (calls.push("toggle"), OFF),
    closeInterrupted: async () => {
      calls.push("cleanup");
      if (cleanupFails) throw new Error("db down");
      return 2;
    },
    log,
  };
  assert.equal(await runChatLabelsTick(state, deps), "switched_off");
  assert.equal(state.cleanedUp, false);
  cleanupFails = false;
  await runChatLabelsTick(state, deps);
  await runChatLabelsTick(state, deps);
  assert.deepEqual(calls, ["cleanup", "toggle", "cleanup", "toggle", "toggle"]);
  assert.ok(lines.includes("ERROR [chat-labels] could not close interrupted runs, retrying next run: db down"));
  assert.ok(lines.includes("[chat-labels] closed 2 run(s) a previous process left running"));

  // The boot time goes with every run, so a dead process's row never reads as in flight.
  const options: LabelChatsOptions[] = [];
  await runChatLabelsTick(state, { readToggle: async () => ON, closeInterrupted: async () => 0, label: async (o) => (options.push(o), result()), log });
  assert.deepEqual(options, [{ limit: LIMIT_PER_RUN, source: "auto", minCreditMarginUsd: SCHEDULER_MARGIN_USD, bootedAt: state.bootedAt }]);
});

test("a run labels up to 60 finished chats as 'auto', stopping $0.5 above the credit floor", async () => {
  const calls: LabelChatsOptions[] = [];
  const { lines, log } = quietLog();
  const outcome = await runChatLabelsTick(newSchedulerState(), {
    readToggle: async () => ON,
    label: async (opts) => {
      calls.push(opts);
      return result({ labeled: 4, costUsd: 0.0042, otherNoText: 1, remaining: 7 });
    },
    log,
  });
  assert.equal(outcome, "ran");
  assert.deepEqual(calls, [{ limit: LIMIT_PER_RUN, source: "auto", minCreditMarginUsd: SCHEDULER_MARGIN_USD }]);
  assert.equal(LIMIT_PER_RUN, 60);
  assert.equal(SCHEDULER_MARGIN_USD, 0.5);
  assert.deepEqual(lines, ["[chat-labels] 4 labelled by Jev ($0.0042), 1 other (no customer text), 0 updated from orders, 0 failed, 7 still due"]);
});

test("the owner's switch is read every run: off means no labelling (logged once)", async () => {
  const state = newSchedulerState();
  const { lines, log } = quietLog();
  let labelled = 0;
  const deps = { readToggle: async () => OFF, label: async () => (labelled++, result()), log };
  assert.equal(await runChatLabelsTick(state, deps), "switched_off");
  assert.equal(await runChatLabelsTick(state, deps), "switched_off");
  assert.equal(labelled, 0);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /switched off by owner/);
});

test("a run still going is not started twice", async () => {
  const state = newSchedulerState();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let started = 0;
  const deps = {
    readToggle: async () => ON,
    label: async () => {
      started += 1;
      await gate;
      return result();
    },
    log: quietLog().log,
  };
  const first = runChatLabelsTick(state, deps);
  assert.equal(await runChatLabelsTick(state, deps), "in_flight");
  release();
  assert.equal(await first, "ran");
  assert.equal(started, 1);
  assert.equal(state.running, false);
});

test("nothing escapes a run: a failing switch read or job is logged, and the next run goes ahead", async () => {
  const state = newSchedulerState();
  const { lines, log } = quietLog();
  assert.equal(await runChatLabelsTick(state, { readToggle: async () => Promise.reject(new Error("db down")), log }), "failed");
  assert.equal(await runChatLabelsTick(state, { readToggle: async () => ON, label: async () => Promise.reject(new Error("boom")), log }), "failed");
  assert.deepEqual(lines, ["ERROR [chat-labels] run failed: db down", "ERROR [chat-labels] run failed: boom"]);
  assert.equal(await runChatLabelsTick(state, { readToggle: async () => ON, label: async () => result(), log }), "ran");
});

test("a low balance is reported once, until a run is not stopped by it", async () => {
  const state = newSchedulerState();
  const { lines, log } = quietLog();
  const stopped = result({ stoppedForCredit: true, stopReason: "OpenRouter credit is $2.10, below …" });
  const deps = (r: LabelRunResult) => ({ readToggle: async () => ON, label: async () => r, log });
  await runChatLabelsTick(state, deps(stopped));
  await runChatLabelsTick(state, deps(stopped));
  assert.equal(lines.filter((l) => l.includes("$2.10")).length, 1);
  await runChatLabelsTick(state, deps(result()));
  await runChatLabelsTick(state, deps(stopped));
  assert.equal(lines.filter((l) => l.includes("$2.10")).length, 2);
  // Another process's run in flight is not a run of ours.
  assert.equal(await runChatLabelsTick(state, deps(result({ busySince: new Date() }))), "in_flight");
  assert.equal(runSummary(result()), null, "an idle run logs nothing");
  assert.equal(
    runSummary(result({ failed: 1, remaining: 2, excluded: { testChats: 0, notFinished: 0, upToDate: 0, waiting: 1 } })),
    "[chat-labels] 0 labelled by Jev ($0.0000), 0 other (no customer text), 0 updated from orders, 1 failed, 2 still due (1 waiting after a failure)",
  );
});

test("the switch: no row = on; anything unreadable = off, never on", () => {
  assert.deepEqual(readToggleValue(undefined), { enabled: true, changedAt: null, changedBy: null });
  assert.equal(readToggleValue(true).enabled, true);
  assert.equal(readToggleValue(false).enabled, false);
  assert.equal(readToggleValue(null).enabled, false);
  assert.equal(readToggleValue("on").enabled, false);
  assert.equal(readToggleValue([true]).enabled, false);
  assert.equal(readToggleValue({ enabled: "true" }).enabled, false);
  assert.deepEqual(readToggleValue({ enabled: true, changedAt: "2026-11-03T08:00:00.000Z", changedBy: "owner" }), {
    enabled: true,
    changedAt: "2026-11-03T08:00:00.000Z",
    changedBy: "owner",
  });
  assert.deepEqual(readToggleValue({ enabled: false, changedAt: 5 }), { enabled: false, changedAt: null, changedBy: null });
});
