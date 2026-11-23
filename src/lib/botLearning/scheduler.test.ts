import { test } from "node:test";
import assert from "node:assert/strict";
import type { LearnOptions, RunResult } from "./run";
import {
  FIRST_RUN_DELAY_MS,
  LIMIT_PER_RUN,
  RUN_EVERY_MS,
  botLearningSchedulerEnabled,
  newSchedulerState,
  runBotLearningTick,
  runSummary,
  startBotLearningScheduler,
} from "./scheduler";
import type { BotLearningToggle } from "./toggle";

const ON: BotLearningToggle = { enabled: true, autoApply: false, changedAt: null, changedBy: null };
const OFF: BotLearningToggle = { enabled: false, autoApply: true, changedAt: "2026-11-06T08:00:00.000Z", changedBy: "owner" };

function result(over: Partial<RunResult> = {}): RunResult {
  return {
    dryRun: false,
    busySince: null,
    syncRunId: "run-1",
    candidates: 0,
    waiting: 0,
    examined: 0,
    lessons: 0,
    activated: 0,
    repeats: 0,
    known: 0,
    ignored: 0,
    failed: 0,
    costUsd: 0,
    spentBeforeUsd: 0,
    stoppedForBudget: false,
    stopReason: null,
    remaining: 0,
    error: null,
    sittings: [],
    ...over,
  };
}

function quietLog() {
  const lines: string[] = [];
  return { lines, log: { info: (...a: unknown[]) => void lines.push(a.join(" ")), error: (...a: unknown[]) => void lines.push(`ERROR ${a.join(" ")}`) } };
}

test("off unless TNLU_BOT_LEARNING=1; started once per process", async () => {
  const timers: [string, number][] = [];
  const cleanups: Date[] = [];
  const bootedAt = new Date("2026-11-06T08:00:00Z");
  const deps = {
    setTimeout: (_fn: () => void, ms: number) => void timers.push(["timeout", ms]),
    setInterval: (_fn: () => void, ms: number) => void timers.push(["interval", ms]),
    closeInterrupted: async (at: Date) => (cleanups.push(at), 0),
    bootedAt,
    log: quietLog().log,
  };
  assert.equal(botLearningSchedulerEnabled({}), false);
  assert.equal(botLearningSchedulerEnabled({ TNLU_BOT_LEARNING: "true" }), false);
  assert.equal(botLearningSchedulerEnabled({ TNLU_CHAT_LABELS: "1" }), false);
  assert.equal(startBotLearningScheduler({ ...deps, env: {}, state: newSchedulerState() }), false);
  assert.deepEqual(timers, []);
  assert.deepEqual(cleanups, [], "a server that doesn't run the job doesn't touch its rows");

  const state = newSchedulerState();
  assert.equal(startBotLearningScheduler({ ...deps, env: { TNLU_BOT_LEARNING: "1" }, state }), true);
  assert.equal(startBotLearningScheduler({ ...deps, env: { TNLU_BOT_LEARNING: "1" }, state }), false, "a second start is a no-op");
  assert.deepEqual(timers, [
    ["timeout", FIRST_RUN_DELAY_MS],
    ["interval", RUN_EVERY_MS],
  ]);
  assert.equal(FIRST_RUN_DELAY_MS, 3 * 60_000);
  assert.equal(RUN_EVERY_MS, 15 * 60_000);
  // The rows the previous process left running are closed at start, not three minutes later.
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(cleanups, [bootedAt]);
  assert.deepEqual({ bootedAt: state.bootedAt, cleanedUp: state.cleanedUp }, { bootedAt, cleanedUp: true });
});

test("after a restart: rows of the dead process are closed once, before any run, even when switched off; retried if it fails", async () => {
  const state = { ...newSchedulerState(), bootedAt: new Date("2026-11-06T08:00:00Z") };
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
  assert.equal(await runBotLearningTick(state, deps), "switched_off");
  assert.equal(state.cleanedUp, false);
  cleanupFails = false;
  await runBotLearningTick(state, deps);
  await runBotLearningTick(state, deps);
  assert.deepEqual(calls, ["cleanup", "toggle", "cleanup", "toggle", "toggle"]);
  assert.ok(lines.includes("ERROR [bot-learning] could not close interrupted runs, retrying next run: db down"));
  assert.ok(lines.includes("[bot-learning] closed 2 run(s) a previous process left running"));
});

