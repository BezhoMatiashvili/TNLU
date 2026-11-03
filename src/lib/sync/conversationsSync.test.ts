import { test } from "node:test";
import assert from "node:assert/strict";
import { GraphNetworkError, MetaApiError } from "@/lib/meta/client";
import {
  MAX_FAILED_IN_A_ROW,
  MAX_TRANSIENT_IN_A_ROW,
  MIN_LISTED_BEFORE_STOP,
  NOT_FOUND_RETRY_MS,
  UNCHANGED_STOP_AFTER,
  walkConversations,
  type ConversationFields,
  type ConversationsSyncDeps,
  type ConversationsSyncOptions,
  type ConversationsWalkLog,
  type MessageFields,
} from "./conversationsSync";

// The conversations walk against a fake Graph (scripted listing and threads) and an in-memory
// store. Nothing here touches Meta or a database.

const PAGE_ID = "104913285172189";
const NOW = new Date("2026-11-03T12:00:00.000Z");
const HOUR = 3_600_000;

type FakeThread = {
  id: string;
  updatedAt: Date;
  /** Newest first, as Graph serves them. */
  messages: MessageFields[];
  /** Thrown when page `pageIndex` (0-based) of attempt `attempt` (1-based) is requested. */
  failWith?: (attempt: number, pageIndex: number) => unknown;
  /** Graph's unread_count for the thread (0 if unset). */
  unreadCount?: number;
};

function msg(id: string, at: Date, from = "psid-1"): MessageFields {
  return { id, from: { id: from }, message: `text ${id}`, created_time: at.toISOString() };
}

/** n messages one minute apart, newest first, the newest at `newest`. */
function messagesUpTo(prefix: string, newest: Date, n: number): MessageFields[] {
  return Array.from({ length: n }, (_, i) => msg(`${prefix}-m${n - i}`, new Date(newest.getTime() - i * 60_000)));
}

function thread(id: string, updatedAt: Date, messages?: MessageFields[], failWith?: FakeThread["failWith"]): FakeThread {
  return { id, updatedAt, messages: messages ?? messagesUpTo(id, updatedAt, 3), failWith };
}

const notFound = () =>
  new MetaApiError("Unsupported get request. Object with ID 't_x' does not exist, cannot be loaded due to missing permissions", 100, 33, "GraphMethodException");

function world(threads: FakeThread[], opts: { listingPageSize?: number; messagesPageSize?: number } = {}) {
  const listingPageSize = opts.listingPageSize ?? 50;
  const messagesPageSize = opts.messagesPageSize ?? 50;
  const watermarks = new Map<string, Date | null>();
  const storedMessages = new Set<string>();
  const upsertedConversations: string[] = [];
  /** The unread_count each conversation row was last upserted with. */
  const unreadStored = new Map<string, number>();
  const marked: { id: string; at: Date }[] = [];
  const scheduled: string[] = [];
  const sleeps: number[] = [];
  let listingPagesServed = 0;
  const messagePagesServed = new Map<string, number>();
  const attempts = new Map<string, number>();

  const conv = (t: FakeThread): ConversationFields => ({
    id: t.id,
    participants: { data: [{ id: PAGE_ID, name: "TNLU" }, { id: `psid-${t.id}`, name: `Customer ${t.id}` }] },
    updated_time: t.updatedAt.toISOString(),
    snippet: "hi",
    unread_count: t.unreadCount ?? 0,
  });

  const deps: ConversationsSyncDeps = {
    pageId: PAGE_ID,
    async *listConversations() {
      for (let i = 0; i < threads.length; i += listingPageSize) {
        listingPagesServed += 1;
        yield threads.slice(i, i + listingPageSize).map(conv);
      }
    },
    listMessages(conversationId) {
      const t = threads.find((x) => x.id === conversationId)!;
      const attempt = (attempts.get(conversationId) ?? 0) + 1;
      attempts.set(conversationId, attempt);
      return (async function* () {
        for (let i = 0, pageIndex = 0; i < t.messages.length; i += messagesPageSize, pageIndex += 1) {
          const failure = t.failWith?.(attempt, pageIndex);
          if (failure) throw failure;
          messagePagesServed.set(conversationId, (messagePagesServed.get(conversationId) ?? 0) + 1);
          yield t.messages.slice(i, i + messagesPageSize);
        }
      })();
    },
    store: {
      async watermarks(ids) {
        return new Map(ids.filter((id) => watermarks.has(id)).map((id) => [id, watermarks.get(id) ?? null]));
      },
      async upsertConversation(_pageId, c) {
        upsertedConversations.push(c.id);
        unreadStored.set(c.id, c.unread_count ?? 0);
        if (!watermarks.has(c.id)) watermarks.set(c.id, null);
      },
      async storedMessageIds(ids) {
        return new Set(ids.filter((id) => storedMessages.has(id)));
      },
      async upsertMessage(_pageId, _conversationId, m) {
        storedMessages.add(m.id);
      },
      async markMessagesSynced(id, at) {
        marked.push({ id, at });
        const current = watermarks.get(id) ?? null;
        if (!current || current < at) watermarks.set(id, at);
      },
    },
    async scheduleReply(id) {
      scheduled.push(id);
    },
    async sleep(ms) {
      sleeps.push(ms);
    },
    now: () => NOW,
  };

  /** As if a previous pass stored the whole thread at its current updated_time. */
  function alreadySynced(t: FakeThread, at: Date = t.updatedAt) {
    watermarks.set(t.id, at);
    for (const m of t.messages) storedMessages.add(m.id);
  }

  return {
    deps,
    watermarks,
    storedMessages,
    upsertedConversations,
    unreadStored,
    marked,
    scheduled,
    sleeps,
    alreadySynced,
    attemptsOf: (id: string) => attempts.get(id) ?? 0,
    pagesOf: (id: string) => messagePagesServed.get(id) ?? 0,
    listingPagesServed: () => listingPagesServed,
  };
}

