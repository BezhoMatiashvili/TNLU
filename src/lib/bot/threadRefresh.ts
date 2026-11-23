import { prisma } from "@/lib/db";
import { describeError, getPageAccessToken, graphErrorKind, graphRequest } from "@/lib/meta/client";
import {
  classifyPageRows,
  customerLatestMs,
  latestOwnerAnswer,
  ownerAnswersCustomer,
  ownerReplyText,
  ownerRulesEnabled,
  type ThreadRow,
  type ThreadRowWithMedia,
} from "@/lib/bot/pageRows";
import { loadBroadcastMessageIds } from "@/lib/bot/broadcasts";
import { captureFromGraph, loadMediaByMessage, mediaEnabled } from "@/lib/bot/media";
import { readNumber, readSwitch } from "@/lib/bot/switches";
import { THREAD_MEDIA_FIELDS, type GraphThreadMessage } from "@/lib/bot/mediaCore";
import type { ConversationStore, MessageFields } from "@/lib/sync/conversationsSync";

/**
 * The thread as Meta has it, read right before the bot acts.
 *
 * The webhook is how a Page message usually arrives, and it cannot be the only way: an echo can
 * be late, the app may not be subscribed to echoes at all, and a deploy drops whatever was in
 * flight. Until this existed the owner's reply reached the database through the polling sync, one
 * to three minutes after it was typed (25-50 minutes during the nightly full walk), and 14 of the
 * 19 bot answers that contradicted the owner between 24 Oct and 4 Nov came 0-4 minutes after the
 * owner had written. So the newest messages are read from Graph before a burst is claimed and again
 * before its reply is sent.
 *
 * It is an optional step in front of every reply, and it behaves like one: a hard time limit, no
 * retries, one read at a time per conversation, and it never throws — whatever goes wrong, the
 * caller carries on with the rows it has, which is exactly what it did before.
 */

/** The message fields requested when photos and voice notes are not being understood: exactly what the sync asks for. */
export const THREAD_FIELDS = "from,message,created_time";

/**
 * What to request. With BOT_MEDIA on, the attachments and the sticker field as well (one request per
 * thread, not two): the photos and voice notes in the newest 25 messages are how a message the
 * webhook missed, or the sync stored with no text, gets its media found. With it off the request is
 * today's, so nothing about what is stored changes either.
 */
export function threadFields(): string {
  return mediaEnabled() ? THREAD_MEDIA_FIELDS : THREAD_FIELDS;
}

/** Newest messages read. A burst is at most 20, and a read of 25 measured 0.5-0.9 s. */
export const THREAD_REFRESH_LIMIT = 25;

/**
 * How long the read may take, token included. Two of them sit inside one reply turn (before the
 * claim and before the send), under a 120 s lease the model's deadline is already cut to fit.
 */
export const THREAD_REFRESH_TIMEOUT_MS = readNumber("BOT_THREAD_REFRESH_TIMEOUT_MS", 2_500, { moreThan: 0, integer: true });

/**
 * After Meta says "rate limited" or "this token may not", no read for this long. Pressing on
 * digs a rate limit deeper — and the same limit stops the conversations sync, which the bot would
 * then be starving of its own data — and a dead token fails identically on every call.
 */
export const REFRESH_BREAKER_MS = 10 * 60_000;

/**
 * BOT_THREAD_REFRESH=0 (or off, false, no) turns the reads off with no deploy; replies then run on the
 * rows already stored. BOT_OWNER_RULES=0 turns them off too: that switch means "the world as it was
 * before the owner's messages were read", and in that world Page rows reach the database minutes late.
 * A read that stored Meta's automatic answer or a notice just before the claim would end the burst under
 * the old walk, and the customer would never be answered (pageRows.ts ownerRulesEnabled).
 */
export function threadRefreshEnabled(): boolean {
  return readSwitch("BOT_THREAD_REFRESH", true) && ownerRulesEnabled();
}

export type RefreshResult = {
  /** The thread was read and every missing message stored. False for any reason the read did not happen. */
  ok: boolean;
  /** Messages that were not in the database before this read. */
  inserted: number;
};

