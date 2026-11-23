import { test } from "node:test";
import assert from "node:assert/strict";
import type { MessengerEvent } from "@/lib/meta/webhook";
import { defaultEchoDeps, handlePageEcho, type EchoDeps, type EchoMessageRow, type EchoRecord } from "./webhookInbox";
import { resetSwitchWarnings } from "./switches";

// The echo of a message the Page sent, against fake dependencies: no database, no Graph, no queue.
// What must hold: only somebody else's message is ever stored, an existing row is never touched,
// and nothing is stored at all unless our own app ids are known.

const PAGE = "104913285172189";
const PSID = "psid-nino";
const CONVERSATION = "t_nino";
const OUR_APP = "1111111111111111";
const OUR_MESSENGER_APP = "2222222222222222";
/** The app id Meta's Page inbox sends under, as its documentation prints it. */
const PAGE_INBOX_APP = "263902037430900";

function echo(over: Partial<NonNullable<MessengerEvent["message"]>> = {}, event: Partial<MessengerEvent> = {}): MessengerEvent {
  return {
    sender: { id: PAGE },
    recipient: { id: PSID },
    timestamp: Date.UTC(2026, 10, 6, 10, 0, 0, 250),
    message: { mid: "m_echo_1", is_echo: true, app_id: PAGE_INBOX_APP, text: "დიახ, 220-ად მოგცემთ", ...over },
    ...event,
  };
}

function world(opts: {
  mode?: "on" | "log" | "off";
  ownAppIds?: string[] | null;
  conversations?: Record<string, string>;
  botReplies?: string[];
  /** Message ids already in the database. */
  existing?: string[];
  logFails?: boolean;
  captureFails?: boolean;
} = {}) {
  const messages = new Map<string, EchoMessageRow>();
  const existing = new Set(opts.existing ?? []);
  const records: EchoRecord[] = [];
  const scheduled: string[] = [];
  const lookups: string[] = [];
  /** What happened, in order: the proof that a capture comes before the row it belongs to. */
  const order: string[] = [];
  const captured: { conversationId: string; mid: string | undefined }[] = [];
  const deps: EchoDeps = {
    mode: () => opts.mode ?? "on",
    ownAppIds: () => (opts.ownAppIds === undefined ? [OUR_APP, OUR_MESSENGER_APP] : opts.ownAppIds),
    async findConversationId(pageId, psid) {
      lookups.push(`${pageId}:${psid}`);
      return (opts.conversations ?? { [`${PAGE}:${PSID}`]: CONVERSATION })[`${pageId}:${psid}`] ?? null;
    },
    async isBotReply(messageId) {
      return (opts.botReplies ?? []).includes(messageId);
    },
    async captureMedia({ conversationId, event }) {
      order.push("capture");
      captured.push({ conversationId, mid: event.message?.mid });
      if (opts.captureFails) throw new Error('relation "message_media" does not exist');
    },
    async storeMessage(row) {
      order.push("store");
      if (existing.has(row.messageId) || messages.has(row.messageId)) return false;
      messages.set(row.messageId, row);
      return true;
    },
    async logEcho(record) {
      if (opts.logFails) throw new Error('relation "page_echo" does not exist');
      if (!records.some((r) => r.messageId === record.messageId)) records.push(record);
    },
    async schedule(conversationId) {
      scheduled.push(conversationId);
    },
  };
  return { deps, messages, records, scheduled, lookups, order, captured };
}

test("what the owner typed in the Page inbox is stored as the Page's message and the queue is told", async () => {
  const w = world();
  assert.equal(await handlePageEcho(PAGE, echo(), w.deps), "stored");
  const row = w.messages.get("m_echo_1")!;
  assert.deepEqual(
    { conversationId: row.conversationId, pageId: row.pageId, text: row.text, at: row.createdTime.toISOString() },
    { conversationId: CONVERSATION, pageId: PAGE, text: "დიახ, 220-ად მოგცემთ", at: "2026-11-06T10:00:00.250Z" },
  );
  // The customer is the RECIPIENT of an echo; reading the sender as the customer is what lost these.
  assert.deepEqual(w.lookups, [`${PAGE}:${PSID}`]);
  assert.deepEqual(w.scheduled, [CONVERSATION]);
  assert.deepEqual(w.records, [
    {
      messageId: "m_echo_1",
      conversationId: CONVERSATION,
      appId: PAGE_INBOX_APP,
      metadata: null,
      hasText: true,
      attachments: 0,
      outcome: "stored",
      sentAt: new Date("2026-11-06T10:00:00.250Z"),
    },
  ]);
});