async function walk(w: ReturnType<typeof world>, options: ConversationsSyncOptions = {}) {
  return walkConversations(options, w.deps);
}

async function walkError(w: ReturnType<typeof world>, options: ConversationsSyncOptions = {}) {
  const err = await walk(w, options).then(
    () => assert.fail("the walk should have stopped"),
    (e: unknown) => e,
  );
  assert.ok(err instanceof Error);
  return err as Error & { rawLog?: ConversationsWalkLog };
}

/** Threads updated one minute apart, newest first. */
function threadsNewestFirst(count: number, newest = new Date(NOW.getTime() - HOUR), prefix = "t_") {
  return Array.from({ length: count }, (_, i) => thread(`${prefix}${i + 1}`, new Date(newest.getTime() - i * 60_000)));
}

test("a thread Graph can't load (#100/33) is retried once, then skipped and logged — the run goes on", async () => {
  const [a, b, c] = threadsNewestFirst(3);
  b.failWith = () => notFound();
  const w = world([a, b, c]);

  const { rawLog } = await walk(w);

  assert.equal(w.attemptsOf(b.id), 2, "one retry");
  assert.deepEqual(w.sleeps, [NOT_FOUND_RETRY_MS]);
  assert.equal(rawLog.skipped, 1);
  assert.equal(rawLog.fetched, 2);
  assert.deepEqual(
    rawLog.skippedThreads.map(({ id, kind, code, subcode }) => ({ id, kind, code, subcode })),
    [{ id: b.id, kind: "not_found", code: 100, subcode: 33 }],
  );
  assert.match(rawLog.skippedThreads[0].error, /does not exist/);
  assert.equal(w.watermarks.get(b.id), null, "no watermark for the skipped thread");
  assert.deepEqual(w.watermarks.get(c.id), c.updatedAt);
});

test("a #100/33 that loads on the retry is synced normally", async () => {
  const [a] = threadsNewestFirst(1);
  a.failWith = (attempt) => (attempt === 1 ? notFound() : null);
  const w = world([a]);
  const { rawLog } = await walk(w);
  assert.equal(rawLog.skipped, 0);
  assert.equal(rawLog.fetched, 1);
  assert.deepEqual(w.watermarks.get(a.id), a.updatedAt);
});

