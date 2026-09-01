// Boots the background sync scheduler once per server process. This is what makes
// the bot "trigger" on a new Messenger message or comment — polling on an interval,
// since there's no Meta webhook.
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { startScheduler } = await import("./lib/sync/scheduler");
  startScheduler();
}