test("our own apps' echoes are never stored, whichever of the two sent and however the id is typed", async () => {
  for (const appId of [OUR_APP, OUR_MESSENGER_APP, Number(OUR_APP)]) {
    const w = world();
    assert.equal(await handlePageEcho(PAGE, echo({ app_id: appId }), w.deps), "own_app");
    assert.equal(w.messages.size, 0);
    assert.deepEqual(w.scheduled, []);
    assert.deepEqual(w.records.map((r) => [r.outcome, r.appId, r.conversationId]), [["own_app", String(appId), null]]);
    assert.deepEqual(w.lookups, [], "decided before any lookup");
  }
});

test("an echo that is only a photo is stored, with no text", async () => {
  const w = world();
  const photo = echo({ text: undefined, mid: "m_photo", attachments: [{ type: "image", payload: { url: "https://scontent.example/p.jpg" } }] });
  assert.equal(await handlePageEcho(PAGE, photo, w.deps), "stored");
  assert.equal(w.messages.get("m_photo")!.text, "");
  assert.deepEqual([w.records[0].hasText, w.records[0].attachments], [false, 1]);
  assert.deepEqual(w.scheduled, [CONVERSATION]);
});

test("without our own app ids nothing is stored: the bot's own echo could not be told apart", async () => {
  const w = world({ ownAppIds: null });
  assert.equal(await handlePageEcho(PAGE, echo(), w.deps), "not_configured");
  assert.equal(await handlePageEcho(PAGE, echo({ mid: "m_2", app_id: OUR_APP }), w.deps), "not_configured");
  assert.equal(w.messages.size, 0);
  assert.deepEqual(w.scheduled, []);
  assert.deepEqual(w.records.map((r) => r.outcome), ["not_configured", "not_configured"]);
});

test("a message that is already in the database is left exactly as it is", async () => {
  // The bot's own row, or one the sync or the thread read stored first.
  const w = world({ existing: ["m_echo_1"] });
  assert.equal(await handlePageEcho(PAGE, echo(), w.deps), "exists");
  assert.equal(w.messages.size, 0, "no second row, no rewrite");
  assert.deepEqual(w.scheduled, [], "whoever stored it has already told the queue");
  assert.equal(w.records[0].outcome, "exists");
});

test("the same echo delivered twice (both apps are subscribed) is stored once", async () => {
  const w = world();
  const outcomes = await Promise.all([handlePageEcho(PAGE, echo(), w.deps), handlePageEcho(PAGE, echo(), w.deps)]);
  assert.deepEqual([...outcomes].sort(), ["exists", "stored"]);
  assert.equal(w.messages.size, 1);
  assert.deepEqual(w.scheduled, [CONVERSATION]);
  assert.equal(w.records.length, 1);
});

test("a message the reply log already has as the bot's is not stored again", async () => {
  // An echo with no app id at all cannot be matched to our apps; the reply log still knows it.
  const w = world({ botReplies: ["m_echo_1"] });
  assert.equal(await handlePageEcho(PAGE, echo({ app_id: undefined }), w.deps), "known_bot");
  assert.equal(w.messages.size, 0);
  assert.deepEqual(w.scheduled, []);
});

test("an echo for a chat the database has never seen stores nothing and creates no conversation", async () => {
  const w = world({ conversations: {} });
  assert.equal(await handlePageEcho(PAGE, echo(), w.deps), "unknown_chat");
  assert.equal(w.messages.size, 0);
  assert.deepEqual(w.scheduled, []);
  assert.deepEqual(w.records.map((r) => [r.outcome, r.conversationId]), [["unknown_chat", null]]);
  // EchoDeps has no way to create one: that is the guarantee.
  assert.deepEqual(Object.keys(w.deps).sort(), ["captureMedia", "findConversationId", "isBotReply", "logEcho", "mode", "ownAppIds", "schedule", "storeMessage"]);
});