/** A message as a thread read with THREAD_MEDIA_FIELDS returns it: the sync's fields, plus what it carried. */
export type ThreadMessage = MessageFields & Pick<GraphThreadMessage, "sticker" | "attachments">;

export type ThreadRefreshDeps = {
  /** The conversation's Page, or null when it has none to read (unknown, or a website chat). */
  pageIdOf(conversationId: string): Promise<string | null>;
  /** The thread's newest messages, newest first. One attempt; must give up by `timeoutMs`. */
  fetchMessages(pageId: string, conversationId: string, timeoutMs: number): Promise<ThreadMessage[]>;
  store(): Promise<Pick<ConversationStore, "storedMessageIds" | "upsertMessage">>;
  /**
   * Records the photos and voice notes of the messages just read and starts understanding them
   * (lib/bot/media.ts). Optional; it never throws, and a failure here costs the read nothing.
   */
  captureMedia?(conversationId: string, pageId: string, messages: GraphThreadMessage[]): Promise<unknown>;
  now(): number;
};

export const defaultThreadRefreshDeps: ThreadRefreshDeps = {
  async pageIdOf(conversationId) {
    const conversation = await prisma.conversation.findUnique({
      where: { conversationId },
      select: { pageId: true, platform: true },
    });
    return conversation && conversation.platform !== "website" ? conversation.pageId : null;
  },
  async fetchMessages(pageId, conversationId, timeoutMs) {
    const pageToken = await getPageAccessToken(pageId);
    const page = await graphRequest<{ data?: ThreadMessage[] }>(`${conversationId}/messages`, {
      accessToken: pageToken,
      params: { fields: threadFields(), limit: THREAD_REFRESH_LIMIT },
      // One attempt: a retry's backoff alone would outlast the time this read is allowed.
      maxRetries: 0,
      timeoutMs,
    });
    return page.data ?? [];
  },
  // Loaded when first used, not imported at the top: conversationsSync imports the reply queue,
  // which imports this file.
  async store() {
    return (await import("@/lib/sync/conversationsSync")).prismaConversationStore;
  },
  captureMedia: (conversationId, pageId, messages) => captureFromGraph({ conversationId, pageId, messages }),
  now: () => Date.now(),
};

// On globalThis, not module state: Next bundles instrumentation (the sweep) apart from the routes
// (the webhook), and each bundle would otherwise keep its own in-flight map and its own breaker —
// two reads of one thread at once, and a rate limit that only half the process backs off from.
type RefreshState = {
  inFlight: Map<string, Promise<RefreshResult>>;
  pausedUntil: number;
  lastWarnedAt: number;
};
const globalForRefresh = globalThis as unknown as { __tnluThreadRefresh?: RefreshState };
const state: RefreshState = (globalForRefresh.__tnluThreadRefresh ??= { inFlight: new Map(), pausedUntil: 0, lastWarnedAt: 0 });

/** Test seam: forgets reads in flight and reopens the breaker. */
export function resetThreadRefreshState(): void {
  state.inFlight.clear();
  state.pausedUntil = 0;
  state.lastWarnedAt = 0;
}

/**
 * At most one line a minute: during a Graph outage every reply would otherwise log two. On the
 * wall clock, not the injected one — this runs inside the handlers that keep refreshThread from
 * throwing, so it must not be able to throw itself.
 */
function warn(message: string): void {
  const now = Date.now();
  if (now - state.lastWarnedAt < 60_000) return;
  state.lastWarnedAt = now;
  console.warn(`[bot] ${message}`);
}

/**
 * The message as it is stored: without its attachments. They are signed links to a customer's private
 * files, and everything that needs them (the media rows, kept only while a file is being read) has
 * been given them already; rawJson is read by every later query and is never cleared.
 */
function withoutAttachments(message: ThreadMessage): ThreadMessage {
  if (message.attachments === undefined) return message;
  const copy = { ...message };
  delete copy.attachments;
  return copy;
}

