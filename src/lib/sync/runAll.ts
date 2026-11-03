import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { describeError } from "@/lib/meta/client";
import { DAY_MS, dayStartFromKey, tbilisiDayKey } from "@/lib/dashboard/tbilisi";
import { syncPage } from "./pageSync";
import { syncAds } from "./adsSync";
import { syncLeads } from "./leadsSync";
import { syncConversations, type WalkMode } from "./conversationsSync";
import { syncComments } from "./commentsSync";
import { processNewComments } from "@/lib/bot/processInbox";
import { sweepPendingReplies } from "@/lib/bot/replyQueue";

export type SyncJobResult = {
  type: string;
  /** "skipped": no SyncRun row was created — the same sync is already running, or (scheduled rounds) it isn't due. */
  status: "success" | "error" | "skipped";
  recordsSynced: number;
  /** The error, or for "skipped" the reason. */
  errorMessage?: string;
};

/** What a sync job hands back. rawLog lands on its SyncRun row: run stats, skipped threads, failed forms. */
export type SyncJobOutput = { recordsSynced: number; rawLog?: Record<string, unknown> };

export type SyncJob = {
  type: string;
  run: () => Promise<SyncJobOutput>;
  /** Written on the row when it is created, so it is there even while the run is going (the walk mode). */
  rawLog?: Record<string, unknown>;
  /** The job is skipped while its previous run started less than this long ago. */
  minIntervalMs?: number;
};

/** The sync types runAllSyncs runs — and the only ones the boot cleanup touches (westore keeps its own books). */
export const META_SYNC_TYPES = ["page", "ads", "leads", "conversations", "comments"] as const;

/**
 * The conversations walk's running-row guard (see runningGuardMs). Kept at 2 h because a full walk
 * takes 25-50 min. Every other type uses SHORT_RUNNING_GUARD_MS.
 */
export const RUNNING_GUARD_MS = 2 * 60 * 60_000;

/**
 * The running-row guard of every type but conversations. Their runs are short: in prod up to 10/31,
 * ads p99 35 s, and the slowest comments run took 16 min, leads 3 min, page 40 s. The two multi-hour
 * ads runs (10/01, 10/18) were normal-sized, ~200 records, and no other sync started while they ran:
 * a round stuck on one GET, from before GETs had a timeout. A running row older than this belongs to
 * a dead process. One case is an MCP sync_ads_now cut off by restarting tnlu-mcp alone, which Next's
 * boot cleanup never sees. Under the 2 h guard that row held every scheduled ads sync back for 2 h.
 */
export const SHORT_RUNNING_GUARD_MS = 20 * 60_000;

/**
 * How long a "running" row counts as a live run of its type. While it does, a second run is not
 * started: two conversations walks in parallel used to happen whenever "Sync now" or sync-once ran
 * during a scheduler round. Older running rows are ignored. A process that dies leaves its row
 * running forever (96 such rows in prod by 11/03), and that must not block the type for long.
 */
export function runningGuardMs(syncType: string): number {
  return syncType === "conversations" ? RUNNING_GUARD_MS : SHORT_RUNNING_GUARD_MS;
}

/**
 * Scheduled rounds refresh ads at most this often; manual runs always do. Once the conversations walk
 * is incremental a round takes about a minute instead of 30-40, and an ads run is ~40 Graph reads plus
 * the paged insights breakdowns, on the same ad-account quota the owner's pause/budget writes draw on.
 * Every minute would be ~30x the rate that has run without a single rate-limit error since September.
 */
export const ADS_MIN_INTERVAL_MS = 15 * 60_000;

/**
 * The same gate for the other scheduled jobs. Before the incremental walk a round took 30-40 min, so
 * each job ran ~40 times a day; with ~1-minute rounds an ungated job would run 1,440 times a day.
 * The webhook delivers messages and comments in real time, so these jobs are the fallback and the
 * home of what the webhook can't see (owner replies typed in Meta's inbox, page counters, leads).
 * conversations stays frequent because owner replies only arrive through it.
 */
