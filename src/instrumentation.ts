// Boots the background sync scheduler once per server process.
//
// The Meta webhook (src/app/api/webhooks/meta/route.ts) is what makes the bot react within
// seconds of a new Messenger message. This interval is the fallback: it ingests ads/leads
// data, and at the head of every tick it sweeps for conversations whose reply is due —
// which is what lets a quiet window that was interrupted by a restart or deploy still be
// answered (see lib/bot/replyQueue.ts).
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { startScheduler } = await import("./lib/sync/scheduler");
  startScheduler();
}
