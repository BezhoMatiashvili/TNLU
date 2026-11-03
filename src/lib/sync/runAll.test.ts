import { test } from "node:test";
import assert from "node:assert/strict";
import { MetaApiError } from "@/lib/meta/client";
import { readAdAccounts } from "./adsSync";
import {
  ADS_MIN_INTERVAL_MS,
  closeInterruptedRuns,
  dailyFullWalkSlot,
  FULL_WALK_RETRY_MS,
  META_SYNC_TYPES,
  planConversationsWalk,
  RUNNING_GUARD_MS,
  runJob,
  runningGuardMs,
  SHORT_RUNNING_GUARD_MS,
  sweepRepliesOnce,
  type ConversationsHistory,
  type SyncJob,
  type SyncRunStore,
} from "./runAll";

// runJob's bookkeeping against an in-memory sync_run (the Prisma store's claim semantics, emulated),
// the walk planner's daily slot, and the sweep's in-flight guard. Nothing here touches a database.

const NOW = new Date("2026-11-03T08:00:00.000Z"); // 12:00 Tbilisi
const MIN = 60_000;

type Row = {
  id: string;
  syncType: string;
  status: string;
  startedAt: Date;
  finishedAt: Date | null;
  recordsSynced: number;
  errorMessage?: string;
  rawLog?: Record<string, unknown>;
};

function fakeStore(rows: Row[] = []) {
  let nextId = 1;
  const closeCalls: { syncTypes: readonly string[]; bootedAt: Date }[] = [];
  const finishFailures = { remaining: 0 };
  const store: SyncRunStore = {
    async claim(syncType, rawLog, now) {
      const running = rows
        .filter((r) => r.syncType === syncType && r.status === "running" && r.startedAt.getTime() >= now.getTime() - runningGuardMs(syncType))
        .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())[0];
      if (running) return { runningSince: running.startedAt };
      const row: Row = { id: `run-${nextId++}`, syncType, status: "running", startedAt: now, finishedAt: null, recordsSynced: 0, rawLog };
      rows.push(row);
      return { id: row.id };
    },
    async finish(id, outcome, now) {
      if (finishFailures.remaining > 0) {
        finishFailures.remaining -= 1;
        throw new Error("connection terminated unexpectedly");
      }
      const row = rows.find((r) => r.id === id)!;
      Object.assign(row, outcome, { finishedAt: now });
    },
    async lastStartedAt(syncType) {
      const mine = rows.filter((r) => r.syncType === syncType).sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime());
      return mine[0]?.startedAt ?? null;
    },
    async closeInterrupted(syncTypes, bootedAt) {
      closeCalls.push({ syncTypes, bootedAt });
      return 0;
    },
    async conversationsHistory() {
      throw new Error("not used here");
    },
  };
  return { store, rows, closeCalls, finishFailures };
}

const job = (overrides: Partial<SyncJob> = {}): SyncJob & { runs: number } => {
  const j = {
    type: "conversations",
    runs: 0,
    async run() {
      j.runs += 1;
      return { recordsSynced: 7, rawLog: { fetched: 3 } };
    },
    ...overrides,
  };
  return j;
};

test("runJob: while a run of the same type started within 2 h is still running, it skips — no row, no run", async () => {
  const { store, rows } = fakeStore([
    { id: "live", syncType: "conversations", status: "running", startedAt: new Date(NOW.getTime() - 40 * MIN), finishedAt: null, recordsSynced: 0 },
  ]);
  const j = job();
  const result = await runJob(j, { store, now: () => NOW });
  assert.equal(result.status, "skipped");
  assert.match(result.errorMessage ?? "", /running since 2026-11-03T07:20:00.000Z/);
  assert.equal(j.runs, 0);
  assert.equal(rows.length, 1, "no row created");
});

test("runJob: a running row older than 2 h (a dead process's leftover) does not block", async () => {
  const { store, rows } = fakeStore([
    { id: "orphan", syncType: "conversations", status: "running", startedAt: new Date(NOW.getTime() - RUNNING_GUARD_MS - MIN), finishedAt: null, recordsSynced: 0 },
  ]);
  const j = job();
  const result = await runJob(j, { store, now: () => NOW });
  assert.equal(result.status, "success");
  assert.equal(j.runs, 1);
  assert.equal(rows.length, 2);
});