test("a run examines up to 8 sittings and leaves both switches for the run to read", async () => {
  const calls: LearnOptions[] = [];
  const { lines, log } = quietLog();
  const outcome = await runBotLearningTick(newSchedulerState(), {
    readToggle: async () => ON,
    learn: async (opts) => {
      calls.push(opts);
      return result({ examined: 3, lessons: 2, activated: 1, repeats: 1, known: 4, ignored: 5, costUsd: 0.0912, remaining: 7 });
    },
    log,
  });
  assert.equal(outcome, "ran");
  assert.deepEqual(calls, [{ limit: LIMIT_PER_RUN }]);
  assert.equal(LIMIT_PER_RUN, 8);
  assert.deepEqual(lines, [
    "[bot-learning] 3 sitting(s) examined ($0.0912): 2 new card(s), 1 applied automatically, 1 said before, 4 already known, 5 not lessons, 0 failed, 7 still due",
  ]);
});

test("the owner's switch is read every run: off, or never set, means nothing is examined (logged once)", async () => {
  const state = newSchedulerState();
  const { lines, log } = quietLog();
  let learned = 0;
  const deps = { readToggle: async () => OFF, learn: async () => (learned++, result()), log };
  assert.equal(await runBotLearningTick(state, deps), "switched_off");
  assert.equal(await runBotLearningTick(state, deps), "switched_off");
  assert.equal(learned, 0);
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
    learn: async () => {
      started += 1;
      await gate;
      return result();
    },
    log: quietLog().log,
  };
  const first = runBotLearningTick(state, deps);
  assert.equal(await runBotLearningTick(state, deps), "in_flight");
  release();
  assert.equal(await first, "ran");
  assert.equal(started, 1);
  assert.equal(state.running, false);
});

test("nothing escapes a run: a failing switch read or job is logged, and the next run goes ahead", async () => {
  const state = newSchedulerState();
  const { lines, log } = quietLog();
  assert.equal(await runBotLearningTick(state, { readToggle: async () => Promise.reject(new Error("db down")), log }), "failed");
  assert.equal(await runBotLearningTick(state, { readToggle: async () => ON, learn: async () => Promise.reject(new Error("boom")), log }), "failed");
  assert.deepEqual(lines, ["ERROR [bot-learning] run failed: db down", "ERROR [bot-learning] run failed: boom"]);
  assert.equal(await runBotLearningTick(state, { readToggle: async () => ON, learn: async () => result(), log }), "ran");
});

test("the daily cap is reported once, until a run is not stopped by it; another process's run is not ours", async () => {
  const state = newSchedulerState();
  const { lines, log } = quietLog();
  const stopped = result({ stoppedForBudget: true, stopReason: "the learner spent $1.02 in 24 hours, at its $1 cap: 4 sittings wait" });
  const deps = (r: RunResult) => ({ readToggle: async () => ON, learn: async () => r, log });
  await runBotLearningTick(state, deps(stopped));
  await runBotLearningTick(state, deps(stopped));
  assert.equal(lines.filter((l) => l.includes("$1 cap")).length, 1);
  await runBotLearningTick(state, deps(result()));
  await runBotLearningTick(state, deps(stopped));
  assert.equal(lines.filter((l) => l.includes("$1 cap")).length, 2);
  assert.equal(await runBotLearningTick(state, deps(result({ busySince: new Date() }))), "in_flight");
  assert.equal(runSummary(result()), null, "an idle run logs nothing");
  assert.equal(
    runSummary(result({ failed: 1, remaining: 2, error: "Anthropic API error 401" })),
    "[bot-learning] 0 sitting(s) examined ($0.0000): 0 new card(s), 0 applied automatically, 0 said before, 0 already known, 0 not lessons, 1 failed, 2 still due — Anthropic API error 401",
  );
});