async function readAndStore(conversationId: string, timeoutMs: number, deps: ThreadRefreshDeps): Promise<RefreshResult> {
  const pageId = await deps.pageIdOf(conversationId);
  if (!pageId) return { ok: false, inserted: 0 };

  const messages = await deps.fetchMessages(pageId, conversationId, timeoutMs);
  if (messages.length === 0) return { ok: true, inserted: 0 };

  const store = await deps.store();
  const known = await store.storedMessageIds(messages.map((message) => message.id));
  // Only what is missing, and nothing else is touched. Re-writing a row that exists would replace a
  // webhook event's rawJson with Graph's thinner copy, and a row one of the bot's own writers is
  // about to store (a photo it has just sent) is left for that writer, which sets its sender and label.
  const missing = messages.filter((message) => !known.has(message.id)).reverse();

  // The photos and voice notes of EVERY message read, not only of the missing ones: a message the
  // sync stored with no text has no media row, and this read is what finds out what it carried. And
  // before the rows below are written, never after: a claim that sees a message must see its media.
  // Media rows that exist already are left alone by capture, so a thread read of messages the
  // webhook has captured costs one lookup.
  if (deps.captureMedia) {
    try {
      await deps.captureMedia(conversationId, pageId, messages);
    } catch (err) {
      warn(`recording the photos and voice notes of a thread read failed; the read carries on: ${describeError(err)}`);
    }
  }
  for (const message of missing) await store.upsertMessage(pageId, conversationId, withoutAttachments(message));
  // messagesSyncedAt is deliberately not moved: it means "every page of this thread is stored",
  // and 25 messages are not the thread. Moving it would make the sync skip what this read missed.
  return { ok: true, inserted: missing.length };
}

/**
 * Brings the conversation's newest messages in from Meta. Never throws.
 *
 * A second call for a conversation whose read is still out joins that read instead of starting
 * another: the webhook and the sweep can both reach the same burst within the same second.
 */
