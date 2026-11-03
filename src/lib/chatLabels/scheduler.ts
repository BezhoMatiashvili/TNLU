import { closeInterruptedLabelRuns, labelChats, type LabelChatsOptions, type LabelRunResult } from "@/lib/chatLabels/label";
import { readChatLabelsToggle, type ChatLabelsToggle } from "@/lib/chatLabels/toggle";

/**
 * Labels newly finished chats every 15 minutes (label.ts, source "auto"). Its own timer,
 * deliberately NOT part of the 60 s sync tick (lib/sync/scheduler.ts): that tick opens with the
 * bot's reply sweep, and a minute of Jev calls has no business delaying customer replies.
 *
 * Opt-in per server with TNLU_CHAT_LABELS=1 (the droplet), like the other paid or outside-facing
 * timers: the laptop's copy of the database must not spend the OpenRouter balance. The owner's
 * switch (toggle.ts, the MCP tool set_chat_labeling) is read on every run, so it stops the job
 * without a restart. One run at a time per process; label.ts also skips while another process's
 * run is in flight (the backfill). On start it closes the runs the previous process left
 * "running", and a run started before this process booted never counts as in flight.
 * Registered from instrumentation.ts.
 */

/** The first run a little after boot, so a deploy restart doesn't compete with warm-up. */
export const FIRST_RUN_DELAY_MS = 2 * 60_000;
export const RUN_EVERY_MS = 15 * 60_000;
/** Chats labelled per run: a burst of finished ad chats clears within the hour, history drains slowly. */
export const LIMIT_PER_RUN = 60;
/** The scheduler stops at MIN_CREDIT_USD() + this (the backfill script keeps $1). */
export const SCHEDULER_MARGIN_USD = 0.5;

export type SchedulerState = {
  started: boolean;
  running: boolean;
  offLogged: boolean;
  creditLogged: boolean;
  /** When this process started (set by startChatLabelsScheduler): older running rows are a dead process's. */
  bootedAt: Date | null;
  /** Whether those rows were closed (retried every run until it works). */
  cleanedUp: boolean;
};

export const newSchedulerState = (): SchedulerState => ({
  started: false,
  running: false,
  offLogged: false,
  creditLogged: false,
  bootedAt: null,
  cleanedUp: false,
});

export type TickDeps = {
  label?: (opts: LabelChatsOptions) => Promise<LabelRunResult>;
  readToggle?: () => Promise<ChatLabelsToggle>;
  /** Closes the runs started before `bootedAt` that are still "running"; resolves to how many. */
  closeInterrupted?: (bootedAt: Date) => Promise<number>;
  log?: Pick<Console, "info" | "error">;
};

export type TickOutcome = "in_flight" | "switched_off" | "ran" | "failed";

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 300);

/** One line for the server log, or null when the run found nothing to do. Exported for tests. */
export function runSummary(result: LabelRunResult): string | null {
  const wrote = result.labeled + result.otherNoText + result.factsOnly;
  if (wrote === 0 && result.failed === 0 && !result.error) return null;
  return (
    `[chat-labels] ${result.labeled} labelled by Jev ($${result.costUsd.toFixed(4)}), ` +
    `${result.otherNoText} other (no customer text), ${result.factsOnly} updated from orders, ` +
    `${result.failed} failed, ${result.remaining} still due` +
    (result.excluded.waiting > 0 ? ` (${result.excluded.waiting} waiting after a failure)` : "") +
    (result.error ? ` — ${result.error}` : "")
  );
}

/**
 * Closes the runs the previous process left "running" (a restart or an OOM kill skips a run's
 * finally): the backfill would refuse to start for up to an hour, and get_sync_status would show
 * a stuck sync. Once per process, retried on the next run when it fails. Never throws.
 */