export const SCHEDULED_MIN_INTERVAL_MS: Record<"page" | "leads" | "comments" | "conversations", number> = {
  page: 30 * 60_000,
  leads: 15 * 60_000,
  comments: 10 * 60_000,
  conversations: 2 * 60_000,
};

/** The daily full conversations walk is due from 03:30 Tbilisi: the quietest hour of the inbox. */
export const DAILY_FULL_WALK_MINUTE = 3 * 60 + 30;

/**
 * A full walk that failed is tried again no sooner than this after it ENDED; incremental rounds carry
 * on meanwhile. Counted from the start, a walk that failed more than an hour in was planned again on
 * the very next round, and slow failing walks then ran back to back.
 */
export const FULL_WALK_RETRY_MS = 60 * 60_000;

export const INTERRUPTED_MESSAGE = "interrupted: the server restarted";

export type SyncRunClaim = { id: string } | { runningSince: Date };

export type ConversationsHistory = {
  /** startedAt of the newest successful full walk. */
  lastFullSuccessAt: Date | null;
  /**
   * The newest full walk, whatever became of it. finishedAt is null while it runs, or when its
   * process died before the boot cleanup closed the row. The cleanup stamps the restart time, so a
   * walk a deploy cut off is retried an hour after the deploy.
   */
  lastFullAttempt: { startedAt: Date; finishedAt: Date | null } | null;
  /** Status of the newest conversations run that finished (success | error), null if none ever did. */
  lastFinishedStatus: string | null;
};

/** The sync_run reads and writes this module needs — a fake in tests, Prisma in the app. */
export type SyncRunStore = {
  /**
   * Creates the type's running row, unless one started within runningGuardMs(type) is still running.
   * Check and insert happen under one advisory lock, so two processes can't both win.
   */
  claim(syncType: string, rawLog: Record<string, unknown> | undefined, now: Date): Promise<SyncRunClaim>;
  finish(
    id: string,
    outcome: { status: "success" | "error"; recordsSynced: number; errorMessage?: string; rawLog?: Record<string, unknown> },
    now: Date,
  ): Promise<void>;
  lastStartedAt(syncType: string): Promise<Date | null>;
  /** Closes rows of these types still "running" that started before `bootedAt`; returns how many. */
  closeInterrupted(syncTypes: readonly string[], bootedAt: Date, now: Date): Promise<number>;
  conversationsHistory(): Promise<ConversationsHistory>;
};

const asJson = (value: Record<string, unknown>) => value as Prisma.InputJsonValue;

