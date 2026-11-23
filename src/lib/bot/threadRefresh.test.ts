import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { GraphNetworkError, MetaApiError } from "@/lib/meta/client";
import { prisma } from "@/lib/db";
import type { MessageFields } from "@/lib/sync/conversationsSync";
import { THREAD_MEDIA_FIELDS } from "./mediaCore";
import {
  REFRESH_BREAKER_MS,
  THREAD_FIELDS,
  THREAD_REFRESH_LIMIT,
  THREAD_REFRESH_TIMEOUT_MS,
  defaultThreadRefreshDeps,
  findOwnerAnswer,
  refreshThread,
  resetThreadRefreshState,
  threadFields,
  threadRefreshEnabled,
  type ThreadMessage,
  type ThreadRefreshDeps,
} from "./threadRefresh";

// The read of a thread from Meta that sits in front of a reply, against a scripted Graph and an
// in-memory store. Nothing here touches the network or a database.

const PAGE = "104913285172189";
const CONVERSATION = "t_refresh_1";

function message(id: string, secondsAgo: number, from = "psid-1", text = `text ${id}`): ThreadMessage {
  return { id, from: { id: from }, message: text, created_time: new Date(Date.UTC(2026, 10, 6, 10, 0, 0) - secondsAgo * 1000).toISOString() };
}

function world(opts: {
  /** Newest first, as Graph serves them. */
  messages?: ThreadMessage[];
  stored?: string[];
  fetch?: (call: number) => Promise<ThreadMessage[]>;
  pageId?: string | null;
  captureFails?: boolean;
} = {}) {
  const stored = new Set(opts.stored ?? []);
  const upserts: { id: string; pageId: string; conversationId: string; msg: MessageFields }[] = [];
  const fetches: { pageId: string; conversationId: string; timeoutMs: number }[] = [];
  /** What happened, in order: the proof that media is captured before any message row is written. */
  const order: string[] = [];
  const captures: { conversationId: string; pageId: string; ids: string[] }[] = [];
  let clock = Date.UTC(2026, 10, 6, 10, 0, 0);
  const deps: ThreadRefreshDeps = {
    pageIdOf: async () => (opts.pageId === undefined ? PAGE : opts.pageId),
    fetchMessages: async (pageId, conversationId, timeoutMs) => {
      fetches.push({ pageId, conversationId, timeoutMs });
      return opts.fetch ? opts.fetch(fetches.length) : opts.messages ?? [];
    },
    store: async () => ({
      async storedMessageIds(ids) {
        return new Set(ids.filter((id) => stored.has(id)));
      },
      async upsertMessage(pageId, conversationId, msg) {
        order.push(`upsert ${msg.id}`);
        upserts.push({ id: msg.id, pageId, conversationId, msg });
        stored.add(msg.id);
      },
    }),
    captureMedia: async (conversationId, pageId, messages) => {
      order.push("capture");
      captures.push({ conversationId, pageId, ids: messages.map((m) => m.id) });
      if (opts.captureFails) throw new Error('relation "message_media" does not exist');
    },
    now: () => clock,
  };
  return { deps, upserts, fetches, order, captures, advance: (ms: number) => (clock += ms) };
}

/** Holds a timer, as a real socket would, so the event loop stays alive while the read "hangs". */
function hangs(ms = 5_000): Promise<ThreadMessage[]> {
  return new Promise((resolve) => setTimeout(() => resolve([]), ms).unref());
}

beforeEach(() => {
  resetThreadRefreshState();
  delete process.env.BOT_THREAD_REFRESH;
  delete process.env.BOT_MEDIA;
});

test("only the messages the database lacks are written, oldest first", async () => {
  const w = world({
    messages: [message("m4", 1, PAGE, "დიახ, 220-ად"), message("m3", 20), message("m2", 40), message("m1", 60)],
    stored: ["m1", "m3"],
  });
  const result = await refreshThread(CONVERSATION, {}, w.deps);
  assert.deepEqual(result, { ok: true, inserted: 2 });
  assert.deepEqual(w.upserts.map((u) => u.id), ["m2", "m4"], "the stored rows are not rewritten");
  assert.deepEqual({ id: w.upserts[0].id, pageId: w.upserts[0].pageId, conversationId: w.upserts[0].conversationId }, { id: "m2", pageId: PAGE, conversationId: CONVERSATION });
  assert.equal(w.fetches.length, 1);
});

test("nothing new: no write at all", async () => {
  const w = world({ messages: [message("m2", 1), message("m1", 60)], stored: ["m1", "m2"] });
  assert.deepEqual(await refreshThread(CONVERSATION, {}, w.deps), { ok: true, inserted: 0 });
  assert.equal(w.upserts.length, 0);
  assert.deepEqual(await refreshThread(CONVERSATION, {}, world({ messages: [] }).deps), { ok: true, inserted: 0 });
});

