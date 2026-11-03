// Boots the background sync scheduler once per server process.
//
// The Meta webhook (src/app/api/webhooks/meta/route.ts) is what makes the bot react within
// seconds of a new Messenger message. This interval is the fallback: it ingests ads/leads
// data, and at the head of every tick it sweeps for conversations whose reply is due —
// which is what lets a quiet window that was interrupted by a restart or deploy still be
// answered (see lib/bot/replyQueue.ts).
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  // Opt-out for an extra server started next to the live one (e.g. a UI-only `next dev` on
  // another port): without it, every such process boots its own loop that sweeps pending bot
  // replies and re-runs every Graph sync against the same database.
  if (process.env.TNLU_DISABLE_SCHEDULER === "1") {
    console.info("[scheduler] disabled by TNLU_DISABLE_SCHEDULER=1");
    return;
  }
  const { startScheduler } = await import("./lib/sync/scheduler");
  startScheduler();
  // Separate timer, off unless TNLU_COMPETITOR_AUTOSCAN=1 (see lib/competitors/scheduler.ts).
  const { startCompetitorScheduler } = await import("./lib/competitors/scheduler");
  startCompetitorScheduler();
  // NBG USD->GEL rates for the Home dashboard, off unless TNLU_FX_SYNC=1 (lib/fx/scheduler.ts).
  const { startFxScheduler } = await import("./lib/fx/scheduler");
  startFxScheduler();
  // Westore order statuses + finance snapshot, off unless TNLU_WESTORE_SYNC=1 (droplet only):
  // also reaps sends a previous process died in the middle of (lib/westore/scheduler.ts).
  const { startWestoreScheduler } = await import("./lib/westore/scheduler");
  startWestoreScheduler();
  // Jev chat labels every 15 min, off unless TNLU_CHAT_LABELS=1 (lib/chatLabels/scheduler.ts);
  // the owner's switch (app_setting chat_labels_enabled) is read on every run.
  const { startChatLabelsScheduler } = await import("./lib/chatLabels/scheduler");
  startChatLabelsScheduler();
}
