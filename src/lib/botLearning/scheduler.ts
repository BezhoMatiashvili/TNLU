import { closeInterruptedLearningRuns, learnFromOwnerReplies, type LearnOptions, type RunResult } from "@/lib/botLearning/run";
import { readBotLearningToggle, type BotLearningToggle } from "@/lib/botLearning/toggle";

/**
 * Examines the owner's new replies every 15 minutes (run.ts). Its own timer, like the chat labels'
 * (lib/chatLabels/scheduler.ts) and for the same reason: the 60 s sync tick opens with the bot's
 * reply sweep, and a model call per sitting has no business delaying a customer's answer.
 *
 * Opt-in per server with TNLU_BOT_LEARNING=1 (the droplet): the laptop's copy of the database must
 * not spend on it, and its lessons would reach nobody. The owner's switch (toggle.ts, the MCP tool
 * set_bot_learning) is read on every run, so it stops the job without a restart; with no row it is
 * off. One run at a time per process; run.ts also stands down while another process's run is in
 * flight (scripts/learn-from-owner.ts). On start it closes the runs the previous process left
 * "running". Registered from instrumentation.ts.
 */

/** The first run a little after boot, a minute behind the chat labels' so a restart does not start both at once. */
export const FIRST_RUN_DELAY_MS = 3 * 60_000;
/** About nine owner sittings a day: every 15 minutes is far more often than they come. */
export const RUN_EVERY_MS = 15 * 60_000;
/** Sittings examined per run: the 14-day backfill drains over a few hours, and no run outlives its SyncRun guard. */
export const LIMIT_PER_RUN = 8;

export type SchedulerState = {
  started: boolean;
  running: boolean;
  offLogged: boolean;
  capLogged: boolean;
  /** When this process started (set by startBotLearningScheduler): older running rows are a dead process's. */
  bootedAt: Date | null;
  /** Whether those rows were closed (retried every run until it works). */
  cleanedUp: boolean;
};

export const newSchedulerState = (): SchedulerState => ({
  started: false,
  running: false,
  offLogged: false,
  capLogged: false,
  bootedAt: null,
  cleanedUp: false,
});

export type TickDeps = {
  learn?: (opts: LearnOptions) => Promise<RunResult>;
  readToggle?: () => Promise<BotLearningToggle>;
  /** Closes the runs started before `bootedAt` that are still "running"; resolves to how many. */
  closeInterrupted?: (bootedAt: Date) => Promise<number>;
  log?: Pick<Console, "info" | "error">;
};

export type TickOutcome = "in_flight" | "switched_off" | "ran" | "failed";

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 300);

/** One line for the server log, or null when the run found nothing to do. Exported for tests. */
export function runSummary(result: RunResult): string | null {
  if (result.examined === 0 && result.failed === 0 && !result.error && !result.stoppedForBudget) return null;
  return (
    `[bot-learning] ${result.examined} sitting(s) examined ($${result.costUsd.toFixed(4)}): ${result.lessons} new card(s), ` +
    `${result.activated} applied automatically, ${result.repeats} said before, ${result.known} already known, ` +
    `${result.ignored} not lessons, ${result.failed} failed, ${result.remaining} still due` +
    (result.error ? ` — ${result.error}` : "")
  );
}

/** Once per process, retried on the next run when it fails. Never throws. */
async function closeInterruptedOnce(state: SchedulerState, deps: TickDeps, log: Pick<Console, "info" | "error">): Promise<void> {
  if (state.cleanedUp || !state.bootedAt) return;
  try {
    const closed = await (deps.closeInterrupted ?? ((bootedAt: Date) => closeInterruptedLearningRuns(bootedAt)))(state.bootedAt);
    state.cleanedUp = true;
    if (closed > 0) log.info(`[bot-learning] closed ${closed} run(s) a previous process left running`);
  } catch (err) {
    log.error("[bot-learning] could not close interrupted runs, retrying next run:", errorText(err));
  }
}

/** One scheduled run. Never throws; skips while the previous one is still going. */
export async function runBotLearningTick(state: SchedulerState, deps: TickDeps = {}): Promise<TickOutcome> {
  if (state.running) return "in_flight";
  state.running = true;
  const log = deps.log ?? console;
  try {
    // Before the switch: housekeeping, whether or not the owner wants lessons.
    await closeInterruptedOnce(state, deps, log);
    const toggle = await (deps.readToggle ?? readBotLearningToggle)();
    if (!toggle.enabled) {
      if (!state.offLogged) {
        log.info(`[bot-learning] switched off${toggle.changedBy ? ` by ${toggle.changedBy}` : ""}: no owner replies are examined until it is switched on`);
        state.offLogged = true;
      }
      return "switched_off";
    }
    state.offLogged = false;
    // autoApply is not passed: the run reads both switches itself, at the moment it would apply a lesson's card.
    const result = await (deps.learn ?? learnFromOwnerReplies)({ limit: LIMIT_PER_RUN });
    if (result.busySince) return "in_flight";
    const line = runSummary(result);
    if (line) log.info(line);
    // The cap stops every run until the day rolls on: say so once, not every 15 minutes.
    if (result.stoppedForBudget && !state.capLogged) log.info(`[bot-learning] ${result.stopReason}`);
    state.capLogged = result.stoppedForBudget;
    return "ran";
  } catch (err) {
    log.error("[bot-learning] run failed:", errorText(err));
    return "failed";
  } finally {
    state.running = false;
  }
}

/** Whether this server runs the job at all. Pure. */
export function botLearningSchedulerEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  return env.TNLU_BOT_LEARNING === "1";
}

export type StartDeps = TickDeps & {
  env?: Readonly<Record<string, string | undefined>>;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  setInterval?: (fn: () => void, ms: number) => unknown;
  /** Tests pass their own; the server uses one per process. */
  state?: SchedulerState;
  /** When this process started (default: from process.uptime(), as lib/sync/scheduler.ts). */
  bootedAt?: Date;
};

// On globalThis, not in a module variable: Next bundles instrumentation apart from the routes, and
// a dev reload re-evaluates this module. Either would start a second pair of timers.
const g = globalThis as typeof globalThis & { __tnluBotLearningScheduler?: SchedulerState };

const processBootedAt = () => new Date(Date.now() - process.uptime() * 1000);

/** Safe to call more than once per process: only the first call starts the timers. Returns whether it did. */
export function startBotLearningScheduler(deps: StartDeps = {}): boolean {
  if (!botLearningSchedulerEnabled(deps.env ?? process.env)) return false;
  const state = deps.state ?? (g.__tnluBotLearningScheduler ??= newSchedulerState());
  if (state.started) return false;
  state.started = true;
  state.bootedAt ??= deps.bootedAt ?? processBootedAt();
  const log = deps.log ?? console;
  log.info(
    `[bot-learning] enabled (TNLU_BOT_LEARNING=1): the owner's replies examined every ${RUN_EVERY_MS / 60_000} min, up to ${LIMIT_PER_RUN} sittings a run`,
  );
  // Now rather than at the first run, three minutes away: a run by hand would be refused meanwhile.
  void closeInterruptedOnce(state, deps, log);
  const tick = () => void runBotLearningTick(state, deps);
  (deps.setTimeout ?? setTimeout)(tick, FIRST_RUN_DELAY_MS);
  (deps.setInterval ?? setInterval)(tick, RUN_EVERY_MS);
  return true;
}