test("two calls for one conversation at once share a single read", async () => {
  let release: (messages: ThreadMessage[]) => void = () => undefined;
  // Only the first read is held; the one after it answers. A call that waited out the whole deadline here would
  // pass anyway, and with a long default (T2-REFRESH-LIMIT) the suite took two minutes and nobody noticed.
  const w = world({ fetch: (call) => (call === 1 ? new Promise((resolve) => (release = resolve)) : Promise.resolve([])) });
  const first = refreshThread(CONVERSATION, {}, w.deps);
  const second = refreshThread(CONVERSATION, {}, w.deps);
  await new Promise((resolve) => setImmediate(resolve));
  release([message("m1", 1)]);
  assert.deepEqual(await Promise.all([first, second]), [
    { ok: true, inserted: 1 },
    { ok: true, inserted: 1 },
  ]);
  assert.equal(w.fetches.length, 1);
  assert.equal(w.upserts.length, 1);
  // The slot is free again afterwards, and another conversation never waited on it.
  await refreshThread(CONVERSATION, {}, w.deps);
  assert.equal(w.fetches.length, 2);
});

test("a read that stalls is given up on after the limit, with exactly one request", async () => {
  const w = world({ fetch: () => hangs() });
  const started = Date.now();
  const result = await refreshThread(CONVERSATION, { timeoutMs: 20 }, w.deps);
  assert.deepEqual(result, { ok: false, inserted: 0 });
  assert.ok(Date.now() - started < 2_000, `gave up after ${Date.now() - started} ms`);
  assert.equal(w.fetches.length, 1, "no retry");
  assert.equal(w.fetches[0].timeoutMs, 20, "the request is told the same limit");
  assert.equal(w.upserts.length, 0);
});

test("the read is given a short deadline by default, and that is the number handed to the request", async () => {
  // The second read of every turn sits between the model and the send, inside the 120 s lease: a stalled Graph call
  // that was allowed two minutes would hold the turn past it, the customer's next message would start a second turn
  // and the first would send its reply on top (T2-REFRESH-LIMIT). The classifier's and the photo helper's deadlines
  // are pinned; this one was not.
  const w = world({ messages: [] });
  await refreshThread(CONVERSATION, {}, w.deps);
  assert.equal(w.fetches[0].timeoutMs, THREAD_REFRESH_TIMEOUT_MS, "the constant is what is handed down");
  if (process.env.BOT_THREAD_REFRESH_TIMEOUT_MS === undefined) {
    assert.equal(THREAD_REFRESH_TIMEOUT_MS, 2_500, "unset: the default, which has to stay well inside a lease the model's own 90 s deadline shares");
  }
});

test("it never throws: Graph failing, the store failing, the conversation lookup failing", async () => {
  const graphDown = world({ fetch: async () => Promise.reject(new GraphNetworkError("Graph GET t_1/messages failed: fetch failed [ECONNRESET]", 1)) });
  assert.deepEqual(await refreshThread(CONVERSATION, {}, graphDown.deps), { ok: false, inserted: 0 });

  const storeDown = world({ messages: [message("m1", 1)] });
  storeDown.deps.store = async () => ({
    storedMessageIds: async () => Promise.reject(new Error("connection refused")),
    upsertMessage: async () => undefined,
  });
  assert.deepEqual(await refreshThread(CONVERSATION, {}, storeDown.deps), { ok: false, inserted: 0 });

  const lookupDown = world();
  lookupDown.deps.pageIdOf = async () => Promise.reject(new Error("connection refused"));
  assert.deepEqual(await refreshThread(CONVERSATION, {}, lookupDown.deps), { ok: false, inserted: 0 });

  const clockDown = world();
  clockDown.deps.now = () => {
    throw new Error("no clock");
  };
  assert.deepEqual(await refreshThread(CONVERSATION, {}, clockDown.deps), { ok: false, inserted: 0 });
});

test("a rate limit or a refused token pauses every read for ten minutes; a dropped connection does not", async () => {
  for (const refusal of [
    new MetaApiError("(#4) Application request limit reached", 4),
    new MetaApiError("Error validating access token", 190),
  ]) {
    resetThreadRefreshState();
    const w = world({ fetch: async (call) => (call === 1 ? Promise.reject(refusal) : [message("m1", 1)]) });
    assert.deepEqual(await refreshThread(CONVERSATION, {}, w.deps), { ok: false, inserted: 0 });
    // Paused: not this conversation, not any other.
    assert.deepEqual(await refreshThread(CONVERSATION, {}, w.deps), { ok: false, inserted: 0 });
    assert.deepEqual(await refreshThread("t_other", {}, w.deps), { ok: false, inserted: 0 });
    assert.equal(w.fetches.length, 1, "no request while paused");
    // Literal minutes first, not the exported constant: a test that moves by the number it tests passes for any
    // number (a breaker of 1 ms went unnoticed that way, and a rate-limited token was then read again on every reply).
    w.advance(9 * 60_000);
    await refreshThread(CONVERSATION, {}, w.deps);
    assert.equal(w.fetches.length, 1, "still paused nine minutes after the refusal");
    // Then the boundary itself, which is what the constant is for: no off-by-one in when the pause ends.
    w.advance(REFRESH_BREAKER_MS - 9 * 60_000 - 1_000);
    await refreshThread(CONVERSATION, {}, w.deps);
    assert.equal(w.fetches.length, 1, "still paused a second before the ten minutes are up");
    w.advance(2_000);
    assert.deepEqual(await refreshThread(CONVERSATION, {}, w.deps), { ok: true, inserted: 1 }, "free again just after");
    assert.equal(w.fetches.length, 2);
    assert.equal(REFRESH_BREAKER_MS, 10 * 60_000, "ten minutes: free again well inside eleven");
  }

  resetThreadRefreshState();
  const flaky = world({ fetch: async (call) => (call === 1 ? Promise.reject(new GraphNetworkError("fetch failed", 1)) : [message("m1", 1)]) });
  await refreshThread(CONVERSATION, {}, flaky.deps);
  assert.deepEqual(await refreshThread(CONVERSATION, {}, flaky.deps), { ok: true, inserted: 1 }, "the next read goes out at once");
});