test("log mode records the echo and stores no message; off ignores echoes altogether", async () => {
  const log = world({ mode: "log" });
  assert.equal(await handlePageEcho(PAGE, echo(), log.deps), "log_only");
  assert.equal(log.messages.size, 0);
  assert.deepEqual(log.scheduled, []);
  assert.deepEqual(log.records.map((r) => [r.outcome, r.conversationId, r.appId]), [["log_only", CONVERSATION, PAGE_INBOX_APP]]);

  const off = world({ mode: "off" });
  assert.equal(await handlePageEcho(PAGE, echo(), off.deps), null);
  assert.deepEqual([off.messages.size, off.records.length, off.scheduled.length, off.lookups.length], [0, 0, 0, 0]);
});

test("events that are not an echo of this Page's message are not handled here", async () => {
  const w = world();
  assert.equal(await handlePageEcho(PAGE, echo({ is_echo: false }), w.deps), null, "a customer's message");
  assert.equal(await handlePageEcho(PAGE, echo({ mid: undefined }), w.deps), null, "no message id");
  assert.equal(await handlePageEcho(PAGE, echo({}, { sender: { id: "another-page" } }), w.deps), null, "another Page's echo");
  assert.deepEqual([w.messages.size, w.records.length, w.scheduled.length], [0, 0, 0]);
});

test("the echo record failing never costs the message", async () => {
  const w = world({ logFails: true });
  assert.equal(await handlePageEcho(PAGE, echo(), w.deps), "stored");
  assert.equal(w.messages.size, 1);
  assert.deepEqual(w.scheduled, [CONVERSATION]);
});

test("metadata and Meta's timestamp are kept; a missing timestamp is not invented in the record", async () => {
  const w = world();
  await handlePageEcho(PAGE, echo({ metadata: "tnlu-mcp:today-220" }, { timestamp: undefined }), w.deps);
  assert.equal(w.records[0].metadata, "tnlu-mcp:today-220");
  assert.equal(w.records[0].sentAt, null);
  assert.ok(w.messages.get("m_echo_1")!.createdTime instanceof Date, "the row still needs a time");
});

// --- photos and voice notes in an echo ---------------------------------------------------------------

const VOICE = { type: "audio", payload: { url: "https://cdn.fbsbx.com/v/voice.mp4" } };

test("a voice note the owner sent is captured, and before its row is stored", async () => {
  const w = world();
  const note = echo({ text: undefined, mid: "m_voice", attachments: [VOICE] });
  assert.equal(await handlePageEcho(PAGE, note, w.deps), "stored");
  assert.deepEqual(w.order, ["capture", "store"], "a claim that finds the row must find its media");
  assert.deepEqual(w.captured, [{ conversationId: CONVERSATION, mid: "m_voice" }]);
  assert.equal(w.messages.get("m_voice")!.text, "");
  assert.deepEqual(w.scheduled, [CONVERSATION]);
});

test("a typed echo has no media to record, and nothing is asked of the capture", async () => {
  const w = world();
  assert.equal(await handlePageEcho(PAGE, echo(), w.deps), "stored");
  assert.deepEqual(w.order, ["store"]);
});

test("only an echo that will be stored is captured: not our own app's, not the bot's, not a chat nobody knows", async () => {
  const photo = (over: Partial<NonNullable<MessengerEvent["message"]>> = {}) =>
    echo({ text: undefined, attachments: [{ type: "image", payload: { url: "https://scontent.fbcdn.net/p.jpg" } }], ...over });
  const own = world();
  assert.equal(await handlePageEcho(PAGE, photo({ app_id: OUR_APP }), own.deps), "own_app");
  const bot = world({ botReplies: ["m_echo_1"] });
  assert.equal(await handlePageEcho(PAGE, photo({ app_id: undefined }), bot.deps), "known_bot");
  const unknown = world({ conversations: {} });
  assert.equal(await handlePageEcho(PAGE, photo(), unknown.deps), "unknown_chat");
  const unconfigured = world({ ownAppIds: null });
  assert.equal(await handlePageEcho(PAGE, photo(), unconfigured.deps), "not_configured");
  const log = world({ mode: "log" });
  assert.equal(await handlePageEcho(PAGE, photo(), log.deps), "log_only");
  assert.deepEqual([own, bot, unknown, unconfigured, log].map((w) => w.captured.length), [0, 0, 0, 0, 0]);
});