export async function refreshThread(
  conversationId: string,
  opts: { timeoutMs?: number } = {},
  deps: ThreadRefreshDeps = defaultThreadRefreshDeps,
): Promise<RefreshResult> {
  const skipped: RefreshResult = { ok: false, inserted: 0 };
  try {
    if (!threadRefreshEnabled()) return skipped;
    if (deps.now() < state.pausedUntil) return skipped;

    const timeoutMs = opts.timeoutMs ?? THREAD_REFRESH_TIMEOUT_MS;
    let shared = state.inFlight.get(conversationId);
    if (!shared) {
      shared = readAndStore(conversationId, timeoutMs, deps)
        .catch((err: unknown): RefreshResult => {
          const kind = graphErrorKind(err);
          if (kind === "rate_limit" || kind === "auth") {
            state.pausedUntil = deps.now() + REFRESH_BREAKER_MS;
            console.warn(
              `[bot] reading a thread from Meta failed (${kind}); no thread reads for ${REFRESH_BREAKER_MS / 60_000} minutes, replies use the stored messages: ${describeError(err)}`,
            );
          } else {
            warn(`reading a thread from Meta failed; the reply uses the stored messages: ${describeError(err)}`);
          }
          return skipped;
        })
        .finally(() => state.inFlight.delete(conversationId));
      state.inFlight.set(conversationId, shared);
    }

    // The limit covers everything, not only the request: the first read in a process also derives
    // the Page token, a Graph call of its own with the client's 60 s deadline and three retries.
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<RefreshResult>((resolve) => {
      timer = setTimeout(() => {
        warn(`reading a thread from Meta took over ${timeoutMs} ms; the reply uses the stored messages`);
        resolve(skipped);
      }, timeoutMs + 250);
    });
    try {
      return await Promise.race([shared, limit]);
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    warn(`reading a thread from Meta failed; the reply uses the stored messages: ${describeError(err)}`);
    return skipped;
  }
}

/** How far back the rows are read to judge one burst: the classifier's widest look-back (the automatic opening) with room to spare. */
const ANSWER_LOOKBACK_MS = 15 * 60_000;
const ANSWER_ROWS = 60;

/** `text` is what the owner typed, or "[voice message]" for a reply that is a voice note (pageRows.ts ownerReplyText). */
export type OwnerAnswer = { messageId: string; text: string; at: Date };

/**
 * The reply the owner typed after the burst's last message, or null: has the owner answered this
 * burst while the bot was writing? Read from the stored rows, so it is called right after
 * refreshThread.
 *
 * Measured against the burst's LAST message on purpose. An owner reply that lands between two of
 * the burst's messages answered the first and not the second, and the customer is still owed an
 * answer to the second. "Last" is the message that can have arrived latest (customerLatestMs), not the
 * newest raw stamp: a Graph stamp is the start of its second and a webhook stamp is exact, so within one
 * second the older raw stamp can belong to the later message. By the raw stamp, a burst of a thread-read
 * message and a webhook message in the same second was "answered" by a line the first may have come
 * after; the claim judges every message by customerLatestMs and had just made it the burst, so a whole
 * model turn ran and its reply was held back.
 *
 * Only a line the owner typed answers. A message Claude sent to this chat (send_message, found in
 * the audit log) is stored as the Page's like the owner's own lines, and landing while the bot is
 * writing it must not hold the bot's reply back: it answers nothing the customer asked.
 */
export async function findOwnerAnswer(conversationId: string, messageIds: readonly string[]): Promise<OwnerAnswer | null> {
  if (messageIds.length === 0) return null;
  const burstRows = await prisma.message.findMany({
    where: { messageId: { in: [...messageIds] } },
    select: { createdTime: true },
  });
  if (burstRows.length === 0) return null;
  const times = burstRows.map((row) => row.createdTime.getTime());
  const lastMessage = burstRows.reduce((latest, row) => (customerLatestMs(row) > customerLatestMs(latest) ? row : latest));
  const lookbackFrom = new Date(Math.min(...times) - ANSWER_LOOKBACK_MS);

  const [conversation, rows] = await Promise.all([
    prisma.conversation.findUnique({ where: { conversationId }, select: { participantName: true } }),
    prisma.message.findMany({
      where: { conversationId, createdTime: { gte: lookbackFrom } },
      orderBy: [{ createdTime: "desc" }, { messageId: "desc" }],
      take: ANSWER_ROWS,
      select: { messageId: true, senderType: true, messageText: true, createdTime: true },
    }),
  ]);
  const unattributed = rows.filter((row) => row.senderType !== "customer" && row.senderType !== "page_bot").map((row) => row.messageId);
  if (unattributed.length === 0) return null;
  const [ownSends, broadcastMessageIds] = await Promise.all([
    prisma.botReplyAttempt.findMany({
      where: { sentMessageId: { in: unattributed } },
      select: { sentMessageId: true },
    }),
    // Never throws: with no answer a broadcast reads as the owner's line, as it did before.
    loadBroadcastMessageIds(conversationId, lookbackFrom),
  ]);

  const thread: ThreadRow[] = rows;
  const kinds = classifyPageRows(thread, {
    participantName: conversation?.participantName,
    botMessageIds: new Set(ownSends.flatMap((attempt) => (attempt.sentMessageId ? [attempt.sentMessageId] : []))),
    broadcastMessageIds,
  });
  // A voice note the owner recorded answers the customer like a typed line does, and what is known of it
  // is in the media rows, not in the message row. Read only for the Page rows that could be one (the
  // owner's, with no text); with BOT_MEDIA off nothing is read and the row answers nothing, as before.
  let withVoice: ThreadRowWithMedia[] = thread;
  if (mediaEnabled()) {
    const blankOwnerRows = thread.filter((row) => kinds.get(row.messageId) === "owner" && !(row.messageText ?? "").trim());
    if (blankOwnerRows.length > 0) {
      // Never throws: a table that is not there reads as "nothing understood".
      const media = await loadMediaByMessage({ messageIds: blankOwnerRows.map((row) => row.messageId) });
      if (media.size > 0) withVoice = thread.map((row) => (media.has(row.messageId) ? { ...row, media: media.get(row.messageId) } : row));
    }
  }
  const owner = latestOwnerAnswer(withVoice, kinds);
  // The same predicate the claim uses (pageRows.ts ownerAnswersCustomer): a second reading here would let
  // the claim and a whole model turn run only for the send to be held back, or the other way round.
  if (!owner || !ownerAnswersCustomer(owner.createdTime.getTime(), lastMessage)) return null;
  return { messageId: owner.messageId, text: ownerReplyText(owner, kinds.get(owner.messageId)), at: owner.createdTime };
}