test("a token error stops the run, naming the thread, with what got done so far on the error", async () => {
  const [a, b, c] = threadsNewestFirst(3);
  b.failWith = () => new MetaApiError("Error validating access token: Session has expired", 190, 463, "OAuthException");
  const w = world([a, b, c]);

  const err = await walkError(w);

  assert.match(err.message, new RegExp(`stopped at ${b.id}: Error validating access token`));
  assert.ok(err.cause instanceof MetaApiError);
  assert.equal(err.rawLog?.fetched, 1);
  assert.equal(w.attemptsOf(b.id), 1, "never retried");
  assert.equal(w.attemptsOf(c.id), 0, "nothing after it is attempted");
});

test("permission and rate-limit errors stop the run too", async () => {
  for (const code of [10, 200, 4, 17, 32, 613, 80004]) {
    const [a, b] = threadsNewestFirst(2);
    a.failWith = () => new MetaApiError(`(#${code}) nope`, code);
    const w = world([a, b]);
    const err = await walkError(w);
    assert.match(err.message, /stopped at t_1/, `code ${code}`);
    assert.equal(w.attemptsOf(b.id), 0, `code ${code}`);
  }
});

test("any other Graph error skips the thread without a retry", async () => {
  const [a, b] = threadsNewestFirst(2);
  a.failWith = () => new MetaApiError("(#803) Some of the aliases you requested do not exist", 803);
  const w = world([a, b]);
  const { rawLog } = await walk(w);
  assert.equal(w.attemptsOf(a.id), 1);
  assert.deepEqual(w.sleeps, []);
  assert.equal(rawLog.skipped, 1);
  assert.equal(rawLog.skippedThreads[0].kind, "graph");
  assert.equal(rawLog.fetched, 1);
});

test("a dropped connection that survived its retries skips that one thread", async () => {
  const [a, b, c] = threadsNewestFirst(3);
  b.failWith = () => new GraphNetworkError("Graph GET t_2/messages failed after 4 attempts: fetch failed ← read ECONNRESET [ECONNRESET]", 4);
  const w = world([a, b, c]);
  const { rawLog } = await walk(w);
  assert.equal(rawLog.skipped, 1);
  assert.equal(rawLog.skippedThreads[0].kind, "transient");
  assert.equal(rawLog.fetched, 2);
});

test("three connection failures in a row stop the run: an outage is not paid for on every thread", async () => {
  const threads = threadsNewestFirst(5);
  for (const t of threads) t.failWith = () => new GraphNetworkError("fetch failed", 4);
  const w = world(threads);
  const err = await walkError(w);
  assert.match(err.message, /3 threads in a row failed/);
  assert.equal(err.rawLog?.skipped, 3);
  assert.equal(w.attemptsOf("t_4"), 0);
});

test(`${MAX_FAILED_IN_A_ROW} failed threads in a row stop the run, whatever the error`, async () => {
  const threads = threadsNewestFirst(MAX_FAILED_IN_A_ROW + 2);
  for (const t of threads) t.failWith = () => new MetaApiError("(#803) gone", 803);
  const w = world(threads);
  const err = await walkError(w);
  assert.match(err.message, new RegExp(`${MAX_FAILED_IN_A_ROW} threads in a row failed`));
  assert.equal(w.attemptsOf(`t_${MAX_FAILED_IN_A_ROW + 1}`), 0);
});

test("one failure between successes never adds up to a stop", async () => {
  const threads = threadsNewestFirst(30);
  threads.forEach((t, i) => {
    if (i % 2 === 0) t.failWith = () => new GraphNetworkError("fetch failed", 4);
  });
  const w = world(threads);
  const { rawLog } = await walk(w);
  assert.equal(rawLog.skipped, 15);
  assert.equal(rawLog.fetched, 15);
});

/**
 * A catch-up over `count` threads that are all stored and unchanged, except the ones at `failingAt`:
 * those never got a watermark and fail every time, so they are the only threads the walk tries.
 */
function catchUpWithFailingThreads(count: number, failingAt: number[], failure: () => unknown) {
  const threads = threadsNewestFirst(count);
  const w = world(threads);
  threads.forEach((t, i) => {
    if (failingAt.includes(i)) t.failWith = failure;
    else w.alreadySynced(t);
  });
  return w;
}