test("no read for a conversation with no Page (unknown, or a website chat), or when switched off", async () => {
  const website = world({ pageId: null, messages: [message("m1", 1)] });
  assert.deepEqual(await refreshThread("web:abc", {}, website.deps), { ok: false, inserted: 0 });
  assert.equal(website.fetches.length, 0);

  process.env.BOT_THREAD_REFRESH = "0";
  const off = world({ messages: [message("m1", 1)] });
  assert.deepEqual(await refreshThread(CONVERSATION, {}, off.deps), { ok: false, inserted: 0 });
  assert.equal(off.fetches.length, 0);
});

test("the real request: 25 newest messages, one attempt, and the short deadline reaches the socket", async () => {
  const realFetch = globalThis.fetch;
  const keep = { token: process.env.META_SYSTEM_USER_TOKEN, version: process.env.META_GRAPH_API_VERSION };
  process.env.META_SYSTEM_USER_TOKEN = "fake-system-token";
  process.env.META_GRAPH_API_VERSION = "v99.0";
  const calls: { path: string; params: URLSearchParams; signal: AbortSignal | null }[] = [];
  let stall = false;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, "graph.facebook.com");
    const path = url.pathname.replace("/v99.0/", "");
    calls.push({ path, params: url.searchParams, signal: init?.signal ?? null });
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    if (path === PAGE) return json({ id: PAGE, access_token: "fake-page-token" });
    if (stall) {
      // Never answers; rejects when the request's own deadline aborts it.
      return new Promise<Response>((_resolve, reject) => {
        const keepAlive = setTimeout(() => reject(new Error("the deadline never fired")), 5_000);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(keepAlive);
          reject(init.signal!.reason);
        });
      });
    }
    return json({ data: [message("m2", 1), message("m1", 30)] });
  }) as typeof fetch;

  try {
    const fetched = await defaultThreadRefreshDeps.fetchMessages(PAGE, CONVERSATION, 2_500);
    assert.deepEqual(fetched.map((m) => m.id), ["m2", "m1"]);
    const read = calls.find((call) => call.path === `${CONVERSATION}/messages`)!;
    assert.equal(read.params.get("fields"), THREAD_FIELDS);
    assert.equal(read.params.get("limit"), String(THREAD_REFRESH_LIMIT));
    assert.equal(read.params.get("limit"), "25", "the request itself asks for 25 messages, whatever the constant is changed to");
    assert.equal(read.params.get("access_token"), "fake-page-token");
    assert.ok(read.signal instanceof AbortSignal, "a GET with a deadline");

    stall = true;
    const before = calls.length;
    const started = Date.now();
    const err = await defaultThreadRefreshDeps.fetchMessages(PAGE, CONVERSATION, 30).catch((e: unknown) => e);
    assert.ok(err instanceof GraphNetworkError, "a stalled read is a failed read");
    assert.equal(err.attempts, 1, "maxRetries 0");
    assert.equal(calls.length - before, 1, "one request, no retry");
    assert.ok(Date.now() - started < 2_000, `the 30 ms deadline, not the client's 60 s: ${Date.now() - started} ms`);
  } finally {
    globalThis.fetch = realFetch;
    if (keep.token === undefined) delete process.env.META_SYSTEM_USER_TOKEN;
    else process.env.META_SYSTEM_USER_TOKEN = keep.token;
    if (keep.version === undefined) delete process.env.META_GRAPH_API_VERSION;
    else process.env.META_GRAPH_API_VERSION = keep.version;
  }
});

// --- photos and voice notes in a thread read -----------------------------------------------------------

const VOICE_ATTACHMENT = { id: "1", mime_type: "audio/mpeg", name: "audioclip-1730900000000-250.mp4", file_url: "https://cdn.fbsbx.com/v/voice.mp4?oh=SECRET" };

test("the photos and voice notes of every message read are captured, before any row is written", async () => {
  const voice: ThreadMessage = { ...message("m3", 1, "psid-1", ""), attachments: { data: [VOICE_ATTACHMENT] } };
  // m2 is stored already (the sync saved it with no text): it is the one only a read can find the voice note of.
  const blank: ThreadMessage = { ...message("m2", 20, "psid-1", ""), attachments: { data: [VOICE_ATTACHMENT] } };
  const w = world({ messages: [voice, blank, message("m1", 40)], stored: ["m2"] });
  assert.deepEqual(await refreshThread(CONVERSATION, {}, w.deps), { ok: true, inserted: 2 });
  assert.deepEqual(w.captures, [{ conversationId: CONVERSATION, pageId: PAGE, ids: ["m3", "m2", "m1"] }], "all of them, not only the missing ones");
  assert.deepEqual(w.order, ["capture", "upsert m1", "upsert m3"], "a claim that sees a message must see its media");
});

