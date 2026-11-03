import { prisma } from "@/lib/db";
import {
  describeError,
  getPageAccessToken,
  graphErrorKind,
  graphPaginate,
  MetaApiError,
  requireEnv,
  type GraphErrorKind,
} from "@/lib/meta/client";
import { RECENT_WINDOW_MS, scheduleBurstReply } from "@/lib/bot/replyQueue";

type ConversationParticipant = { name?: string; email?: string; id: string };

export type ConversationFields = {
  id: string;
  participants: { data: ConversationParticipant[] };
  updated_time: string;
  snippet?: string;
  unread_count?: number;
};

export type MessageFields = {
  id: string;
  from: { name?: string; id: string };
  message?: string;
  created_time: string;
};

const CONVERSATIONS_PAGE_SIZE = 50;
const MESSAGES_PAGE_SIZE = 50;

/**
 * The incremental walk ends the listing after this many threads in a row that have not changed since
 * their messages were stored (once MIN_LISTED_BEFORE_STOP threads are listed). Graph lists a Page's
 * conversations most recently updated first (it has no parameter to ask for an order, so the walk
 * checks it as it goes and never stops early on a listing that breaks it): everything below such a
 * run is older still.
 */
export const UNCHANGED_STOP_AFTER = 25;

/**
 * The early stop never ends the listing before this many threads (two listing pages). unread_count
 * changes without updated_time when the owner reads a chat in Business Suite. A thread below the stop
 * keeps the count it had when a walk last listed it, and the Home "unread chats" To-do counts those
 * rows (dashboard/attention.ts). Listing the first 100 keeps the recent chats' counts fresh every
 * round. In the 10/31 data that is the last ~2.5 days of chats. Rows further down are refreshed only
 * by a catch-up or the daily full walk.
 */
export const MIN_LISTED_BEFORE_STOP = 2 * CONVERSATIONS_PAGE_SIZE;

/**
 * This many failed threads in a row is not one bad thread — it is the token, the network or Meta. Any
 * thread that did not fail ends the row, including one passed over as unchanged. In a catch-up, the
 * only threads attempted deep in the listing are the ones that never get a watermark because they
 * always fail. Counted across the unchanged threads between them, a few of those failed every
 * catch-up. An outage still stops the walk, at the next listing page at the latest.
 */
export const MAX_FAILED_IN_A_ROW = 10;

/**
 * Lower for failures that are about the connection (or Meta's "temporarily unavailable"): each one has
 * already used up its retries, up to a minute apiece, and an outage would otherwise be paid for again
 * on every one of ~2,500 threads (prod has "fetch failed" runs that dragged on for 2.6 hours).
 */
export const MAX_TRANSIENT_IN_A_ROW = 3;

export const SKIPPED_THREADS_CAP = 50;

/** Before the one retry of a thread Graph says it can't load (#100/33): usually it then loads fine. */
export const NOT_FOUND_RETRY_MS = 2_000;

export type WalkMode = "incremental" | "full";

export type ConversationsSyncOptions = {
  /** "incremental" (default) trusts the watermarks; "full" ignores them and re-reads every message. */
  mode?: WalkMode;
  /** Incremental, but list every thread: the previous walk didn't finish, so changed threads may sit low. */
  catchUp?: boolean;
};

export type SkippedThread = { id: string; kind: GraphErrorKind; code?: number; subcode?: number; error: string };

/** The run's bookkeeping, stored as the SyncRun's rawLog. */
export type ConversationsWalkLog = {
  mode: WalkMode;
  catchUp: boolean;
  /** Threads the listing returned. */
  listed: number;
  /** Threads whose messages were fetched and stored. */
  fetched: number;
  /** Threads passed over: not updated since their messages were last stored. */
  unchanged: number;
  /** Threads that failed and were skipped (all of them; the list below is capped). */
  skipped: number;
  /** Message upserts. */
  messages: number;
  /** The listing was ended by UNCHANGED_STOP_AFTER (never before MIN_LISTED_BEFORE_STOP threads). */
  stoppedEarly: boolean;
  /** Threads whose fetch ended at already-stored messages instead of paging back to the first one. */
  threadsCutShort: number;
  /** Listed threads newer than the one before them: any at all turns the early stop off for the run. */
  listingOutOfOrder: number;
  /** Threads whose messages did not come newest first (they are then always read to the end). */
  threadsOutOfOrder: number;
  skippedThreads: SkippedThread[];
};

