// Boots the background sync scheduler once per server process.
//
// The Meta webhook (src/app/api/webhooks/meta/route.ts) is what makes the bot react within
// seconds of a new Messenger message. This interval is the fallback: it ingests ads/leads
// data, and at the head of every tick it sweeps for conversations whose reply is due —
// which is what lets a quiet window that was interrupted by a restart or deploy still be
// answered (see lib/bot/replyQueue.ts).
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  // Before the opt-out below: an extra server answers webhooks and runs the reply path too.
  //
  // One line in the journal with how the bot's no-deploy switches and numeric knobs were READ at boot (SWITCH-2 of the
  // review of 7 Nov: `BOT_OWNER_RULES=off` used to restart the service and change nothing, and nothing said so).
  // Every value comes from the code that acts on it, so the line is what this process will do, not what the
  // .env file says: a flip that did not take, a typo in a name, a variable lost in a cutover (as
  // TNLU_COMPETITOR_AUTOSCAN was on 24 Oct; this line lists only the bot's own switches) all show here
  // after the restart. A value a switch or a knob does not know is warned about once by the reader itself, and
  // shows here as the default it fell back to. Values only, never a secret and never the text of a variable: on, off
  // or log for a switch, the number the code settled on for a knob.
  // It must never keep the server from starting: any failure is one warning and the boot goes on.
  //
  // Here, after the runtime check, and not in a function of its own below: register() is bundled for the Edge runtime
  // too, where this return drops everything after it, but a top-level function is not dropped and its imports (the
  // reply graph, prisma, node:crypto, node:zlib) were bundled for the edge, with six new warnings in every build
  // that hid the real ones (R2-XC-4). The scheduler imports below are inline for the same reason.
  try {
    const [
      { ownerRulesEnabled, ANSWER_MIN_GAP_MS },
      { ownerMarkersEnabled },
      { threadRefreshEnabled, THREAD_REFRESH_TIMEOUT_MS },
      { defaultEchoDeps },
      { mediaEnabled },
      { readSwitch },
      { botLearningSchedulerEnabled },
      { QUIET_WINDOW_MS, MAX_WAIT_MS, MEDIA_HOLD_MAX_MS, NET_MEDIA_WAIT_MS },
    ] = await Promise.all([
      import("./lib/bot/pageRows"),
      import("./lib/bot/history"),
      import("./lib/bot/threadRefresh"),
      import("./lib/bot/webhookInbox"),
      import("./lib/bot/media"),
      import("./lib/bot/switches"),
      import("./lib/botLearning/scheduler"),
      import("./lib/bot/replyQueue"),
    ]);
    const state = (on: boolean) => (on ? "on" : "off");
    console.info(
      [
        "[switches]",
        `BOT_OWNER_RULES=${state(ownerRulesEnabled())}`,
        `BOT_OWNER_MARKERS=${state(ownerMarkersEnabled())}`,
        // reply.ts keeps its own reader of this one private and runs the silent turn only while the owner's lines are shown
        // to the model too (wantSilent = the switch AND BOT_OWNER_MARKERS): the same name and default (on), the same gate.
        `BOT_OWNER_SILENT_BOOKING=${state(readSwitch("BOT_OWNER_SILENT_BOOKING", true) && ownerMarkersEnabled() && ownerRulesEnabled())}`,
        `BOT_THREAD_REFRESH=${state(threadRefreshEnabled())}`,
        `BOT_ECHO_INGEST=${defaultEchoDeps.mode()}`,
        // The media kinds as the reply path reads them: images and voice need BOT_MEDIA on as well.
        `BOT_MEDIA=${state(mediaEnabled())}`,
        `BOT_MEDIA_IMAGES=${state(mediaEnabled("image"))}`,
        `BOT_MEDIA_VOICE=${state(mediaEnabled("audio"))}`,
        // Lessons in the prompt (lib/botLearning/store.ts); the job that makes new ones is TNLU_BOT_LEARNING, an opt-in.
        `BOT_LESSONS=${state(readSwitch("BOT_LESSONS", true))}`,
        `TNLU_BOT_LEARNING=${state(botLearningSchedulerEnabled(process.env))}`,
        // The knobs that hold milliseconds, as the code that waits on them read them (readNumber): a typo in .env is the default here.
        `BOT_QUIET_WINDOW_MS=${QUIET_WINDOW_MS}`,
        `BOT_MAX_WAIT_MS=${MAX_WAIT_MS}`,
        `BOT_ANSWER_MIN_GAP_MS=${ANSWER_MIN_GAP_MS}`,
        `BOT_THREAD_REFRESH_TIMEOUT_MS=${THREAD_REFRESH_TIMEOUT_MS}`,
        `BOT_MEDIA_HOLD_MAX_MS=${MEDIA_HOLD_MAX_MS}`,
        `BOT_NET_MEDIA_WAIT_MS=${NET_MEDIA_WAIT_MS}`,
      ].join(" "),
    );
  } catch (err) {
    console.warn("[switches] could not read the switch state:", err instanceof Error ? err.message : String(err));
  }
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
  // Lessons from the owner's hand-typed replies every 15 min, off unless TNLU_BOT_LEARNING=1
  // (lib/botLearning/scheduler.ts); the owner's switch (app_setting bot_learning) is read on every
  // run, and with no row it is off.
  const { startBotLearningScheduler } = await import("./lib/botLearning/scheduler");
  startBotLearningScheduler();
}