test("what is stored of a message read with its attachments has none of them: they are signed links", async () => {
  const voice: ThreadMessage = { ...message("m1", 1, "psid-1", ""), sticker: "https://scontent.xx.fbcdn.net/like.png", attachments: { data: [VOICE_ATTACHMENT] } };
  const w = world({ messages: [voice] });
  await refreshThread(CONVERSATION, {}, w.deps);
  assert.equal("attachments" in w.upserts[0].msg, false);
  assert.equal(JSON.stringify(w.upserts[0].msg).includes("SECRET"), false);
  assert.equal((w.upserts[0].msg as ThreadMessage).sticker, "https://scontent.xx.fbcdn.net/like.png", "the sticker marker stays: it is public art, and it says what the message was");
  assert.equal(w.upserts[0].msg.message, "", "the text is whatever Graph said, never blanked by this read");
  assert.ok("attachments" in voice, "the message handed to the capture is untouched");
});

test("a capture that fails costs the read nothing", async () => {
  const w = world({ messages: [message("m2", 1), message("m1", 20)], captureFails: true });
  assert.deepEqual(await refreshThread(CONVERSATION, {}, w.deps), { ok: true, inserted: 2 });
  assert.deepEqual(w.upserts.map((u) => u.id), ["m1", "m2"]);
});

test("a read that finds nothing captures nothing", async () => {
  const w = world({ messages: [] });
  assert.deepEqual(await refreshThread(CONVERSATION, {}, w.deps), { ok: true, inserted: 0 });
  assert.deepEqual(w.captures, []);
});

test("the media fields are requested only with BOT_MEDIA on: today's request otherwise", () => {
  assert.equal(threadFields(), THREAD_FIELDS);
  process.env.BOT_MEDIA = "1";
  assert.equal(threadFields(), THREAD_MEDIA_FIELDS);
  assert.ok(THREAD_MEDIA_FIELDS.startsWith(`${THREAD_FIELDS},`), "the media fields only add to the ones the sync asks for");
  process.env.BOT_MEDIA = "0";
  assert.equal(threadFields(), THREAD_FIELDS);
});

test("the real request asks for the attachments too when BOT_MEDIA is on", async () => {
  const realFetch = globalThis.fetch;
  const keep = { token: process.env.META_SYSTEM_USER_TOKEN, version: process.env.META_GRAPH_API_VERSION };
  process.env.META_SYSTEM_USER_TOKEN = "fake-system-token";
  process.env.META_GRAPH_API_VERSION = "v99.0";
  process.env.BOT_MEDIA = "1";
  const fields: (string | null)[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, "graph.facebook.com");
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    if (url.pathname.endsWith(`/${PAGE}`)) return json({ id: PAGE, access_token: "fake-page-token" });
    fields.push(url.searchParams.get("fields"));
    return json({ data: [{ ...message("m1", 1), attachments: { data: [VOICE_ATTACHMENT] } }] });
  }) as typeof fetch;
  try {
    const fetched = await defaultThreadRefreshDeps.fetchMessages(PAGE, CONVERSATION, 2_500);
    assert.deepEqual(fields, [THREAD_MEDIA_FIELDS]);
    assert.equal(fetched[0]?.attachments?.data?.[0]?.name, "audioclip-1730900000000-250.mp4", "the attachments come through to the capture");
  } finally {
    globalThis.fetch = realFetch;
    if (keep.token === undefined) delete process.env.META_SYSTEM_USER_TOKEN;
    else process.env.META_SYSTEM_USER_TOKEN = keep.token;
    if (keep.version === undefined) delete process.env.META_GRAPH_API_VERSION;
    else process.env.META_GRAPH_API_VERSION = keep.version;
  }
});

// --- the pre-send check: who answered the burst? ----------------------------------------------------

type SlabArgs = { where: { messageId?: { in: string[] }; createdTime?: { gte?: Date } }; take?: number };

/**
 * A thread's rows as the database answers the slab read of findOwnerAnswer: inside `where.createdTime.gte`,
 * newest first (createdTime, then messageId, both descending) and no more than `take`. The stand-ins used to
 * return every row in any case, so nothing here could tell a look-back of 15 minutes from one of a second or a
 * read of 60 rows from a read of 2 (T2-REFRESH-LIMIT).
 */
function slabOf<T extends { messageId: string; createdTime: Date }>(rows: readonly T[], args: SlabArgs): T[] {
  const newestFirst = [...rows].sort((a, b) => b.createdTime.getTime() - a.createdTime.getTime() || (a.messageId < b.messageId ? 1 : -1));
  const gte = args.where.createdTime?.gte;
  const inWindow = gte ? newestFirst.filter((row) => row.createdTime.getTime() >= gte.getTime()) : newestFirst;
  return args.take === undefined ? inWindow : inWindow.slice(0, args.take);
}

