import { test } from "node:test";
import assert from "node:assert/strict";
import { createTick } from "./scheduler";

// The scheduler tick's ordering with fake sweep / round / cleanup functions. No timers, no database.

function harness(opts: { cleanupFailures?: number } = {}) {
  const events: string[] = [];
  let cleanupFailures = opts.cleanupFailures ?? 0;
  const rounds: { release: () => void }[] = [];
  const tick = createTick({
    async sweep() {
      events.push("sweep");
    },
    runRound() {
      events.push("round");
      return new Promise<void>((resolve) => rounds.push({ release: resolve }));
    },
    async closeInterrupted() {
      events.push("cleanup");
      if (cleanupFailures > 0) {
        cleanupFailures -= 1;
        throw new Error("database not reachable yet");
      }
      return 2;
    },
  });
  return { tick, events, rounds };
}

/** Lets a tick that is waiting on its round get as far as it can. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("the boot cleanup runs once, before the first round", async () => {
  const { tick, events, rounds } = harness();
  void tick();
  await settle();
  assert.deepEqual(events, ["cleanup", "sweep", "round"]);
  rounds[0].release();
  await settle();
  void tick();
  await settle();
  assert.deepEqual(events.slice(3), ["sweep", "round"], "no second cleanup");
  rounds[1].release();
});

test("no round starts until the cleanup has succeeded — the sweep still runs meanwhile", async () => {
  const { tick, events, rounds } = harness({ cleanupFailures: 1 });
  await tick();
  assert.deepEqual(events, ["cleanup", "sweep"]);
  void tick();
  await settle();
  assert.deepEqual(events, ["cleanup", "sweep", "cleanup", "sweep", "round"]);
  rounds[0].release();
});

test("every tick sweeps, also while a round is still running; rounds never overlap", async () => {
  const { tick, events, rounds } = harness();
  void tick();
  await settle();
  await tick();
  await tick();
  assert.deepEqual(events, ["cleanup", "sweep", "round", "sweep", "sweep"]);
  assert.equal(rounds.length, 1);

  rounds[0].release();
  await settle();
  void tick();
  await settle();
  assert.deepEqual(events.slice(5), ["sweep", "round"]);
  assert.equal(rounds.length, 2);
  rounds[1].release();
});

test("a failed round is logged, not thrown, and the next tick starts a new one", async () => {
  const events: string[] = [];
  let fail = true;
  const tick = createTick({
    sweep: async () => events.push("sweep"),
    runRound: async () => {
      events.push("round");
      if (fail) {
        fail = false;
        throw new Error("boom");
      }
    },
    closeInterrupted: async () => 0,
  });
  await tick();
  await tick();
  assert.deepEqual(events, ["sweep", "round", "sweep", "round"]);
});