/** The database side of the walk — a fake in tests, Prisma in the app. */
export type ConversationStore = {
  /** messagesSyncedAt of each conversation that has a row (null = never fully synced). */
  watermarks(conversationIds: string[]): Promise<Map<string, Date | null>>;
  upsertConversation(pageId: string, conv: ConversationFields): Promise<void>;
  /** Which of these message ids are stored already. */
  storedMessageIds(messageIds: string[]): Promise<Set<string>>;
  upsertMessage(pageId: string, conversationId: string, msg: MessageFields): Promise<void>;
  /** Moves the conversation's watermark up to `updatedTime` — never back. */
  markMessagesSynced(conversationId: string, updatedTime: Date): Promise<void>;
};

export type ConversationsSyncDeps = {
  pageId: string;
  /** The Page's conversations, most recently updated first, one array per Graph page. */
  listConversations: () => AsyncIterable<ConversationFields[]>;
  /** One thread's messages, newest first. */
  listMessages: (conversationId: string) => AsyncIterable<MessageFields[]>;
  store: ConversationStore;
  scheduleReply: (conversationId: string) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
};

export const prismaConversationStore: ConversationStore = {
  async watermarks(conversationIds) {
    const rows = await prisma.conversation.findMany({
      where: { conversationId: { in: conversationIds } },
      select: { conversationId: true, messagesSyncedAt: true },
    });
    return new Map(rows.map((row) => [row.conversationId, row.messagesSyncedAt]));
  },

  async upsertConversation(pageId, conv) {
    const participant = conv.participants.data.find((p) => p.id !== pageId);
    // messagesSyncedAt is deliberately in neither branch: only markMessagesSynced moves it, and only
    // after the thread's messages are stored.
    await prisma.conversation.upsert({
      where: { conversationId: conv.id },
      create: {
        conversationId: conv.id,
        pageId,
        participantName: participant?.name ?? null,
        participantPsid: participant?.id ?? null,
        updatedTime: new Date(conv.updated_time),
        unreadCount: conv.unread_count ?? 0,
        snippet: conv.snippet ?? null,
        botEnabled: true,
        rawJson: conv,
      },
      update: {
        participantName: participant?.name ?? null,
        updatedTime: new Date(conv.updated_time),
        unreadCount: conv.unread_count ?? 0,
        snippet: conv.snippet ?? null,
        rawJson: conv,
      },
    });
  },

  async storedMessageIds(messageIds) {
    const rows = await prisma.message.findMany({
      where: { messageId: { in: messageIds } },
      select: { messageId: true },
    });
    return new Set(rows.map((row) => row.messageId));
  },

  async upsertMessage(pageId, conversationId, msg) {
    // senderType is set only on create — a resync must never downgrade a
    // message we've already tagged 'page_bot' (once the bot exists) back to
    // 'page_human'/'customer' just because it reads the same from.id again.
    //
    // A Messenger DM sent from replyToMessage() is already tagged 'page_bot'
    // by the time this runs (it pre-inserts the Message row before the next
    // sync tick can see it), so the upsert here hits the update branch and
    // never touches senderType. A comment-triggered private-reply DM has no
    // such pre-insert (no Conversation exists yet at send time) — its first
    // sync tick hits the CREATE branch, so without this lookup it would be
    // mistagged 'page_human'. Scoped to page-originated messages only (the
    // minority) to avoid an extra query per customer message.
    let senderType = msg.from.id === pageId ? "page_human" : "customer";
    if (senderType === "page_human") {
      const botAttempt = await prisma.botReplyAttempt.findFirst({
        where: { sentMessageId: msg.id },
        select: { id: true },
      });
      if (botAttempt) senderType = "page_bot";
    }
    await prisma.message.upsert({
      where: { messageId: msg.id },
      create: {
        messageId: msg.id,
        conversationId,
        senderId: msg.from.id,
        senderName: msg.from.name ?? null,
        senderType,
        messageText: msg.message ?? null,
        createdTime: new Date(msg.created_time),
        rawJson: msg,
      },
      // Only `from,message,created_time` are requested, so an attachment-only
      // message (a product photo the bot sent) comes back with an empty
      // `message`; keeping the stored "[photo] …" label in that case is what lets
      // the bot's history and its don't-resend rule see the photo.
      update: {
        ...(msg.message ? { messageText: msg.message } : {}),
        rawJson: msg,
      },
    });
  },

  async markMessagesSynced(conversationId, updatedTime) {
    await prisma.conversation.updateMany({
      where: { conversationId, OR: [{ messagesSyncedAt: null }, { messagesSyncedAt: { lt: updatedTime } }] },
      data: { messagesSyncedAt: updatedTime },
    });
  },
};

/** The walk's bookkeeping rides on the error it stops with, so the failed run's row still says how far it got. */
function withRawLog(err: unknown, log: ConversationsWalkLog): Error {
  const error = err instanceof Error ? err : new Error(String(err));
  return Object.assign(error, { rawLog: log });
}