test("findOwnerAnswer: a message Claude sent is not an owner answer; a line the owner typed is", async () => {
  type Row = { messageId: string; senderType: string; messageText: string; createdTime: Date };
  const at = (seconds: number) => new Date(Date.UTC(2026, 10, 6, 10, 0, seconds));
  const question: Row = { messageId: "c1", senderType: "customer", messageText: "ბარათი მოყვება?", createdTime: at(0) };
  const broadcast: Row = { messageId: "bc", senderType: "page_human", messageText: "მხოლოდ დღეს 220 ₾", createdTime: at(20) };
  const typed: Row = { messageId: "typed", senderType: "page_human", messageText: "დიახ, ბარათი მოყვება", createdTime: at(40) };
  const world: { rows: Row[]; logged: string[] } = { rows: [], logged: [] };

  // The four reads findOwnerAnswer makes, answered from memory. The audit rows are what write_action_log
  // holds for Claude's send_message: the chat in the payload, the sent message's id in the response.
  const originals: [Record<string, unknown>, Record<string, unknown>][] = [];
  const stub = (delegate: unknown, methods: Record<string, unknown>) => {
    const target = delegate as Record<string, unknown>;
    originals.push([target, Object.fromEntries(Object.keys(methods).map((name) => [name, target[name]]))]);
    Object.assign(target, methods);
  };
  stub(prisma.message, {
    findMany: async (args: SlabArgs) => (args.where.messageId ? world.rows.filter((row) => args.where.messageId!.in.includes(row.messageId)) : slabOf(world.rows, args)),
  });
  stub(prisma.conversation, { findUnique: async () => ({ participantName: "Nino Beridze" }) });
  stub(prisma.botReplyAttempt, { findMany: async () => [] });
  stub(prisma.writeActionLog, {
    findMany: async () => world.logged.map((messageId) => ({ requestedPayload: { tag: "t", conversationId: "t_1", text: "x" }, metaResponse: { messageId } })),
  });
  try {
    world.rows = [question, broadcast];
    world.logged = ["bc"];
    assert.equal(await findOwnerAnswer("t_1", ["c1"]), null, "a broadcast landing after the question answers nothing");

    world.rows = [question, broadcast, typed];
    assert.deepEqual(await findOwnerAnswer("t_1", ["c1"]), { messageId: "typed", text: "დიახ, ბარათი მოყვება", at: typed.createdTime }, "the owner's own line is the answer");

    // The control: with no audit row the same message is an owner line and answers the customer.
    world.rows = [question, broadcast];
    world.logged = [];
    assert.equal((await findOwnerAnswer("t_1", ["c1"]))?.messageId, "bc");

    // A failing audit read is "not a broadcast": today's reading, and no exception.
    stub(prisma.writeActionLog, {
      findMany: async () => {
        throw new Error("connection refused");
      },
    });
    world.logged = ["bc"];
    const realError = console.error;
    console.error = () => undefined;
    try {
      assert.equal((await findOwnerAnswer("t_1", ["c1"]))?.messageId, "bc");
    } finally {
      console.error = realError;
    }
  } finally {
    for (const [target, methods] of originals.reverse()) Object.assign(target, methods);
  }
});

// --- who answered the burst, in every shape the thread can have --------------------------------------

type OwnerRow = { messageId: string; senderType: string; messageText: string; createdTime: Date };
type MediaRowStub = { id: string; messageId: string; position: number; kind: string; senderType: string; status: string; reason: string | null; text: string | null; details: unknown; attempts: number; startedAt: Date | null; createdAt: Date };

/** The reads findOwnerAnswer makes, answered from memory; `restore` puts the real methods back. */
function ownerWorld() {
  const world: { rows: OwnerRow[]; newestFirst: boolean; media: MediaRowStub[]; mediaReads: string[][] } = { rows: [], newestFirst: false, media: [], mediaReads: [] };
  const originals: [Record<string, unknown>, Record<string, unknown>][] = [];
  const stub = (delegate: unknown, methods: Record<string, unknown>) => {
    const target = delegate as Record<string, unknown>;
    originals.push([target, Object.fromEntries(Object.keys(methods).map((name) => [name, target[name]]))]);
    Object.assign(target, methods);
  };
  stub(prisma.message, {
    // The burst's own rows come back in whichever order the database likes: it promises none.
    findMany: async (args: SlabArgs) => {
      if (!args.where.messageId) return slabOf(world.rows, args);
      const rows = world.rows.filter((row) => args.where.messageId!.in.includes(row.messageId));
      return world.newestFirst ? rows.reverse() : rows;
    },
  });
  stub(prisma.conversation, { findUnique: async () => ({ participantName: "Nino Beridze" }) });
  stub(prisma.botReplyAttempt, { findMany: async () => [] });
  stub(prisma.writeActionLog, { findMany: async () => [] });
  stub(prisma.messageMedia, {
    findMany: async (args: { where: { messageId?: { in: string[] } } }) => {
      const ids = args.where.messageId?.in ?? [];
      world.mediaReads.push(ids);
      return world.media.filter((row) => ids.includes(row.messageId));
    },
  });
  return { world, restore: () => { for (const [target, methods] of originals.reverse()) Object.assign(target, methods); } };
}

const at = (seconds: number, ms = 0) => new Date(Date.UTC(2026, 10, 6, 10, 0, seconds, ms));