test("a capture that fails never costs the owner's message", async () => {
  const w = world({ captureFails: true });
  const realError = console.error;
  console.error = () => undefined;
  try {
    assert.equal(await handlePageEcho(PAGE, echo({ text: undefined, mid: "m_photo", attachments: [VOICE] }), w.deps), "stored");
  } finally {
    console.error = realError;
  }
  assert.equal(w.messages.size, 1);
  assert.deepEqual(w.scheduled, [CONVERSATION]);
});

test("BOT_OWNER_RULES=0 is the world as it was: echoes are recorded and stored nowhere, not ingested", () => {
  const keep = { rules: process.env.BOT_OWNER_RULES, echo: process.env.BOT_ECHO_INGEST };
  try {
    delete process.env.BOT_ECHO_INGEST;
    process.env.BOT_OWNER_RULES = "0";
    assert.equal(defaultEchoDeps.mode(), "log", "the rules off: the page_echo record is still written, no message is stored, nothing is scheduled");
    for (const off of ["off", "false", "no", " OFF "]) {
      process.env.BOT_OWNER_RULES = off;
      assert.equal(defaultEchoDeps.mode(), "log", JSON.stringify(off));
    }
    // An explicit "off" for the echoes is stricter than "log" and is kept.
    process.env.BOT_ECHO_INGEST = "off";
    assert.equal(defaultEchoDeps.mode(), "off");
    process.env.BOT_ECHO_INGEST = "log";
    assert.equal(defaultEchoDeps.mode(), "log");
    process.env.BOT_ECHO_INGEST = "1";
    assert.equal(defaultEchoDeps.mode(), "log", "with the rules off even an explicit on is only a record");
    // With the rules on (or unset) nothing changes.
    delete process.env.BOT_OWNER_RULES;
    delete process.env.BOT_ECHO_INGEST;
    assert.equal(defaultEchoDeps.mode(), "on");
  } finally {
    if (keep.rules === undefined) delete process.env.BOT_OWNER_RULES;
    else process.env.BOT_OWNER_RULES = keep.rules;
    if (keep.echo === undefined) delete process.env.BOT_ECHO_INGEST;
    else process.env.BOT_ECHO_INGEST = keep.echo;
  }
});

test("which apps are ours, from the environment: every app this process sends through must be known", () => {
  const names = ["META_APP_ID", "META_MESSENGER_APP_ID", "META_MESSENGER_APP_SECRET", "META_MESSENGER_SYSTEM_USER_TOKEN", "BOT_ECHO_INGEST"] as const;
  const keep = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  const set = (values: Partial<Record<(typeof names)[number], string>>) => {
    for (const name of names) delete process.env[name];
    Object.assign(process.env, values);
  };
  try {
    set({});
    assert.equal(defaultEchoDeps.ownAppIds(), null, "nothing configured");
    set({ META_APP_ID: OUR_APP });
    assert.deepEqual(defaultEchoDeps.ownAppIds(), [OUR_APP], "one app, and only one in use");
    set({ META_APP_ID: OUR_APP, META_MESSENGER_APP_SECRET: "secret" });
    assert.equal(defaultEchoDeps.ownAppIds(), null, "the second app sends, and its id is unknown");
    set({ META_APP_ID: OUR_APP, META_MESSENGER_SYSTEM_USER_TOKEN: "token" });
    assert.equal(defaultEchoDeps.ownAppIds(), null);
    set({ META_MESSENGER_APP_ID: OUR_MESSENGER_APP, META_MESSENGER_APP_SECRET: "secret" });
    assert.equal(defaultEchoDeps.ownAppIds(), null, "the first app's id is always needed");
    set({ META_APP_ID: ` ${OUR_APP} `, META_MESSENGER_APP_ID: OUR_MESSENGER_APP, META_MESSENGER_APP_SECRET: "secret" });
    assert.deepEqual(defaultEchoDeps.ownAppIds(), [OUR_APP, OUR_MESSENGER_APP]);

    assert.equal(defaultEchoDeps.mode(), "on", "on unless switched");
    set({ BOT_ECHO_INGEST: "log" });
    assert.equal(defaultEchoDeps.mode(), "log");
    set({ BOT_ECHO_INGEST: "0" });
    assert.equal(defaultEchoDeps.mode(), "off");
    set({ BOT_ECHO_INGEST: "1" });
    assert.equal(defaultEchoDeps.mode(), "on");
    // Every spelling of off, as the other switches read them: only "0" and "off" used to work.
    for (const off of ["off", "OFF", "false", "False", "no", " No ", "0 ", "\toff"]) {
      set({ BOT_ECHO_INGEST: off });
      assert.equal(defaultEchoDeps.mode(), "off", JSON.stringify(off));
    }
    for (const log of ["log", "LOG", " log "]) {
      set({ BOT_ECHO_INGEST: log });
      assert.equal(defaultEchoDeps.mode(), "log", JSON.stringify(log));
    }
    const realWarn = console.warn;
    console.warn = () => undefined; // "maybe" is an unrecognised value: said once, and what it says is the next test's business
    try {
      for (const on of ["on", "yes", "true", "", "maybe"]) {
        set({ BOT_ECHO_INGEST: on });
        assert.equal(defaultEchoDeps.mode(), "on", JSON.stringify(on));
      }
    } finally {
      console.warn = realWarn;
    }
  } finally {
    for (const name of names) {
      if (keep[name] === undefined) delete process.env[name];
      else process.env[name] = keep[name];
    }
  }
});