type WalkContext = { deps: ConversationsSyncDeps; log: ConversationsWalkLog; incremental: boolean };

/**
 * Stores one thread's messages, newest page first. With a watermark (the thread was fully stored
 * before, up to that updated_time) it stops at the first page that holds only stored messages AND
 * reaches back to the watermark: everything older was stored by that earlier pass. Both conditions,
 * not just the first — the webhook stores new messages one by one, so a page of nothing but stored
 * messages can still sit above a gap the webhook missed. Without a watermark — never fully stored,
 * or a full walk — every page is read.
 */
async function storeThreadMessages(conversationId: string, watermark: Date | null, ctx: WalkContext): Promise<number> {
  const { deps, log } = ctx;
  let stored = 0;
  let previousMs = Infinity;
  let newestFirst = true;

  for await (const page of deps.listMessages(conversationId)) {
    if (page.length === 0) break;
    // Read BEFORE this page's upserts, which would otherwise make every id look stored.
    const known = watermark ? await deps.store.storedMessageIds(page.map((msg) => msg.id)) : null;
    let oldestMs = Infinity;
    for (const msg of page) {
      const createdMs = Date.parse(msg.created_time);
      if (createdMs > previousMs) newestFirst = false;
      previousMs = createdMs;
      oldestMs = Math.min(oldestMs, createdMs);
      await deps.store.upsertMessage(deps.pageId, conversationId, msg);
      stored += 1;
    }
    if (
      watermark &&
      known &&
      newestFirst &&
      oldestMs <= watermark.getTime() &&
      page.every((msg) => known.has(msg.id))
    ) {
      log.threadsCutShort += 1;
      break;
    }
  }

  if (!newestFirst) log.threadsOutOfOrder += 1;
  return stored;
}

type ThreadOutcome =
  | { kind: "unchanged" }
  | { kind: "synced"; messages: number }
  | { kind: "skipped"; errorKind: GraphErrorKind; error: unknown };

/**
 * One thread, isolated: a thread Graph won't load is skipped and counted instead of failing the run
 * (it used to end ~one 40-minute walk a day with "Object with ID 't_…' does not exist"). Token and
 * rate-limit errors are rethrown — skipping past those would hide a dead token or hammer a limit.
 */
async function processThread(conv: ConversationFields, watermark: Date | null, ctx: WalkContext): Promise<ThreadOutcome> {
  const { deps } = ctx;
  const updatedMs = Date.parse(conv.updated_time);
  const unchanged = ctx.incremental && watermark !== null && updatedMs <= watermark.getTime();

  for (let attempt = 1; ; attempt += 1) {
    try {
      // The row is refreshed even for an unchanged thread: the listing already paid for it, and
      // unread_count changes without updated_time (the owner reading the thread in Business Suite).
      if (attempt === 1) await deps.store.upsertConversation(deps.pageId, conv);
      if (unchanged) return { kind: "unchanged" };

      const messages = await storeThreadMessages(conv.id, ctx.incremental ? watermark : null, ctx);
      // Only now, after every page needed was stored: a thread that failed part-way keeps its old
      // watermark (or none) and is read again next time.
      await deps.store.markMessagesSynced(conv.id, new Date(updatedMs));
      return { kind: "synced", messages };
    } catch (err) {
      const errorKind = graphErrorKind(err);
      if (errorKind === "auth" || errorKind === "rate_limit") throw err;
      if (errorKind === "not_found" && attempt === 1) {
        await deps.sleep(NOT_FOUND_RETRY_MS);
        continue;
      }
      return { kind: "skipped", errorKind, error: err };
    }
  }
}

function recordSkip(log: ConversationsWalkLog, conv: ConversationFields, outcome: Extract<ThreadOutcome, { kind: "skipped" }>) {
  log.skipped += 1;
  if (log.skippedThreads.length >= SKIPPED_THREADS_CAP) return;
  const meta = outcome.error instanceof MetaApiError ? outcome.error : null;
  log.skippedThreads.push({
    id: conv.id,
    kind: outcome.errorKind,
    ...(meta?.code !== undefined ? { code: meta.code } : {}),
    ...(meta?.subcode !== undefined ? { subcode: meta.subcode } : {}),
    error: describeError(outcome.error).slice(0, 300),
  });
}

/**
 * The walk itself, on injected dependencies (syncConversations wires up Graph and Prisma).
 *
 * Incremental (the default): a thread whose updated_time is not newer than its messagesSyncedAt is
 * passed over without a Graph call. After UNCHANGED_STOP_AFTER of those in a row the listing ends,
 * but never before MIN_LISTED_BEFORE_STOP threads. Before this, every run re-downloaded all ~35,500
 * messages, 25-50 minutes back to back.
 * New threads — including the ones the webhook creates — have no watermark yet and are read whole.
 */