test("findOwnerAnswer: the owner answers a burst only with a line stamped after its LAST message, whatever order the rows come back in", async () => {
  const c1: OwnerRow = { messageId: "c1", senderType: "customer", messageText: "ბარათი მოყვება?", createdTime: at(0) };
  const c2: OwnerRow = { messageId: "c2", senderType: "customer", messageText: "და მიწოდება რამდენია?", createdTime: at(20, 400) };
  // Typed after c1 and before c2: it answered the first message only, the customer is still owed the second.
  const between: OwnerRow = { messageId: "between", senderType: "page_human", messageText: "დიახ, ბარათი მოყვება", createdTime: at(10) };
  const after: OwnerRow = { messageId: "after", senderType: "page_human", messageText: "მიწოდება უფასოა", createdTime: at(40) };
  // Graph stamps a Page line in whole seconds: typed at 20.700, after c2 (20.400), stored as 20.000. Nobody can tell that
  // from a line typed at 20.100, so a stamp inside the last message's own second does not answer it (ownerAnswersCustomer).
  const sameSecond: OwnerRow = { messageId: "same-second", senderType: "page_human", messageText: "მიწოდება უფასოა", createdTime: at(20) };
  // The next whole second is stamped strictly after the last message: it answers it.
  const nextSecond: OwnerRow = { messageId: "next-second", senderType: "page_human", messageText: "მიწოდება უფასოა", createdTime: at(21) };
  // An echo's millisecond stamp, 0.2 s after c2.
  const echoAfter: OwnerRow = { messageId: "echo-after", senderType: "page_human", messageText: "მიწოდება უფასოა", createdTime: at(20, 600) };
  const beforeBurst: OwnerRow = { messageId: "before-burst", senderType: "page_human", messageText: "გამარჯობა, გისმენთ", createdTime: at(-30) };
  const { world, restore } = ownerWorld();
  try {
    for (const newestFirst of [false, true]) {
      world.newestFirst = newestFirst;
      const order = newestFirst ? " (burst rows returned newest first)" : "";

      world.rows = [c1, between, c2];
      assert.equal(await findOwnerAnswer("t_1", ["c1", "c2"]), null, `the owner answered the first message only; the second is still owed an answer${order}`);

      world.rows = [c1, between, c2, after];
      assert.equal((await findOwnerAnswer("t_1", ["c1", "c2"]))?.messageId, "after", `a line after the last message answers the burst${order}`);

      world.rows = [c1, between, c2, sameSecond];
      assert.equal(await findOwnerAnswer("t_1", ["c1", "c2"]), null, `a whole-second stamp in the last message's own second answers nothing: the bot answers it${order}`);

      world.rows = [c1, between, c2, nextSecond];
      assert.equal((await findOwnerAnswer("t_1", ["c1", "c2"]))?.messageId, "next-second", `the next second is after it${order}`);

      world.rows = [c1, between, c2, echoAfter];
      assert.equal((await findOwnerAnswer("t_1", ["c1", "c2"]))?.messageId, "echo-after", `an echo's millisecond stamp after it${order}`);

      world.rows = [beforeBurst, c1, c2];
      assert.equal(await findOwnerAnswer("t_1", ["c1", "c2"]), null, `a line from before the burst answers nothing in it${order}`);
    }
    // The claim's own reading of the same rows agrees (the three sites share one predicate): see replyQueue.test.ts.
  } finally {
    restore();
  }
});

test("findOwnerAnswer: a burst of mixed stamp precision is answered only if the owner's line is after its latest possible instant (R2-STAMP-1)", async () => {
  // 10:00:30.000 a Graph whole second, stored by a thread read: the message may have come anywhere up to 30.999.
  // 10:00:30.358 a webhook stamp, stored for a message that truly came BEFORE the one above.
  // 10:00:30.514 the owner's echo. It answers the second message and, for all anybody can tell, not the first.
  // The burst's last message was read as the newest RAW stamp (30.358), so the owner "answered the burst", the whole
  // model turn ran and its reply was held back, and the first message was answered by nobody.
  const before: OwnerRow = { messageId: "c_before", senderType: "customer", messageText: "გამარჯობა, კამერა მაინტერესებს", createdTime: at(13) };
  const graph: OwnerRow = { messageId: "c_graph", senderType: "customer", messageText: "და მიწოდება?", createdTime: at(30) };
  const webhook: OwnerRow = { messageId: "c_ms", senderType: "customer", messageText: "გაქვთ?", createdTime: at(30, 358) };
  const owner: OwnerRow = { messageId: "owner", senderType: "page_human", messageText: "კი, გვაქვს", createdTime: at(30, 514) };
  const { world, restore } = ownerWorld();
  try {
    world.rows = [before, graph, webhook, owner];
    for (const newestFirst of [false, true]) {
      world.newestFirst = newestFirst;
      const order = newestFirst ? " (burst rows returned newest first)" : "";
      assert.equal(await findOwnerAnswer("t_1", ["c_graph", "c_ms"]), null, `the whole-second message may be after the owner's line: the bot answers the burst${order}`);
      assert.equal(await findOwnerAnswer("t_1", ["c_graph"]), null, `the whole-second message alone, as before${order}`);
      assert.equal((await findOwnerAnswer("t_1", ["c_ms"]))?.messageId, "owner", `the webhook-stamped message alone is the owner's${order}`);
      assert.equal((await findOwnerAnswer("t_1", ["c_before", "c_ms"]))?.messageId, "owner", `a burst with no whole-second stamp in the owner's second is answered${order}`);
    }
    // The claim reads the same rows the same way (replyQueue.test.ts and the claim test hold the other half).
    world.rows = [before, graph, webhook, { ...owner, createdTime: at(31) }];
    assert.equal((await findOwnerAnswer("t_1", ["c_graph", "c_ms"]))?.messageId, "owner", "a line in a later whole second is after both");
  } finally {
    restore();
  }
});

