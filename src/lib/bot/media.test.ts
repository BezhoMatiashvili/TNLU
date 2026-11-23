import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "@/lib/db";
import {
  botIsOnFor,
  captureFromGraph,
  captureFromWebhook,
  discoverMedia,
  kickUnderstanding,
  mediaEnabled,
  skipGlobalFlagForMedia,
  whenMediaIdle,
} from "./media";

// The switches that decide whether the bot looks at photos and listens to voice messages at all. The
// code ships dark: a release must not start sending customers' files to a model the moment it is
// deployed, so nothing is on until somebody sets it, and photos need two switches.

const NAMES = ["BOT_MEDIA", "BOT_MEDIA_IMAGES", "BOT_MEDIA_VOICE"] as const;
const keep: Partial<Record<(typeof NAMES)[number], string>> = {};

beforeEach(() => {
  for (const name of NAMES) {
    keep[name] = process.env[name];
    delete process.env[name];
  }
});

afterEach(() => {
  for (const name of NAMES) {
    if (keep[name] === undefined) delete process.env[name];
    else process.env[name] = keep[name];
  }
});

function state(values: Partial<Record<(typeof NAMES)[number], string>>): string {
  for (const [name, value] of Object.entries(values)) process.env[name] = value;
  return [mediaEnabled(), mediaEnabled("image"), mediaEnabled("audio")].join();
}

test("with nothing set the whole feature is off", () => {
  assert.equal(state({}), "false,false,false");
});

test("the kind switches do nothing without BOT_MEDIA", () => {
  assert.equal(state({ BOT_MEDIA_IMAGES: "1", BOT_MEDIA_VOICE: "1" }), "false,false,false");
});

test("BOT_MEDIA alone switches on the recording, and no kind with it", () => {
  assert.equal(state({ BOT_MEDIA: "1" }), "true,false,false");
});

test("photos need BOT_MEDIA and BOT_MEDIA_IMAGES; voice needs its own switch on top, after the live format check", () => {
  assert.equal(state({ BOT_MEDIA: "1", BOT_MEDIA_IMAGES: "1" }), "true,true,false");
  assert.equal(state({ BOT_MEDIA: "1", BOT_MEDIA_IMAGES: "1", BOT_MEDIA_VOICE: "1" }), "true,true,true");
});

test("the usual spellings, either way; anything else is the default, which is off", () => {
  for (const on of ["1", "true", "on", "yes", " ON ", "True"]) assert.equal(state({ BOT_MEDIA: on }), "true,false,false", on);
  for (const off of ["0", "false", "off", "no", "", "maybe", "enabled"]) assert.equal(state({ BOT_MEDIA: off }), "false,false,false", off);
  assert.equal(state({ BOT_MEDIA: "1", BOT_MEDIA_IMAGES: "off", BOT_MEDIA_VOICE: "yes" }), "true,false,true", "each kind has its own say");
});

// --- the bot's own switches stop media too (MEDIA-2) -------------------------------------------------------
//
// An owner who switches the bot off, for everyone or for one chat he is handling himself, expects no model
// to be reading that chat. Before this, the switches stopped replies only: a photo sent to a bot-off chat
// was still downloaded, described by a model and paid for.

type Calls = { name: string; args: unknown }[];