export async function walkConversations(
  options: ConversationsSyncOptions,
  deps: ConversationsSyncDeps,
): Promise<{ recordsSynced: number; rawLog: ConversationsWalkLog }> {
  const mode = options.mode ?? "incremental";
  const ctx: WalkContext = {
    deps,
    incremental: mode === "incremental",
    log: {
      mode,
      catchUp: options.catchUp ?? false,
      listed: 0,
      fetched: 0,
      unchanged: 0,
      skipped: 0,
      messages: 0,
      stoppedEarly: false,
      threadsCutShort: 0,
      listingOutOfOrder: 0,
      threadsOutOfOrder: 0,
      skippedThreads: [],
    },
  };
  const { log } = ctx;
  let recordsSynced = 0;
  let unchangedInARow = 0;
  let failedInARow = 0;
  let transientInARow = 0;
  let previousUpdatedMs = Infinity;

  try {
    listing: for await (const page of deps.listConversations()) {
      const watermarks = ctx.incremental ? await deps.store.watermarks(page.map((conv) => conv.id)) : new Map<string, Date | null>();

      for (const conv of page) {
        log.listed += 1;
        const updatedMs = Date.parse(conv.updated_time);
        if (updatedMs > previousUpdatedMs) log.listingOutOfOrder += 1;
        previousUpdatedMs = updatedMs;

        let outcome: ThreadOutcome;
        try {
          outcome = await processThread(conv, watermarks.get(conv.id) ?? null, ctx);
        } catch (err) {
          throw new Error(`conversations walk stopped at ${conv.id}: ${describeError(err)}`, { cause: err });
        }

        if (outcome.kind === "unchanged") {
          recordsSynced += 1;
          log.unchanged += 1;
          unchangedInARow += 1;
          // Not a failure, so it ends a run of them (see MAX_FAILED_IN_A_ROW).
          failedInARow = 0;
          transientInARow = 0;
          if (
            !log.catchUp &&
            log.listingOutOfOrder === 0 &&
            log.listed >= MIN_LISTED_BEFORE_STOP &&
            unchangedInARow >= UNCHANGED_STOP_AFTER
          ) {
            log.stoppedEarly = true;
            break listing;
          }
          continue;
        }
        unchangedInARow = 0;

        if (outcome.kind === "skipped") {
          recordSkip(log, conv, outcome);
          failedInARow += 1;
          transientInARow = outcome.errorKind === "transient" ? transientInARow + 1 : 0;
          if (failedInARow >= MAX_FAILED_IN_A_ROW || transientInARow >= MAX_TRANSIENT_IN_A_ROW) {
            throw new Error(
              `conversations walk stopped: ${failedInARow} threads in a row failed, the last (${conv.id}) with ${describeError(outcome.error)}`,
              { cause: outcome.error },
            );
          }
          continue;
        }

        failedInARow = 0;
        transientInARow = 0;
        log.fetched += 1;
        log.messages += outcome.messages;
        recordsSynced += 1 + outcome.messages;

        // A reply check right where the thread's new messages land — only for recent threads, which
        // keeps it cheap. The scheduler's per-tick sweep covers everything else.
        if (deps.now().getTime() - updatedMs < RECENT_WINDOW_MS) {
          await deps.scheduleReply(conv.id).catch((err) => console.error("[bot] inline reply check failed:", err));
        }
      }
    }
  } catch (err) {
    throw withRawLog(err, log);
  }

  if (log.listingOutOfOrder > 0) {
    console.warn(`[conversationsSync] the conversations listing came back out of updated_time order ${log.listingOutOfOrder} time(s); listed every thread`);
  }
  return { recordsSynced, rawLog: log };
}

export async function syncConversations(
  options: ConversationsSyncOptions = {},
): Promise<{ recordsSynced: number; rawLog: ConversationsWalkLog }> {
  const pageId = requireEnv("META_PAGE_ID");
  const pageToken = await getPageAccessToken(pageId);

  return walkConversations(options, {
    pageId,
    listConversations: () =>
      graphPaginate<ConversationFields>(`${pageId}/conversations`, {
        accessToken: pageToken,
        params: { fields: "participants,updated_time,snippet,unread_count", limit: CONVERSATIONS_PAGE_SIZE },
      }),
    listMessages: (conversationId) =>
      graphPaginate<MessageFields>(`${conversationId}/messages`, {
        accessToken: pageToken,
        params: { fields: "from,message,created_time", limit: MESSAGES_PAGE_SIZE },
      }),
    store: prismaConversationStore,
    scheduleReply: scheduleBurstReply,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => new Date(),
  });
}