test("findOwnerAnswer: a line the owner typed beyond the sixtieth newest row is not read, one within it is, however many customer rows sit above it (T2-REFRESH-LIMIT)", async () => {
  // The pre-send check reads the newest 60 rows. With a read of 2 an owner reply with a few newer customer rows above
  // it is not found and the bot answers over the owner; nothing pinned the number.
  const rows: OwnerRow[] = [
    { messageId: "c1", senderType: "customer", messageText: "ბარათი მოყვება?", createdTime: at(0) },
    { messageId: "o1", senderType: "page_human", messageText: "დიახ, მოყვება", createdTime: at(12) },
  ];
  for (let i = 0; i < 12; i += 1) rows.push({ messageId: `f${i}`, senderType: "customer", messageText: `და ${i}`, createdTime: at(14 + i) });
  const { world, restore } = ownerWorld();
  try {
    world.rows = rows;
    assert.equal((await findOwnerAnswer("t_1", ["c1"]))?.messageId, "o1", "12 newer customer rows above the owner's line");

    // 59 rows above it: still the 60th newest. 60 above it: the 61st, out of reach.
    const above = (count: number): OwnerRow[] => [
      { messageId: "c1", senderType: "customer", messageText: "ბარათი მოყვება?", createdTime: at(0) },
      { messageId: "o1", senderType: "page_human", messageText: "დიახ, მოყვება", createdTime: at(12) },
      ...Array.from({ length: count }, (_, i): OwnerRow => ({ messageId: `g${String(i).padStart(3, "0")}`, senderType: "customer", messageText: `და ${i}`, createdTime: at(14, i * 10) })),
    ];
    world.rows = above(59);
    assert.equal((await findOwnerAnswer("t_1", ["c1"]))?.messageId, "o1", "the 60th newest row is read");
    world.rows = above(60);
    assert.equal(await findOwnerAnswer("t_1", ["c1"]), null, "the 61st is not: the read is bounded, and so is its cost");
  } finally {
    restore();
  }
});

test("findOwnerAnswer: how far back the rows are read (T2-REFRESH-LIMIT): a person in the chat a minute earlier counts, an ad chat's slow automatic answer does not", async () => {
  const { world, restore } = ownerWorld();
  try {
    // The owner typed a minute before the burst; his quick reply 3 s after the customer is still his. It reads as one
    // only because that earlier line is in view: a look-back of a second would call it an automatic answer.
    world.rows = [
      { messageId: "o0", senderType: "page_human", messageText: "გამარჯობა, გისმენთ", createdTime: at(-60) },
      { messageId: "c1", senderType: "customer", messageText: "ბარათი მოყვება?", createdTime: at(0) },
      { messageId: "o1", senderType: "page_human", messageText: "დიახ, მოყვება", createdTime: at(3) },
    ];
    assert.equal((await findOwnerAnswer("t_1", ["c1"]))?.messageId, "o1", "a person was plainly in the chat");

    // An ad-opened chat: the notice is 1.5 s before the tap and Meta's answer comes 6.4 s after it, past the 4 s rule.
    // It is Meta's only while the notice is in view; without it the answer reads as the owner and the bot goes silent.
    world.rows = [
      { messageId: "notice", senderType: "page_human", messageText: "Nino Beridze replied to an ad.", createdTime: at(-1, -500) },
      { messageId: "c1", senderType: "customer", messageText: "რა ღირს?", createdTime: at(0) },
      { messageId: "auto", senderType: "page_human", messageText: "ფასი და დეტალები ამ ბმულზე", createdTime: at(6, 400) },
    ];
    assert.equal(await findOwnerAnswer("t_1", ["c1"]), null, "the chat was in its automatic opening");

    // The chat is in its automatic opening for ten minutes after the notice, so the notice must still be in view nine
    // minutes later: the look-back is the classifier's widest (AUTOMATIC_OPENING_MS) and then some, not a few seconds.
    world.rows = [
      { messageId: "notice", senderType: "page_human", messageText: "Nino Beridze replied to an ad.", createdTime: at(-9 * 60) },
      { messageId: "c1", senderType: "customer", messageText: "რა ღირს?", createdTime: at(0) },
      { messageId: "auto", senderType: "page_human", messageText: "ფასი და დეტალები ამ ბმულზე", createdTime: at(6, 400) },
    ];
    assert.equal(await findOwnerAnswer("t_1", ["c1"]), null, "the notice nine minutes before the burst is still read");
  } finally {
    restore();
  }
});