/** In-memory stand-ins for the tables the media module touches; `restore` puts the real ones back. */
function mediaWorld(opts: { global?: unknown; botEnabled?: boolean | null; switchesFail?: boolean; pendingRow?: Record<string, unknown> } = {}) {
  const calls: Calls = [];
  const originals: [Record<string, unknown>, Record<string, unknown>][] = [];
  const stub = (delegate: unknown, methods: Record<string, (...args: never[]) => unknown>) => {
    const target = delegate as Record<string, unknown>;
    originals.push([target, Object.fromEntries(Object.keys(methods).map((name) => [name, target[name]]))]);
    Object.assign(target, methods);
  };
  const record = (name: string, result: unknown) => async (args: unknown) => {
    calls.push({ name, args });
    return result;
  };
  stub(prisma.appSetting, {
    findUnique: async () => {
      if (opts.switchesFail) throw new Error("connection refused");
      return opts.global === undefined ? null : { key: "bot_enabled_global", value: opts.global };
    },
  });
  stub(prisma.conversation, {
    findUnique: async (args: { select?: { botEnabled?: boolean; pageId?: boolean } }) => {
      if (opts.botEnabled === null) return null;
      return args.select?.pageId ? { pageId: "page-1" } : { botEnabled: opts.botEnabled ?? true };
    },
  });
  stub(prisma.messageMedia, {
    findMany: record("messageMedia.findMany", opts.pendingRow ? [opts.pendingRow] : []),
    count: record("messageMedia.count", 0),
    aggregate: record("messageMedia.aggregate", { _sum: { costUsd: null } }),
    createMany: record("messageMedia.createMany", { count: 1 }),
    updateMany: record("messageMedia.updateMany", { count: 1 }),
    deleteMany: record("messageMedia.deleteMany", { count: 0 }),
  });
  stub(prisma.message, { findMany: record("message.findMany", []), findUnique: record("message.findUnique", null) });
  stub(prisma.botReplyAttempt, { findMany: record("botReplyAttempt.findMany", []) });
  return { calls, restore: () => { for (const [target, methods] of originals.reverse()) Object.assign(target, methods); } };
}

const photoEvent = (mid: string) => ({
  timestamp: Date.now(),
  message: { mid, attachments: [{ type: "image", payload: { url: "https://scontent.xx.fbcdn.net/v/t1/photo.jpg?oh=1" } }] },
});
const mediaWrites = (calls: Calls) => calls.filter((call) => /createMany|updateMany|deleteMany/.test(call.name));

const SWITCH_NAMES = ["BOT_MEDIA", "BOT_MEDIA_IMAGES", "BOT_MEDIA_VOICE"] as const;

test("botIsOnFor reads the global switch and the chat's own, like the claim, and fails open", async () => {
  skipGlobalFlagForMedia(false);
  const realError = console.error;
  const logged: string[] = [];
  console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
  try {
    for (const [label, opts, expected] of [
      ["on everywhere", { global: true, botEnabled: true }, true],
      ["the global switch off", { global: false, botEnabled: true }, false],
      ["the global switch missing is off, as in the claim", { botEnabled: true }, false],
      ["a value that is not true is off", { global: "true", botEnabled: true }, false],
      ["this chat switched off", { global: true, botEnabled: false }, false],
      ["a chat the database has never seen is nobody's switch", { global: true, botEnabled: null }, true],
      ["the switches cannot be read: media is looked at, as before", { switchesFail: true }, true],
    ] as const) {
      const world = mediaWorld(opts);
      try {
        assert.equal(await botIsOnFor("t_1"), expected, label);
      } finally {
        world.restore();
      }
    }
    assert.equal(logged.filter((line) => line.includes("reading the bot switches")).length, 1, "a failed read is logged once");
    // The verification seam skips the global switch only, never the chat's own.
    skipGlobalFlagForMedia(true);
    const world = mediaWorld({ botEnabled: true });
    try {
      assert.equal(await botIsOnFor("t_1"), true, "the seam: no global switch in the database");
    } finally {
      world.restore();
    }
    const off = mediaWorld({ botEnabled: false });
    try {
      assert.equal(await botIsOnFor("t_1"), false, "the seam leaves the chat's own switch alone");
    } finally {
      off.restore();
    }
  } finally {
    skipGlobalFlagForMedia(false);
    console.error = realError;
  }
});

