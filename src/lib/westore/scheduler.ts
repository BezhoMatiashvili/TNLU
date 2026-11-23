import { cabinetEnabled, sanitize } from "@/lib/westore/cabinet/http";
import { runSetupVideoPass } from "@/lib/westore/setupVideo";
import { isFullSyncDue, reapInterruptedSends, runLightPass, runWestoreSync } from "@/lib/westore/sync";

/**
 * Westore status sync on its own timer (plan A4). Deliberately NOT part of the 60 s Meta tick
 * (lib/sync/scheduler.ts): that tick opens with the bot's reply sweep and its sync walk takes
 * ~45 min, while a parcel's status should land within minutes.
 *
 * Every 2 minutes a light pass (sends whose process died, unknown sends looked for by marker);
 * every hour the full sync instead (it includes the light pass). One tick at a time, and
 * sync.ts keeps one full sync per process; withCabinet serializes the cabinet itself.
 *
 * Every tick then runs the setup-video pass (setupVideo.ts): database reads unless a delivered
 * camera's buyer is due the video, so a customer who writes again gets a waiting one within minutes.
 *
 * Opt-in per server with TNLU_WESTORE_SYNC=1 (the droplet), on top of WESTORE_CABINET=1 (this
 * machine may talk to Westore at all): the laptop's copy of the database must never log in to
 * the owner's cabinet or move orders. Registered from instrumentation.ts.
 */

const TICK_MS = 2 * 60_000;
/** The first tick a little after boot, so a deploy restart doesn't compete with warm-up. */
const FIRST_TICK_MS = 2 * 60_000;
const BOOT_REAP_MS = 15_000;

type SchedulerState = { started: boolean; running: boolean };
const g = globalThis as typeof globalThis & { __tnluWestoreScheduler?: SchedulerState };

function errorText(err: unknown): string {
  return err instanceof Error ? sanitize(`${err.name}: ${err.message}`) : "non-error thrown";
}

async function tick(state: SchedulerState) {
  if (state.running) return;
  state.running = true;
  try {
    if (await isFullSyncDue()) {
      const summary = await runWestoreSync({ trigger: "schedule" });
      if (summary.status === "error") console.error(`[westore] status sync failed: ${summary.error}`);
    } else {
      const light = await runLightPass();
      if (light.reaped > 0 || light.resolved > 0) {
        console.info(`[westore] light pass: ${light.reaped} interrupted send(s) settled, ${light.resolved} unknown send(s) found in Westore`);
      }
    }
  } catch (err) {
    console.error("[westore] sync tick failed:", errorText(err));
  }
  try {
    // After the sync, so a status that just turned "delivered" is acted on in the same tick.
    await runSetupVideoPass();
  } finally {
    state.running = false;
  }
}

/** Safe to call more than once per process (and per dev reload): only the first call does anything. */
export function startWestoreScheduler() {
  const state = (g.__tnluWestoreScheduler ??= { started: false, running: false });
  if (state.started) return;
  state.started = true;

  if (!cabinetEnabled()) {
    if (process.env.TNLU_WESTORE_SYNC === "1") {
      console.warn('[westore] TNLU_WESTORE_SYNC=1 but WESTORE_CABINET is not "1": the status sync stays off on this server');
    }
    return;
  }

  // Sends interrupted by the restart that started this process (their holder's boot is gone):
  // settled by phase at boot, whether or not this server also runs the sync.
  setTimeout(() => {
    void reapInterruptedSends().then(
      (reaped) => {
        if (reaped > 0) console.info(`[westore] ${reaped} send(s) interrupted by the restart were settled`);
      },
      (err) => console.error("[westore] boot reap failed:", errorText(err)),
    );
  }, BOOT_REAP_MS);

  if (process.env.TNLU_WESTORE_SYNC !== "1") return;
  console.info("[westore] status sync enabled (TNLU_WESTORE_SYNC=1): light pass every 2 min, full sync hourly, setup videos every 2 min");
  setTimeout(() => void tick(state), FIRST_TICK_MS);
  setInterval(() => void tick(state), TICK_MS);
}