test("BOT_ECHO_INGEST: a value the switch does not know is the default and is said once, like every other switch (R2-XC-5)", () => {
  // It used to have a parse of its own: "disabled" was neither an off spelling nor "log", so the echoes stayed on and nothing
  // said so, while the boot line printed BOT_ECHO_INGEST=on: the operator believed they were off.
  const keep = { echo: process.env.BOT_ECHO_INGEST, rules: process.env.BOT_OWNER_RULES };
  const realWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(" "));
  resetSwitchWarnings();
  try {
    delete process.env.BOT_OWNER_RULES;
    for (const unknown of ["disabled", "enabled", " Disabled ", "maybe", "2", "of"]) {
      process.env.BOT_ECHO_INGEST = unknown;
      assert.equal(defaultEchoDeps.mode(), "on", `${JSON.stringify(unknown)} stays on`);
    }
    // One line per distinct value (case and spaces are not distinct), naming the switch and what it does accept.
    assert.equal(warnings.length, 5, warnings.join(" | "));
    assert.match(warnings[0]!, /BOT_ECHO_INGEST="disabled".*0\/off\/false\/no.*1\/on\/true\/yes or log.*stays on/);
    assert.deepEqual(
      warnings.map((line) => /BOT_ECHO_INGEST="([^"]*)"/.exec(line)?.[1]),
      ["disabled", "enabled", "maybe", "2", "of"],
    );
    // Asked again, nothing more; and a value it does know is never a line.
    warnings.length = 0;
    for (const raw of ["disabled", "log", "LOG", "off", "0", "no", "on", "yes", "1", "", "   "]) {
      process.env.BOT_ECHO_INGEST = raw;
      defaultEchoDeps.mode();
    }
    delete process.env.BOT_ECHO_INGEST;
    defaultEchoDeps.mode();
    assert.deepEqual(warnings, [], "a repeat, a known spelling, blank and unset are not worth a line");

    // With the rules off the echoes are only recorded, whatever the value, and an explicit off is still stricter.
    process.env.BOT_OWNER_RULES = "0";
    process.env.BOT_ECHO_INGEST = "gibberish";
    assert.equal(defaultEchoDeps.mode(), "log", "an unrecognised value with the rules off: the record only");
    assert.equal(warnings.length, 1, warnings.join(" | "));
    process.env.BOT_ECHO_INGEST = "off";
    assert.equal(defaultEchoDeps.mode(), "off");
  } finally {
    console.warn = realWarn;
    resetSwitchWarnings();
    for (const [name, value] of [["BOT_ECHO_INGEST", keep.echo], ["BOT_OWNER_RULES", keep.rules]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