test("runningGuardMs: 2 h for the conversations walk, 20 min for every other type", () => {
  assert.equal(runningGuardMs("conversations"), RUNNING_GUARD_MS);
  assert.equal(RUNNING_GUARD_MS, 2 * 60 * MIN);
  for (const type of META_SYNC_TYPES.filter((t) => t !== "conversations")) {
    assert.equal(runningGuardMs(type), SHORT_RUNNING_GUARD_MS, type);
  }
  assert.equal(SHORT_RUNNING_GUARD_MS, 20 * MIN);
});

test("runJob: an ads row left running 25 min ago (an MCP sync_ads_now cut off by a restart) doesn't block the scheduled ads sync", async () => {
  const { store, rows } = fakeStore([
    { id: "mcp-orphan", syncType: "ads", status: "running", startedAt: new Date(NOW.getTime() - 25 * MIN), finishedAt: null, recordsSynced: 0 },
  ]);
  const ads = job({ type: "ads", minIntervalMs: ADS_MIN_INTERVAL_MS });
  const result = await runJob(ads, { store, now: () => NOW });
  assert.equal(result.status, "success");
  assert.equal(ads.runs, 1);
  assert.equal(rows.length, 2);
});

test("runJob: an ads run that started 10 min ago is still taken as live", async () => {
  const { store } = fakeStore([
    { id: "live-ads", syncType: "ads", status: "running", startedAt: new Date(NOW.getTime() - 10 * MIN), finishedAt: null, recordsSynced: 0 },
  ]);
  const ads = job({ type: "ads" });
  const result = await runJob(ads, { store, now: () => NOW });
  assert.equal(result.status, "skipped");
  assert.match(result.errorMessage ?? "", /a ads sync has been running since 2026-11-03T07:50:00.000Z/);
  assert.equal(ads.runs, 0);
});

test("runJob: another type's running row never blocks", async () => {
  const { store } = fakeStore([
    { id: "ads", syncType: "ads", status: "running", startedAt: new Date(NOW.getTime() - MIN), finishedAt: null, recordsSynced: 0 },
  ]);
  const result = await runJob(job(), { store, now: () => NOW });
  assert.equal(result.status, "success");
});

test("runJob success: the row is closed with the count and both rawLogs (the job's own and the run's)", async () => {
  const { store, rows } = fakeStore();
  const result = await runJob(job({ rawLog: { mode: "incremental" } }), { store, now: () => NOW });
  assert.deepEqual(result, { type: "conversations", status: "success", recordsSynced: 7 });
  assert.equal(rows[0].status, "success");
  assert.equal(rows[0].recordsSynced, 7);
  assert.deepEqual(rows[0].finishedAt, NOW);
  assert.deepEqual(rows[0].rawLog, { mode: "incremental", fetched: 3 });
});

test("runJob error: the message carries the cause (not just 'fetch failed'), and the sync's partial rawLog is kept", async () => {
  const { store, rows } = fakeStore();
  const cause = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
  const failure = Object.assign(new Error("conversations walk stopped at t_9: fetch failed", { cause }), { rawLog: { fetched: 120, skipped: 1 } });
  const result = await runJob(job({ rawLog: { mode: "full" }, run: async () => Promise.reject(failure) }), { store, now: () => NOW });
  assert.equal(result.status, "error");
  // The socket code is already in the cause's own message, so it isn't repeated.
  assert.equal(result.errorMessage, "conversations walk stopped at t_9: fetch failed ← read ECONNRESET");
  assert.equal(rows[0].status, "error");
  assert.equal(rows[0].errorMessage, result.errorMessage);
  assert.deepEqual(rows[0].rawLog, { mode: "full", fetched: 120, skipped: 1 });
});

