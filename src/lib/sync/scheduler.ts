import { closeInterruptedRuns, runAllSyncs, sweepRepliesOnce } from "./runAll";

// How often the server polls Facebook for leads/ads data and acts as a fallback for
// messages/comments. The webhook (src/app/api/webhooks/meta/route.ts) is what makes
// the bot reply within seconds for known conversations; this poll interval only
// bounds responsiveness for what the webhook can't cover — a brand-new PSID we have
// no Conversation row for yet, or a missed webhook delivery.
const POLL_INTERVAL_MS = 60_000;

// A module-level flag wouldn't survive dev-mode HMR re-evaluating this module —
// globalThis does, so a hot reload never starts a second overlapping interval.
const globalForScheduler = globalThis as unknown as { __tnluSchedulerStarted?: boolean };

export type SchedulerDeps = {
  /** The bot's reply sweep (sweepRepliesOnce: guarded, never throws). */
  sweep: () => Promise<unknown>;
  /** One sync round (runAllSyncs). */
  runRound: () => Promise<unknown>;
  /** Closes the sync rows a previous process left running; resolves to how many. */
  closeInterrupted: () => Promise<number>;
};

/**
 * The scheduler's tick, with its state in the closure. Each tick:
 *
 * 1. Until it has once succeeded, closes the sync rows the previous process left "running". It runs
 *    before any round on purpose: the running-row guard would otherwise read the dead process's
 *    conversations row as a live walk and skip conversations for two hours after every deploy.
 *
 * 2. Sweeps for due bot replies — on EVERY tick, also while a round is still going. This is what makes
 *    the bot's quiet window survive a restart or a deploy: the in-memory timers in replyQueue.ts die
 *    with the process, the unanswered message rows do not. It used to sit behind the round guard, so
 *    a 30-40 minute conversations walk meant no sweep for 30-40 minutes. Costs one indexed query, no
 *    Graph calls, and never waits for a model turn.
 *
 * 3. Starts a round unless one is already in flight. setInterval fires regardless of the previous
 *    tick, so a long round only makes the following ticks skip step 3.
 */
export function createTick(deps: SchedulerDeps): () => Promise<void> {
  let cleanedUp = false;
  let roundRunning = false;

  return async function tick() {
    if (!cleanedUp) {
      try {
        const closed = await deps.closeInterrupted();
        cleanedUp = true;
        if (closed > 0) console.warn(`[scheduler] closed ${closed} sync run(s) a previous process left running`);
      } catch (err) {
        console.error("[scheduler] could not close interrupted sync runs, retrying next tick:", err);
      }
    }

    await deps.sweep().catch((err) => console.error("[bot] reply sweep failed:", err));

    if (!cleanedUp || roundRunning) return;
    roundRunning = true;
    try {
      await deps.runRound();
    } catch (err) {
      console.error("[scheduler] sync tick failed:", err);
    } finally {
      roundRunning = false;
    }
  };
}

/** When this process started: a running row older than that belongs to a process that is gone. */
function processBootedAt(): Date {
  return new Date(Date.now() - process.uptime() * 1000);
}

/** Starts the recurring background poll. Safe to call more than once — only the first call does anything. */
export function startScheduler() {
  if (globalForScheduler.__tnluSchedulerStarted) return;
  globalForScheduler.__tnluSchedulerStarted = true;

  const bootedAt = processBootedAt();
  const tick = createTick({
    sweep: () => sweepRepliesOnce(),
    runRound: () => runAllSyncs({ scheduled: true }),
    closeInterrupted: () => closeInterruptedRuns(bootedAt),
  });
  void tick();
  setInterval(tick, POLL_INTERVAL_MS);
}