test("catch-up: threads that always fail, with unchanged threads between them, never add up to a stop", async () => {
  // 12 such threads, 20 apart: counted across the unchanged threads between them, the 10th used to
  // end every catch-up with "10 threads in a row failed".
  const failingAt = Array.from({ length: MAX_FAILED_IN_A_ROW + 2 }, (_, i) => 20 * (i + 1));
  const w = catchUpWithFailingThreads(300, failingAt, () => new MetaApiError("(#803) Some of the aliases you requested do not exist", 803));

  const { rawLog } = await walk(w, { catchUp: true });

  assert.equal(rawLog.skipped, MAX_FAILED_IN_A_ROW + 2);
  assert.equal(rawLog.listed, 300);
  assert.equal(rawLog.unchanged, 300 - failingAt.length);
});

test("catch-up: connection failures with unchanged threads between them don't add up to an outage", async () => {
  const failingAt = Array.from({ length: MAX_TRANSIENT_IN_A_ROW + 1 }, (_, i) => 30 * (i + 1));
  const w = catchUpWithFailingThreads(200, failingAt, () => new GraphNetworkError("Graph GET t_x/messages failed after 4 attempts: fetch failed", 4));

  const { rawLog } = await walk(w, { catchUp: true });

  assert.equal(rawLog.skipped, MAX_TRANSIENT_IN_A_ROW + 1);
  assert.ok(rawLog.skippedThreads.every((s) => s.kind === "transient"));
  assert.equal(rawLog.listed, 200);
});

test(`incremental: unchanged threads are not fetched, and ${UNCHANGED_STOP_AFTER} in a row end the listing once ${MIN_LISTED_BEFORE_STOP} are listed`, async () => {
  const threads = threadsNewestFirst(150);
  const w = world(threads, { listingPageSize: 10 });
  // The newest three changed since their last sync (or are new); the other 147 did not.
  for (const t of threads.slice(3)) w.alreadySynced(t);
  w.alreadySynced(threads[1], new Date(threads[1].updatedAt.getTime() - HOUR)); // older watermark: changed

  const { rawLog } = await walk(w);

  assert.equal(rawLog.fetched, 3);
  assert.equal(rawLog.unchanged, MIN_LISTED_BEFORE_STOP - 3);
  assert.equal(rawLog.stoppedEarly, true);
  assert.equal(rawLog.listed, MIN_LISTED_BEFORE_STOP);
  assert.equal(w.listingPagesServed(), MIN_LISTED_BEFORE_STOP / 10, "the listing was not paged past the stop");
  for (const t of threads.slice(3)) assert.equal(w.attemptsOf(t.id), 0, `${t.id} fetched`);
  // The rows of the unchanged threads it passed over are still refreshed, down to the 100th.
  assert.ok(w.upsertedConversations.includes(threads[3].id));
  assert.ok(w.upsertedConversations.includes(threads[MIN_LISTED_BEFORE_STOP - 1].id));
  assert.ok(!w.upsertedConversations.includes(threads[MIN_LISTED_BEFORE_STOP].id));
});

test(`incremental: the first ${MIN_LISTED_BEFORE_STOP} threads are always listed, so a chat read in Business Suite gets its unread count back to 0`, async () => {
  const threads = threadsNewestFirst(150);
  const w = world(threads);
  for (const t of threads) w.alreadySynced(t);
  // The 80th chat had unread messages; the owner read it in Business Suite. Graph's unread_count is
  // 0 now, its updated_time did not move, and nothing above it changed.
  const readInBusinessSuite = threads[79];
  w.unreadStored.set(readInBusinessSuite.id, 2);
  readInBusinessSuite.unreadCount = 0;
  const stillUnread = threads[90];
  stillUnread.unreadCount = 1;

  const { rawLog } = await walk(w);

  assert.equal(rawLog.listed, MIN_LISTED_BEFORE_STOP);
  assert.equal(rawLog.fetched, 0);
  assert.equal(w.unreadStored.get(readInBusinessSuite.id), 0);
  assert.equal(w.unreadStored.get(stillUnread.id), 1);
  assert.equal(w.attemptsOf(readInBusinessSuite.id), 0, "no messages fetched for it");
});