test("runJob: a dead token on the TNLU ad account makes the ads row an error with Meta's reason and the failed accounts", async () => {
  const { store, rows } = fakeStore();
  const expired = new MetaApiError("Error validating access token: Session has expired", 190, 463, "OAuthException");
  const ads = job({
    type: "ads",
    run: async () => {
      await readAdAccounts(["act_1"], "act_1", async () => Promise.reject(expired));
      return { recordsSynced: 0 };
    },
  });
  const result = await runJob(ads, { store, now: () => NOW });
  assert.equal(result.status, "error");
  assert.equal(result.errorMessage, "the TNLU ad account act_1 could not be read: Error validating access token: Session has expired");
  assert.equal(rows[0].status, "error");
  assert.deepEqual(
    (rows[0].rawLog?.failedAccounts as { id: string; kind: string; code: number }[]).map(({ id, kind, code }) => ({ id, kind, code })),
    [{ id: "act_1", kind: "auth", code: 190 }],
  );
});

test("runJob: a failed closing write is retried once, so one blip never leaves a row 'running'", async () => {
  const { store, rows, finishFailures } = fakeStore();
  finishFailures.remaining = 1;
  const result = await runJob(job(), { store, now: () => NOW });
  assert.equal(result.status, "success");
  assert.equal(rows[0].status, "success");
});

test("runJob with a minimum interval: skipped while the last run is recent, run once it is due", async () => {
  const lastStart = new Date(NOW.getTime() - 5 * MIN);
  const { store, rows } = fakeStore([
    { id: "prev", syncType: "ads", status: "success", startedAt: lastStart, finishedAt: lastStart, recordsSynced: 1 },
  ]);
  const ads = job({ type: "ads", minIntervalMs: ADS_MIN_INTERVAL_MS });

  const early = await runJob(ads, { store, now: () => NOW });
  assert.equal(early.status, "skipped");
  assert.match(early.errorMessage ?? "", /not due: last run 5 min ago, runs every 15 min/);
  assert.equal(ads.runs, 0);
  assert.equal(rows.length, 1);

  const due = await runJob(ads, { store, now: () => new Date(lastStart.getTime() + ADS_MIN_INTERVAL_MS) });
  assert.equal(due.status, "success");
  assert.equal(ads.runs, 1);
});

test("closeInterruptedRuns: the Meta sync types only, everything started before this process booted", async () => {
  const { store, closeCalls } = fakeStore();
  const bootedAt = new Date(NOW.getTime() - 3_000);
  await closeInterruptedRuns(bootedAt, { store, now: () => NOW });
  assert.deepEqual(closeCalls, [{ syncTypes: META_SYNC_TYPES, bootedAt }]);
  assert.ok(!META_SYNC_TYPES.includes("westore" as never), "westore keeps its own books");
});

test("dailyFullWalkSlot: the newest 03:30 Tbilisi (23:30 UTC the day before) at or before now", () => {
  assert.deepEqual(dailyFullWalkSlot(new Date("2026-11-02T23:30:00.000Z")), new Date("2026-11-02T23:30:00.000Z"));
  assert.deepEqual(dailyFullWalkSlot(new Date("2026-11-02T23:29:59.999Z")), new Date("2026-11-01T23:30:00.000Z"));
  assert.deepEqual(dailyFullWalkSlot(new Date("2026-11-03T19:59:59.000Z")), new Date("2026-11-02T23:30:00.000Z")); // 23:59 Tbilisi
  assert.deepEqual(dailyFullWalkSlot(new Date("2026-11-03T20:00:00.000Z")), new Date("2026-11-02T23:30:00.000Z")); // 00:00 Tbilisi
});

const history = (h: Partial<ConversationsHistory> = {}): ConversationsHistory => ({
  lastFullSuccessAt: null,
  lastFullAttempt: null,
  lastFinishedStatus: "success",
  ...h,
});

