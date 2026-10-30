import { syncFxRates } from "./sync";

/**
 * Fetches NBG exchange rates every 6 hours, so Home can show ad spend in lari. Its own timer,
 * deliberately NOT part of the 60 s sync tick (lib/sync/scheduler.ts): that tick opens with the
 * bot's reply sweep, and paced NBG requests have no business delaying customer replies.
 *
 * Opt-in per server with TNLU_FX_SYNC=1 (the droplet), like the competitor scan: the laptop and
 * the droplet run against their own databases, and only the live one needs the rates. Without
 * it, Home falls back to the owner's manual rate (Settings).
 */

/** First run a couple of minutes after boot, so a deploy restart never competes with warm-up. */
const FIRST_RUN_DELAY_MS = 2 * 60 * 1000;
/** NBG publishes once a day; every 6 h picks up a new rate within hours and retries failures. */
const RUN_EVERY_MS = 6 * 60 * 60 * 1000;

const g = globalThis as unknown as { __tnluFxScheduler?: boolean };

async function runFxSync() {
  try {
    const result = await syncFxRates();
    if (result.requested > 0) {
      console.info(
        `[fx] NBG rates: ${result.requested} requested, ${result.stored} stored, ${result.noRate} without a rate, ` +
          `${result.failed} failed, ${result.remaining} left` + (result.error ? ` (last error: ${result.error})` : ""),
      );
    }
  } catch (err) {
    console.error("[fx] rate sync failed:", err instanceof Error ? err.message : err);
  }
}

export function startFxScheduler() {
  if (process.env.TNLU_FX_SYNC !== "1" || g.__tnluFxScheduler) return;
  g.__tnluFxScheduler = true;
  console.info("[fx] NBG rate sync enabled (TNLU_FX_SYNC=1)");
  setTimeout(() => void runFxSync(), FIRST_RUN_DELAY_MS);
  setInterval(() => void runFxSync(), RUN_EVERY_MS);
}