test("findOwnerAnswer: an owner voice note is an answer on positive evidence only, and with BOT_MEDIA off nothing changes", async () => {
  const question: OwnerRow = { messageId: "c1", senderType: "customer", messageText: "რა ღირს?", createdTime: at(0) };
  const voice: OwnerRow = { messageId: "voice", senderType: "page_human", messageText: "", createdTime: at(20) };
  const audio = (over: Partial<MediaRowStub> = {}): MediaRowStub => ({
    id: "mm1", messageId: "voice", position: 0, kind: "audio", senderType: "page_human", status: "pending", reason: null, text: null, details: null,
    attempts: 1, startedAt: at(20), createdAt: at(20), ...over,
  });
  const heard = (over: Partial<MediaRowStub> = {}) => audio({ status: "done", text: "ხვალ მოგიტანთ", details: { speech: "clear", language: "ka", uncertain: [], seconds: 3 }, ...over });
  const names = ["BOT_MEDIA", "BOT_MEDIA_IMAGES", "BOT_MEDIA_VOICE"] as const;
  const keep = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  const { world, restore } = ownerWorld();
  try {
    world.rows = [question, voice];
    for (const name of names) process.env[name] = "1";

    world.media = [audio()];
    assert.equal((await findOwnerAnswer("t_1", ["c1"]))?.messageId, "voice", "being transcribed: somebody answered by voice");
    assert.equal((await findOwnerAnswer("t_1", ["c1"]))?.text, "[voice message]", "the voice note has no typed text: it is quoted as a voice message, never by its machine-heard words");
    world.media = [heard()];
    assert.equal((await findOwnerAnswer("t_1", ["c1"]))?.messageId, "voice", "transcribed");
    assert.deepEqual(world.mediaReads.at(-1), ["voice"], "only the Page rows that could be a voice note are looked up");

    // No evidence: a blank row alone (the bot's own photo is one for an instant), a photo, a failed or silent clip.
    for (const [label, media] of [
      ["no media row", []],
      ["a pending photo", [audio({ kind: "image" })]],
      ["a described photo", [heard({ kind: "image" })]],
      ["a clip with no speech", [heard({ text: "", details: { speech: "none" } })]],
      ["a failed transcription", [audio({ status: "failed", reason: "model_failed" })]],
      ["a voice switched off", [audio({ status: "skipped", reason: "disabled" })]],
      ["a customer's own clip", [audio({ senderType: "customer" })]],
    ] as const) {
      world.media = [...media];
      assert.equal(await findOwnerAnswer("t_1", ["c1"]), null, label);
    }

    // BOT_MEDIA off: nothing is read and the blank row answers nothing, exactly as before.
    world.media = [heard()];
    world.mediaReads = [];
    delete process.env.BOT_MEDIA;
    assert.equal(await findOwnerAnswer("t_1", ["c1"]), null);
    assert.deepEqual(world.mediaReads, [], "no read at all");

    // A typed answer needs no media read.
    process.env.BOT_MEDIA = "1";
    world.rows = [question, { messageId: "typed", senderType: "page_human", messageText: "250 ლარი", createdTime: at(30) }];
    world.mediaReads = [];
    assert.equal((await findOwnerAnswer("t_1", ["c1"]))?.messageId, "typed");
    assert.deepEqual(world.mediaReads, [], "no blank owner row, no read");
  } finally {
    restore();
    for (const name of names) {
      if (keep[name] === undefined) delete process.env[name];
      else process.env[name] = keep[name];
    }
  }
});

test("the thread read follows BOT_OWNER_RULES: with the rules off the world is as it was, with no read before a claim", () => {
  const keep = { refresh: process.env.BOT_THREAD_REFRESH, rules: process.env.BOT_OWNER_RULES };
  try {
    delete process.env.BOT_THREAD_REFRESH;
    delete process.env.BOT_OWNER_RULES;
    assert.equal(threadRefreshEnabled(), true);
    process.env.BOT_OWNER_RULES = "0";
    assert.equal(threadRefreshEnabled(), false, "an ad's automatic answer stored just before the claim would end the burst under the old walk");
    for (const off of ["off", "false", "no", " OFF "]) {
      process.env.BOT_OWNER_RULES = off;
      assert.equal(threadRefreshEnabled(), false, JSON.stringify(off));
    }
    delete process.env.BOT_OWNER_RULES;
    for (const off of ["0", "off", "false", "no", "NO"]) {
      process.env.BOT_THREAD_REFRESH = off;
      assert.equal(threadRefreshEnabled(), false, `BOT_THREAD_REFRESH=${off}`);
    }
    process.env.BOT_THREAD_REFRESH = "1";
    assert.equal(threadRefreshEnabled(), true);
  } finally {
    if (keep.refresh === undefined) delete process.env.BOT_THREAD_REFRESH;
    else process.env.BOT_THREAD_REFRESH = keep.refresh;
    if (keep.rules === undefined) delete process.env.BOT_OWNER_RULES;
    else process.env.BOT_OWNER_RULES = keep.rules;
  }
});

test("the limit of a thread read is not a number a test can change by accident", () => {
  // A read of 1 would see only the newest message and miss the owner's reply whenever a customer message sits on top of it
  // (at release the thread read is the only real-time source of owner replies: echoes are switched on afterwards).
  assert.equal(THREAD_REFRESH_LIMIT, 25);
  assert.ok(THREAD_REFRESH_LIMIT >= 20 + 5, "at least a whole burst (20) and the rows around it");
});