test("planConversationsWalk: full on request, once a day from 03:30, catch-up after a walk that didn't finish", () => {
  const slot = new Date("2026-11-02T23:30:00.000Z"); // today 03:30 Tbilisi
  const now = new Date("2026-11-03T05:00:00.000Z"); // 09:00 Tbilisi
  const plan = (h: Partial<ConversationsHistory>, forceFull = false) => planConversationsWalk({ now, forceFull, dailyFull: true, history: history(h) });
  const doneAtSlot = { startedAt: slot, finishedAt: new Date(slot.getTime() + 40 * MIN) };

  assert.equal(plan({ lastFullSuccessAt: slot }, true).mode, "full", "--full-history");
  assert.equal(plan({}).mode, "full", "never had a full walk");
  assert.equal(plan({ lastFullSuccessAt: new Date(slot.getTime() - MIN) }).mode, "full", "last one was before today's slot");

  const done = plan({ lastFullSuccessAt: slot, lastFullAttempt: doneAtSlot });
  assert.deepEqual(done, { mode: "incremental", catchUp: false, reason: "incremental" });

  // Today's full walk failed: not retried within the hour after it ended, retried after it.
  const yesterday = new Date(slot.getTime() - 86_400_000);
  const failed = { startedAt: new Date(now.getTime() - 70 * MIN), finishedAt: new Date(now.getTime() - 30 * MIN) };
  assert.equal(plan({ lastFullSuccessAt: yesterday, lastFullAttempt: failed, lastFinishedStatus: "error" }).mode, "incremental");
  const later = planConversationsWalk({
    now: new Date(failed.finishedAt.getTime() + FULL_WALK_RETRY_MS),
    forceFull: false,
    dailyFull: true,
    history: history({ lastFullSuccessAt: yesterday, lastFullAttempt: failed, lastFinishedStatus: "error" }),
  });
  assert.equal(later.mode, "full");

  assert.deepEqual(plan({ lastFullSuccessAt: slot, lastFullAttempt: doneAtSlot, lastFinishedStatus: "error" }), {
    mode: "incremental",
    catchUp: true,
    reason: "previous walk did not finish",
  });
});

test("planConversationsWalk: a full walk that ran 75 min and failed is retried an hour after it ENDED, not right away", () => {
  // Started at 03:30 Tbilisi, failed at 04:45: an hour after its start has long passed.
  const started = new Date("2026-11-02T23:30:00.000Z");
  const failedAt = new Date(started.getTime() + 75 * MIN);
  const h = history({
    lastFullSuccessAt: new Date(started.getTime() - 86_400_000),
    lastFullAttempt: { startedAt: started, finishedAt: failedAt },
    lastFinishedStatus: "error",
  });
  const at = (minutesAfterFailure: number) =>
    planConversationsWalk({ now: new Date(failedAt.getTime() + minutesAfterFailure * MIN), forceFull: false, dailyFull: true, history: h });

  assert.deepEqual(at(1), { mode: "incremental", catchUp: true, reason: "previous walk did not finish" }, "04:46: catch-up, not another walk");
  assert.equal(at(59).mode, "incremental", "05:44");
  assert.deepEqual(at(60), { mode: "full", catchUp: false, reason: "daily full walk" }, "05:45");
});

test("planConversationsWalk: a full walk still running (no finishedAt) counts from its start", () => {
  const started = new Date("2026-11-02T23:30:00.000Z");
  const h = history({
    lastFullSuccessAt: new Date(started.getTime() - 86_400_000),
    lastFullAttempt: { startedAt: started, finishedAt: null },
  });
  const at = (minutesAfterStart: number) =>
    planConversationsWalk({ now: new Date(started.getTime() + minutesAfterStart * MIN), forceFull: false, dailyFull: true, history: h });
  assert.equal(at(30).mode, "incremental");
  // Planned again after an hour; the running row's claim guard then stands this one down while it is live.
  assert.equal(at(60).mode, "full");
});

test("planConversationsWalk: a manual run never takes on the daily full walk (it would hold 'Sync now' for 25-50 min)", () => {
  const now = new Date("2026-11-03T05:00:00.000Z");
  const manual = planConversationsWalk({ now, forceFull: false, dailyFull: false, history: history({}) });
  assert.equal(manual.mode, "incremental");
  assert.equal(planConversationsWalk({ now, forceFull: true, dailyFull: false, history: history({}) }).mode, "full", "--full-history still is");
});

test("sweepRepliesOnce: a second sweep stands down while one is in flight; errors never escape", async () => {
  let release!: () => void;
  let sweeps = 0;
  const slow = () =>
    new Promise<void>((resolve) => {
      sweeps += 1;
      release = resolve;
    });

  const first = sweepRepliesOnce(slow);
  assert.equal(await sweepRepliesOnce(slow), false);
  release();
  assert.equal(await first, true);
  assert.equal(sweeps, 1);

  assert.equal(await sweepRepliesOnce(async () => Promise.reject(new Error("db down"))), true);
  assert.equal(await sweepRepliesOnce(async () => undefined), true, "the guard was released after the failure");
});
