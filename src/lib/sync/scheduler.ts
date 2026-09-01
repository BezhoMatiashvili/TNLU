import { runAllSyncs } from "./runAll";

// How often the server polls Facebook for new messages/comments/leads/ads data.
// This is what makes the bot "trigger" on a new customer message or comment —
// there's no webhook, so responsiveness is bounded by this interval.
const POLL_INTERVAL_MS = 60_000;

// A module-level flag wouldn't survive dev-mode HMR re-evaluating this module —
// globalThis does, so a hot reload never starts a second overlapping interval.
const globalForScheduler = globalThis as unknown as { __tnluSchedulerStarted?: boolean };

let running = false;

// A tick over ~2,300 conversations (each paginating its own message thread) can take
// well over POLL_INTERVAL_MS — without this guard, setInterval would start an
// overlapping tick on top of one still in flight.
async function tick() {
  if (running) return;
  running = true;
  try {
    await runAllSyncs();
  } catch (err) {
    console.error("[scheduler] sync tick failed:", err);
  } finally {
    running = false;
  }
}

/** Starts the recurring background poll. Safe to call more than once — only the first call does anything. */
export function startScheduler() {
  if (globalForScheduler.__tnluSchedulerStarted) return;
  globalForScheduler.__tnluSchedulerStarted = true;
  void tick();
  setInterval(tick, POLL_INTERVAL_MS);
}