export const prismaSyncRunStore: SyncRunStore = {
  async claim(syncType, rawLog, now) {
    return prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('sync-run:' || ${syncType}))`;
        const running = await tx.syncRun.findFirst({
          where: { syncType, status: "running", startedAt: { gte: new Date(now.getTime() - runningGuardMs(syncType)) } },
          orderBy: { startedAt: "desc" },
          select: { startedAt: true },
        });
        if (running) return { runningSince: running.startedAt };
        const row = await tx.syncRun.create({
          data: { syncType, status: "running", startedAt: now, ...(rawLog ? { rawLog: asJson(rawLog) } : {}) },
          select: { id: true },
        });
        return { id: row.id };
      },
      // The transaction opens by blocking on the lock; Prisma's 5 s default could abort a loser that
      // would otherwise just see the winner's row and stand down.
      { timeout: 15_000, maxWait: 10_000 },
    );
  },

  async finish(id, outcome, now) {
    await prisma.syncRun.update({
      where: { id },
      data: {
        status: outcome.status,
        finishedAt: now,
        recordsSynced: outcome.recordsSynced,
        ...(outcome.errorMessage !== undefined ? { errorMessage: outcome.errorMessage } : {}),
        ...(outcome.rawLog ? { rawLog: asJson(outcome.rawLog) } : {}),
      },
    });
  },

  async lastStartedAt(syncType) {
    const row = await prisma.syncRun.findFirst({
      where: { syncType },
      orderBy: { startedAt: "desc" },
      select: { startedAt: true },
    });
    return row?.startedAt ?? null;
  },

  async closeInterrupted(syncTypes, bootedAt, now) {
    const { count } = await prisma.syncRun.updateMany({
      where: { syncType: { in: [...syncTypes] }, status: "running", startedAt: { lt: bootedAt } },
      data: { status: "error", errorMessage: INTERRUPTED_MESSAGE, finishedAt: now },
    });
    return count;
  },

  async conversationsHistory() {
    const full = { syncType: "conversations", rawLog: { path: ["mode"], equals: "full" } } satisfies Prisma.SyncRunWhereInput;
    const [success, attempt, finished] = await Promise.all([
      prisma.syncRun.findFirst({ where: { ...full, status: "success" }, orderBy: { startedAt: "desc" }, select: { startedAt: true } }),
      prisma.syncRun.findFirst({ where: full, orderBy: { startedAt: "desc" }, select: { startedAt: true, finishedAt: true } }),
      prisma.syncRun.findFirst({
        where: { syncType: "conversations", status: { in: ["success", "error"] } },
        orderBy: { startedAt: "desc" },
        select: { status: true },
      }),
    ]);
    return {
      lastFullSuccessAt: success?.startedAt ?? null,
      lastFullAttempt: attempt ?? null,
      lastFinishedStatus: finished?.status ?? null,
    };
  },
};

type RunDeps = { store?: SyncRunStore; now?: () => Date };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A sync that stops part-way attaches what it got done as `rawLog` on the error it throws. */
function rawLogOf(err: unknown): Record<string, unknown> | undefined {
  const raw = isRecord(err) ? err.rawLog : undefined;
  return isRecord(raw) ? raw : undefined;
}

function mergeLogs(...logs: (Record<string, unknown> | undefined)[]): Record<string, unknown> | undefined {
  const present = logs.filter((log): log is Record<string, unknown> => log !== undefined);
  return present.length > 0 ? Object.assign({}, ...present) : undefined;
}

/**
 * The row update that ends a run, tried twice: a row left "running" by one failed write would block
 * its type for runningGuardMs(type).
 */
async function finishRow(store: SyncRunStore, id: string, outcome: Parameters<SyncRunStore["finish"]>[1], now: () => Date) {
  try {
    await store.finish(id, outcome, now());
  } catch (err) {
    console.error(`[sync] could not close SyncRun ${id}, retrying once:`, describeError(err));
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await store.finish(id, outcome, now());
  }
}

export async function runJob(job: SyncJob, deps: RunDeps = {}): Promise<SyncJobResult> {
  const store = deps.store ?? prismaSyncRunStore;
  const now = deps.now ?? (() => new Date());

  if (job.minIntervalMs) {
    const last = await store.lastStartedAt(job.type);
    const sinceMs = last ? now().getTime() - last.getTime() : Infinity;
    if (sinceMs < job.minIntervalMs) {
      // Not logged: it happens on most scheduler ticks by design.
      return {
        type: job.type,
        status: "skipped",
        recordsSynced: 0,
        errorMessage: `not due: last run ${Math.floor(sinceMs / 60_000)} min ago, runs every ${Math.round(job.minIntervalMs / 60_000)} min`,
      };
    }
  }

  const claim = await store.claim(job.type, job.rawLog, now());
  if ("runningSince" in claim) {
    const message = `skipped: a ${job.type} sync has been running since ${claim.runningSince.toISOString()}`;
    console.warn(`[sync] ${message}`);
    return { type: job.type, status: "skipped", recordsSynced: 0, errorMessage: message };
  }

  try {
    const output = await job.run();
    await finishRow(
      store,
      claim.id,
      { status: "success", recordsSynced: output.recordsSynced, rawLog: mergeLogs(job.rawLog, output.rawLog) },
      now,
    );
    return { type: job.type, status: "success", recordsSynced: output.recordsSynced };
  } catch (err) {
    // With its cause: "fetch failed" alone is all prod ever recorded, and it names no reason.
    const message = describeError(err);
    await finishRow(
      store,
      claim.id,
      { status: "error", recordsSynced: 0, errorMessage: message, rawLog: mergeLogs(job.rawLog, rawLogOf(err)) },
      now,
    );
    return { type: job.type, status: "error", recordsSynced: 0, errorMessage: message };
  }
}

/**
 * Closes the Meta sync rows a previous process left "running" — it died mid-run (a deploy, a
 * restart), so nothing else ever would, and the running-row guard would otherwise hold their type
 * back for runningGuardMs(type). Rows started before `bootedAt` can't belong to this process. A
 * sync-once run that is still alive in another process gets its row back when it finishes.
 */
export async function closeInterruptedRuns(bootedAt: Date, deps: RunDeps = {}): Promise<number> {
  const store = deps.store ?? prismaSyncRunStore;
  const now = deps.now ?? (() => new Date());
  return store.closeInterrupted(META_SYNC_TYPES, bootedAt, now());
}

/** The newest 03:30 Tbilisi at or before `now`: the slot the daily full walk belongs to. */
export function dailyFullWalkSlot(now: Date): Date {
  const today = dayStartFromKey(tbilisiDayKey(now)).getTime() + DAILY_FULL_WALK_MINUTE * 60_000;
  return new Date(today <= now.getTime() ? today : today - DAY_MS);
}

export type ConversationsPlan = { mode: WalkMode; catchUp: boolean; reason: string };

/**
 * How this round walks the conversations:
 *  - full: `--full-history`, or — scheduler rounds only — once a day from 03:30 Tbilisi (the safety net
 *    that re-reads every thread, whatever the watermarks say). A failed full walk is retried an hour
 *    after it ended (one still running counts from its start). A manual "Sync now" never takes the
 *    daily walk on: it would hold the request for 25-50 min.
 *  - incremental + catch-up: the previous walk did not finish, so threads changed since may sit below
 *    the point where an early stop would end the listing — list all of it this time (still fetching
 *    only the threads that changed).
 *  - incremental: the normal round.
 */
export function planConversationsWalk(input: {
  now: Date;
  forceFull: boolean;
  /** Whether this round may run the daily full walk (scheduler rounds). */
  dailyFull: boolean;
  history: ConversationsHistory;
}): ConversationsPlan {
  const { now, forceFull, history } = input;
  if (forceFull) return { mode: "full", catchUp: false, reason: "full history requested" };

  const slot = dailyFullWalkSlot(now);
  const doneThisSlot = history.lastFullSuccessAt !== null && history.lastFullSuccessAt.getTime() >= slot.getTime();
  const attempt = history.lastFullAttempt;
  const attemptEndedAt = attempt ? (attempt.finishedAt ?? attempt.startedAt) : null;
  const triedLately = attemptEndedAt !== null && now.getTime() - attemptEndedAt.getTime() < FULL_WALK_RETRY_MS;
  if (input.dailyFull && !doneThisSlot && !triedLately) return { mode: "full", catchUp: false, reason: "daily full walk" };

  if (history.lastFinishedStatus !== "success") {
    return { mode: "incremental", catchUp: true, reason: "previous walk did not finish" };
  }
  return { mode: "incremental", catchUp: false, reason: "incremental" };
}

async function loadConversationsPlan(
  forceFull: boolean,
  dailyFull: boolean,
  store: SyncRunStore,
  now: Date,
): Promise<ConversationsPlan> {
  if (forceFull) {
    return planConversationsWalk({ now, forceFull, dailyFull, history: { lastFullSuccessAt: null, lastFullAttempt: null, lastFinishedStatus: null } });
  }
  try {
    return planConversationsWalk({ now, forceFull, dailyFull, history: await store.conversationsHistory() });
  } catch (err) {
    console.error("[sync] could not read the conversations walk history, listing every thread this round:", describeError(err));
    return { mode: "incremental", catchUp: true, reason: "walk history unavailable" };
  }
}

let sweepInFlight = false;

/**
 * sweepPendingReplies, one at a time per process. Concurrent sweeps would be safe — claimReadyBurst's
 * advisory lock and the attempt table's unique key already stop a double reply — but pointless, and
 * the scheduler now sweeps on every tick while a round may be finishing its own post-walk sweep.
 * Never throws. Returns false when it stood down for a sweep already in flight.
 */
export async function sweepRepliesOnce(sweep: () => Promise<unknown> = sweepPendingReplies): Promise<boolean> {
  if (sweepInFlight) return false;
  sweepInFlight = true;
  try {
    await sweep();
  } catch (err) {
    console.error("[bot] reply sweep failed:", err);
  } finally {
    sweepInFlight = false;
  }
  return true;
}

export type RunAllOptions = {
  /** `--full-history`: ads over Meta's whole history (date_preset=maximum) and a full conversations walk. */
  fullHistory?: boolean;
  /**
   * Set by the scheduler: quota-heavy jobs run only when due (ADS_MIN_INTERVAL_MS), and the daily full
   * conversations walk may run. Manual runs run every job, incrementally.
   */
  scheduled?: boolean;
};

function buildSyncJobs(fullHistory: boolean, scheduled: boolean, plan: ConversationsPlan): SyncJob[] {
  const every = (ms: number) => (scheduled ? { minIntervalMs: ms } : {});
  return [
    { type: "page", run: syncPage, ...every(SCHEDULED_MIN_INTERVAL_MS.page) },
    {
      type: "ads",
      run: () => syncAds(fullHistory ? "maximum" : undefined),
      ...every(ADS_MIN_INTERVAL_MS),
    },
    { type: "leads", run: syncLeads, ...every(SCHEDULED_MIN_INTERVAL_MS.leads) },
    {
      type: "conversations",
      rawLog: { mode: plan.mode, catchUp: plan.catchUp, reason: plan.reason },
      run: () => syncConversations({ mode: plan.mode, catchUp: plan.catchUp }),
      // The daily full walk starts as soon as it is due; only incremental rounds are spaced out.
      ...(plan.mode === "full" ? {} : every(SCHEDULED_MIN_INTERVAL_MS.conversations)),
    },
    { type: "comments", run: syncComments, ...every(SCHEDULED_MIN_INTERVAL_MS.comments) },
  ];
}

/**
 * Runs page/ads/leads/conversations/comments sync in sequence, logging one SyncRun
 * row per type. Shared by the CLI (`scripts/sync-once.ts`), the dashboard's
 * "Sync Now" button (`/api/sync/run`) and the scheduler, so all go through the exact
 * same job sequence and bookkeeping — including the guard that skips a type whose
 * previous run is still going.
 *
 * After a successful conversations/comments sync, the bot auto-replies to any new
 * customer message/comment it hasn't attempted yet (see lib/bot/processInbox.ts).
 * A bot-processing failure is swallowed here — it must never fail the sync run
 * itself, since sync bookkeeping (SyncRun rows) reflects data ingestion, not
 * whether the bot managed to reply.
 */
export async function runAllSyncs(options: boolean | RunAllOptions = {}): Promise<SyncJobResult[]> {
  const { fullHistory = false, scheduled = false } = typeof options === "boolean" ? { fullHistory: options } : options;
  const plan = await loadConversationsPlan(fullHistory, scheduled, prismaSyncRunStore, new Date());

  const results: SyncJobResult[] = [];
  for (const job of buildSyncJobs(fullHistory, scheduled, plan)) {
    const result = await runJob(job);
    results.push(result);

    if (result.status === "success" && result.type === "conversations") {
      await sweepRepliesOnce();
    }
    if (result.status === "success" && result.type === "comments") {
      await processNewComments().catch((err) => console.error("[bot] processNewComments failed:", err));
    }
  }
  return results;
}
