import { runAllSyncs } from "./runAll";

// How often the server polls Facebook for leads/ads data and acts as a fallback for
// messages/comments. The webhook (src/app/api/webhooks/meta/route.ts) is what makes
// the bot reply within seconds for known conversations; this poll interval only
// bounds responsiveness for what the webhook can't cover — a brand-new PSID we have
// no Conversation row for yet, or a missed webhook delivery.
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