test("with the bot off for a chat a photo is neither recorded nor understood; with it on it is", async () => {
  const keep = Object.fromEntries(SWITCH_NAMES.map((name) => [name, process.env[name]]));
  process.env.BOT_MEDIA = "1";
  process.env.BOT_MEDIA_IMAGES = "1";
  skipGlobalFlagForMedia(false);
  try {
    for (const [label, opts] of [
      ["the global switch off", { global: false, botEnabled: true }],
      ["the global switch missing", { botEnabled: true }],
      ["the chat switched off", { global: true, botEnabled: false }],
    ] as const) {
      const world = mediaWorld(opts);
      try {
        const captured = await captureFromWebhook({ event: photoEvent("m_off_1"), conversationId: "t_1", senderType: "customer" });
        const echoed = await captureFromWebhook({ event: photoEvent("m_off_2"), conversationId: "t_1", senderType: "page_human" });
        const thread = await captureFromGraph({
          conversationId: "t_1",
          pageId: "page-1",
          messages: [{ id: "m_off_3", from: { id: "psid" }, message: "", created_time: new Date().toISOString(), attachments: { data: [{ id: "1", mime_type: "image/jpeg", name: "a.jpg", image_data: { url: "https://scontent.xx.fbcdn.net/v/t1/a.jpg?oh=1" } }] } }],
        });
        await discoverMedia("t_1", ["m_off_4"]);
        await whenMediaIdle();
        assert.deepEqual([captured.created, echoed.created, thread.created], [0, 0, 0], label);
        assert.deepEqual(world.calls.map((call) => call.name), [], `${label}: not a single read or write of message_media`);
      } finally {
        world.restore();
      }
    }
    // The control: the bot is on, and the same event writes its row.
    const on = mediaWorld({ global: true, botEnabled: true });
    try {
      const captured = await captureFromWebhook({ event: photoEvent("m_on_1"), conversationId: "t_1", senderType: "customer" });
      await whenMediaIdle();
      assert.equal(captured.created, 1, "the bot on: the row is written");
      assert.equal(mediaWrites(on.calls).filter((call) => call.name === "messageMedia.createMany").length, 1);
    } finally {
      on.restore();
    }
  } finally {
    for (const name of SWITCH_NAMES) {
      if (keep[name] === undefined) delete process.env[name];
      else process.env[name] = keep[name];
    }
  }
});

test("a pending row of a chat that was switched off since is left exactly as it is: no claim, no download, no model", async () => {
  const keep = Object.fromEntries(SWITCH_NAMES.map((name) => [name, process.env[name]]));
  process.env.BOT_MEDIA = "1";
  process.env.BOT_MEDIA_IMAGES = "1";
  skipGlobalFlagForMedia(false);
  const realFetch = globalThis.fetch;
  const fetched: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    fetched.push(String(input));
    throw new Error("a network call was attempted");
  }) as typeof fetch;
  const pending = {
    id: "mm1", messageId: "m_pending", conversationId: "t_1", position: 0, kind: "image", senderType: "customer",
    sourceUrl: "https://scontent.xx.fbcdn.net/v/t1/photo.jpg?oh=1", attempts: 0,
  };
  try {
    const off = mediaWorld({ global: true, botEnabled: false, pendingRow: pending });
    try {
      kickUnderstanding("m_pending");
      await whenMediaIdle();
      assert.deepEqual(mediaWrites(off.calls), [], "the row is not claimed, retried, settled or given up on");
      assert.deepEqual(fetched, [], "nothing was downloaded");
    } finally {
      off.restore();
    }
    // The control: with the bot on the same job claims the row (it then ends however the stubs let it).
    const realLog = console.log;
    const realWarn = console.warn;
    console.log = () => undefined;
    console.warn = () => undefined;
    const on = mediaWorld({ global: true, botEnabled: true, pendingRow: pending });
    try {
      kickUnderstanding("m_pending");
      await whenMediaIdle();
      assert.ok(mediaWrites(on.calls).some((call) => call.name === "messageMedia.updateMany"), "the bot on: the job claims the row");
    } finally {
      on.restore();
      console.log = realLog;
      console.warn = realWarn;
    }
  } finally {
    globalThis.fetch = realFetch;
    for (const name of SWITCH_NAMES) {
      if (keep[name] === undefined) delete process.env[name];
      else process.env[name] = keep[name];
    }
  }
});