test(`incremental: past the first ${MIN_LISTED_BEFORE_STOP}, the stop still waits for ${UNCHANGED_STOP_AFTER} unchanged threads in a row`, async () => {
  const threads = threadsNewestFirst(200);
  const w = world(threads);
  // The newest 110 are new (no watermark yet); everything below is stored and unchanged.
  for (const t of threads.slice(110)) w.alreadySynced(t);

  const { rawLog } = await walk(w);

  assert.equal(rawLog.fetched, 110);
  assert.equal(rawLog.stoppedEarly, true);
  assert.equal(rawLog.listed, 110 + UNCHANGED_STOP_AFTER);
});

test("catch-up lists every thread but still fetches only the changed ones", async () => {
  const threads = threadsNewestFirst(150);
  const w = world(threads, { listingPageSize: 10 });
  for (const t of threads.slice(3)) w.alreadySynced(t);

  const { rawLog } = await walk(w, { catchUp: true });

  assert.equal(rawLog.stoppedEarly, false);
  assert.equal(rawLog.listed, 150);
  assert.equal(rawLog.fetched, 3);
  assert.equal(rawLog.unchanged, 147);
});

test("a listing out of updated_time order turns the early stop off for the run", async () => {
  const threads = threadsNewestFirst(150);
  const w = world(threads);
  for (const t of threads) w.alreadySynced(t);
  // Thread 2 is newer than thread 1 — the listing is not what the stop assumes.
  threads[1].updatedAt = new Date(threads[0].updatedAt.getTime() + 60_000);
  w.alreadySynced(threads[1]);

  const { rawLog } = await walk(w);

  assert.equal(rawLog.listingOutOfOrder, 1);
  assert.equal(rawLog.stoppedEarly, false);
  assert.equal(rawLog.listed, 150);
});

test("full walk: watermarks ignored, every thread and every page read, watermarks still advanced", async () => {
  const threads = threadsNewestFirst(30).map((t) => ({ ...t, messages: messagesUpTo(t.id, t.updatedAt, 7) }));
  const w = world(threads, { messagesPageSize: 3 });
  for (const t of threads) w.alreadySynced(t);

  const { rawLog } = await walk(w, { mode: "full" });

  assert.equal(rawLog.mode, "full");
  assert.equal(rawLog.fetched, 30);
  assert.equal(rawLog.unchanged, 0);
  assert.equal(rawLog.threadsCutShort, 0);
  for (const t of threads) assert.equal(w.pagesOf(t.id), 3, `${t.id} pages`);
  assert.equal(w.marked.length, 30);
});

test("messagesSyncedAt is set to the thread's updated_time only once all its messages are stored", async () => {
  const [a, b] = threadsNewestFirst(2).map((t) => ({ ...t, messages: messagesUpTo(t.id, t.updatedAt, 6) }));
  // b fails on its second page: its first page is stored, but it must not get a watermark.
  b.failWith = (_attempt, pageIndex) => (pageIndex === 1 ? new MetaApiError("(#803) gone", 803) : null);
  const w = world([a, b], { messagesPageSize: 3 });

  await walk(w);

  assert.deepEqual(w.marked.map((m) => m.id), [a.id]);
  assert.deepEqual(w.watermarks.get(a.id), a.updatedAt);
  assert.equal(w.watermarks.get(b.id), null);
  assert.ok(w.storedMessages.has(b.messages[0].id), "what was read is still kept");
});

test("with a watermark, a thread stops at the first page that is all stored and reaches back to it", async () => {
  const updatedAt = new Date(NOW.getTime() - HOUR);
  const messages = messagesUpTo("t_1", updatedAt, 9); // m9 newest … m1, one minute apart
  const t = thread("t_1", updatedAt, messages);
  const w = world([t], { messagesPageSize: 3 });
  // The earlier pass stored everything up to m7; m9 and m8 arrived since and are not stored.
  w.watermarks.set(t.id, new Date(Date.parse(messages[2].created_time)));
  for (const m of messages.slice(2)) w.storedMessages.add(m.id);

  const { rawLog } = await walk(w);

  assert.equal(w.pagesOf(t.id), 2, "page 1 has new messages, page 2 is all stored and older than the watermark");
  assert.equal(rawLog.threadsCutShort, 1);
  assert.ok(w.storedMessages.has(messages[0].id));
  assert.deepEqual(w.watermarks.get(t.id), updatedAt);
});

