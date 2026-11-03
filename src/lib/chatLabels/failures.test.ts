import { test } from "node:test";
import assert from "node:assert/strict";
import { REPEATED_FAILURES, REPEATED_RETRY_AFTER_MS, RETRY_AFTER_MS, newFailureMemory, processFailureMemory } from "./failures";

const T0 = new Date("2026-11-03T12:00:00Z");
const after = (ms: number) => new Date(T0.getTime() + ms);
const HOUR = 3_600_000;

test("a failure: 6 hours' wait; from the third in a row: 24 hours, flagged once", () => {
  assert.deepEqual([RETRY_AFTER_MS, REPEATED_FAILURES, REPEATED_RETRY_AFTER_MS], [6 * HOUR, 3, 24 * HOUR]);
  const memory = newFailureMemory();
  assert.equal(memory.waiting("t_1", T0), false);

  const first = memory.failed("t_1", "boom", T0);
  assert.deepEqual(first, { failures: 1, lastError: "boom", retryAt: after(6 * HOUR).getTime(), firstLongWait: false });
  assert.equal(memory.waiting("t_1", after(6 * HOUR - 1)), true);
  assert.equal(memory.waiting("t_1", after(6 * HOUR)), false);
  assert.equal(memory.waiting("t_2", T0), false, "per chat");

  assert.equal(memory.failed("t_1", "boom", after(6 * HOUR)).firstLongWait, false);
  const third = memory.failed("t_1", "still", after(12 * HOUR));
  assert.deepEqual({ failures: third.failures, firstLongWait: third.firstLongWait, lastError: third.lastError }, { failures: 3, firstLongWait: true, lastError: "still" });
  assert.equal(memory.waiting("t_1", after(35 * HOUR)), true);
  assert.equal(memory.waiting("t_1", after(36 * HOUR)), false);
  const fourth = memory.failed("t_1", "still", after(36 * HOUR));
  assert.deepEqual({ failures: fourth.failures, firstLongWait: fourth.firstLongWait, retryAt: fourth.retryAt }, { failures: 4, firstLongWait: false, retryAt: after(60 * HOUR).getTime() });

  memory.succeeded("t_1");
  assert.equal(memory.waiting("t_1", after(37 * HOUR)), false);
  assert.equal(memory.entries().size, 0);
  assert.equal(memory.failed("t_1", "again", after(40 * HOUR)).failures, 1, "a success starts the count over");
});

test("one memory per process", () => {
  assert.equal(processFailureMemory(), processFailureMemory());
});