async function closeInterruptedOnce(state: SchedulerState, deps: TickDeps, log: Pick<Console, "info" | "error">): Promise<void> {
  if (state.cleanedUp || !state.bootedAt) return;
  try {
    const closed = await (deps.closeInterrupted ?? ((bootedAt: Date) => closeInterruptedLabelRuns(bootedAt)))(state.bootedAt);
    state.cleanedUp = true;
    if (closed > 0) log.info(`[chat-labels] closed ${closed} run(s) a previous process left running`);
  } catch (err) {
    log.error("[chat-labels] could not close interrupted runs, retrying next run:", errorText(err));
  }
}

/** One scheduled run. Never throws; skips while the previous one is still going. */
export async function runChatLabelsTick(state: SchedulerState, deps: TickDeps = {}): Promise<TickOutcome> {
  if (state.running) return "in_flight";
  state.running = true;
  const log = deps.log ?? console;
  try {
    // Before the switch: housekeeping, whether or not the owner wants labels.
    await closeInterruptedOnce(state, deps, log);
    const toggle = await (deps.readToggle ?? readChatLabelsToggle)();
    if (!toggle.enabled) {
      if (!state.offLogged) {
        log.info(`[chat-labels] switched off${toggle.changedBy ? ` by ${toggle.changedBy}` : ""}: no labelling until it is switched on again`);
        state.offLogged = true;
      }
      return "switched_off";
    }
    state.offLogged = false;
    const result = await (deps.label ?? labelChats)({
      limit: LIMIT_PER_RUN,
      source: "auto",
      minCreditMarginUsd: SCHEDULER_MARGIN_USD,
      ...(state.bootedAt ? { bootedAt: state.bootedAt } : {}),
    });
    if (result.busySince) return "in_flight";
    const line = runSummary(result);
    if (line) log.info(line);
    // A low balance stops every run until a top-up: say so once, not every 15 minutes.
    if (result.stoppedForCredit && !state.creditLogged) log.info(`[chat-labels] ${result.stopReason}`);
    state.creditLogged = result.stoppedForCredit;
    return "ran";
  } catch (err) {
    log.error("[chat-labels] run failed:", errorText(err));
    return "failed";
  } finally {
    state.running = false;
  }
}

/** Whether this server runs the job at all. Pure. */
export function chatLabelsSchedulerEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  return env.TNLU_CHAT_LABELS === "1";
}

export type StartDeps = TickDeps & {
  env?: Readonly<Record<string, string | undefined>>;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  setInterval?: (fn: () => void, ms: number) => unknown;
  /** Tests pass their own; the server uses one per process (globalThis survives dev reloads). */
  state?: SchedulerState;
  /** When this process started (default: from process.uptime(), as lib/sync/scheduler.ts). */
  bootedAt?: Date;
};

const g = globalThis as typeof globalThis & { __tnluChatLabelsScheduler?: SchedulerState };

const processBootedAt = () => new Date(Date.now() - process.uptime() * 1000);

/** Safe to call more than once per process: only the first call starts the timers. Returns whether it did. */
export function startChatLabelsScheduler(deps: StartDeps = {}): boolean {
  if (!chatLabelsSchedulerEnabled(deps.env ?? process.env)) return false;
  const state = deps.state ?? (g.__tnluChatLabelsScheduler ??= newSchedulerState());
  if (state.started) return false;
  state.started = true;
  state.bootedAt ??= deps.bootedAt ?? processBootedAt();
  const log = deps.log ?? console;
  log.info(
    `[chat-labels] enabled (TNLU_CHAT_LABELS=1): finished chats labelled every ${RUN_EVERY_MS / 60_000} min, up to ${LIMIT_PER_RUN} a run`,
  );
  // Now rather than at the first run, two minutes away: the backfill would be refused meanwhile.
  void closeInterruptedOnce(state, deps, log);
  const tick = () => void runChatLabelsTick(state, deps);
  (deps.setTimeout ?? setTimeout)(tick, FIRST_RUN_DELAY_MS);
  (deps.setInterval ?? setInterval)(tick, RUN_EVERY_MS);
  return true;
}