test("a page of stored messages newer than the watermark doesn't stop the walk: a gap may sit below it", async () => {
  const updatedAt = new Date(NOW.getTime() - HOUR);
  const messages = messagesUpTo("t_1", updatedAt, 9);
  const t = thread("t_1", updatedAt, messages);
  const w = world([t], { messagesPageSize: 3 });
  // Watermark at m1's time: m2…m9 are all newer. The webhook stored the newest page (m9-m7)
  // but missed m6-m4; m3-m1 were stored by the earlier pass.
  w.watermarks.set(t.id, new Date(Date.parse(messages[8].created_time)));
  for (const m of [...messages.slice(0, 3), ...messages.slice(6)]) w.storedMessages.add(m.id);

  await walk(w);

  assert.equal(w.pagesOf(t.id), 3);
  for (const m of messages) assert.ok(w.storedMessages.has(m.id), `${m.id} stored`);
});

test("without a watermark a thread is read to the end, even if every page is already stored", async () => {
  const t = thread("t_1", new Date(NOW.getTime() - HOUR), messagesUpTo("t_1", new Date(NOW.getTime() - HOUR), 9));
  const w = world([t], { messagesPageSize: 3 });
  for (const m of t.messages) w.storedMessages.add(m.id);
  await walk(w);
  assert.equal(w.pagesOf(t.id), 3);
});

test("messages that don't come newest first are always read to the end", async () => {
  const updatedAt = new Date(NOW.getTime() - HOUR);
  const messages = messagesUpTo("t_1", updatedAt, 9).reverse(); // oldest first
  const t = thread("t_1", updatedAt, messages);
  const w = world([t], { messagesPageSize: 3 });
  w.watermarks.set(t.id, new Date(updatedAt.getTime() - 5 * 60_000));
  for (const m of messages) w.storedMessages.add(m.id);

  const { rawLog } = await walk(w);

  assert.equal(w.pagesOf(t.id), 3);
  assert.equal(rawLog.threadsOutOfOrder, 1);
  assert.equal(rawLog.threadsCutShort, 0);
});

test("replies are checked inline only for recent threads whose messages were just fetched", async () => {
  const recent = thread("t_recent", new Date(NOW.getTime() - HOUR));
  const recentUnchanged = thread("t_recent_unchanged", new Date(NOW.getTime() - 2 * HOUR));
  const old = thread("t_old", new Date(NOW.getTime() - 48 * HOUR));
  const w = world([recent, recentUnchanged, old]);
  w.alreadySynced(recentUnchanged);

  await walk(w);

  assert.deepEqual(w.scheduled, [recent.id]);
});

test("a webhook-created thread (row present, no watermark yet) is read whole", async () => {
  const t = thread("t_new", new Date(NOW.getTime() - 60_000), messagesUpTo("t_new", new Date(NOW.getTime() - 60_000), 7));
  const w = world([t], { messagesPageSize: 3 });
  w.watermarks.set(t.id, null);
  w.storedMessages.add(t.messages[0].id); // the webhook stored the newest message

  const { rawLog } = await walk(w);

  assert.equal(w.pagesOf(t.id), 3);
  assert.equal(rawLog.fetched, 1);
  assert.deepEqual(w.watermarks.get(t.id), t.updatedAt);
});

test("a failing listing page stops the run, with the bookkeeping on the error", async () => {
  const w = world(threadsNewestFirst(3));
  const inner = w.deps.listConversations;
  w.deps.listConversations = async function* () {
    for await (const page of inner()) {
      yield page;
      throw new GraphNetworkError("Graph GET 1/conversations (page 2) failed after 4 attempts: fetch failed", 4);
    }
  };
  const err = await walkError(w);
  assert.equal(err.rawLog?.fetched, 3);
  assert.ok(err instanceof GraphNetworkError);
});
