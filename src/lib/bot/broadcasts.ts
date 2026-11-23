import { prisma } from "@/lib/db";

/**
 * The messages Claude sent to a chat through send_message (and the owner-approved broadcasts that
 * go the same way), found by their audit rows.
 *
 * Why this exists: a message sent that way is stored as `page_human`, exactly like a line the owner
 * typed in the Page inbox, and the two cannot be told apart from the message row — the conversations
 * sync replaces rawJson with Graph's copy minutes after the send, taking the `sentVia: "mcp"` tag
 * with it (mcp-server/src/shopManage.ts). Left as "owner", a broadcast would
 *  - answer the customer's question before it, so the bot stays silent,
 *  - hold back a reply the bot is writing when it lands,
 *  - and keep the authority of the owner's word for a week: "220 ₾ only today" stays bookable at
 *    220 ₾ days after the offer ended.
 * The durable record is the per-recipient row send_message_recipient writes into write_action_log the
 * moment each send succeeds: status success, targetId "<tag>:<conversationId>", the message's id in
 * metaResponse.messageId (the same query the learner uses, lib/botLearning/run.ts broadcastsSince).
 *
 * The row is written right after the send returns and before the message row is stored, so by the
 * time a message is in the database its log row exists — apart from the few milliseconds between
 * Meta accepting it and that write, in which a thread read can store it first.
 */

/** write_action_log.actionType of the per-recipient row (mcp-server/src/shopManage.ts RECIPIENT_ACTION). */
export const BROADCAST_ACTION_TYPE = "send_message_recipient";

/**
 * performedAt is stamped after the send returns, while a message's own time comes from Meta (Graph:
 * whole seconds, possibly a little ahead of this server's clock). A margin keeps a row that is
 * stored "before" its own log row from falling outside the window.
 */
export const BROADCAST_LOG_SKEW_MS = 60_000;

/** One chat does not get anywhere near this many delivered broadcasts in the window; the read is bounded all the same. */
const MAX_LOG_ROWS = 500;

export type BroadcastLogRow = { requestedPayload: unknown; metaResponse: unknown };

/** The one read this module makes, injectable so the extraction is tested without a database. */
export type BroadcastLog = {
  /** Delivered per-recipient sends logged since `since` whose targetId ends in this conversation. */
  recipientRows(conversationId: string, since: Date): Promise<BroadcastLogRow[]>;
};

export const prismaBroadcastLog: BroadcastLog = {
  async recipientRows(conversationId, since) {
    // performedAt is the only indexed column of write_action_log, and a window of days holds a few
    // dozen rows of this type. targetId is "<tag>:<conversationId>" with a tag that is free text, so
    // the match is on its end, and the exact chat is checked again on the payload below.
    return prisma.writeActionLog.findMany({
      where: {
        actionType: BROADCAST_ACTION_TYPE,
        status: "success",
        performedAt: { gte: since },
        targetId: { endsWith: `:${conversationId}` },
      },
      select: { requestedPayload: true, metaResponse: true },
      take: MAX_LOG_ROWS,
    });
  },
};

const textAt = (value: unknown, key: string): string | null => {
  const found = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>)[key] : undefined;
  return typeof found === "string" && found !== "" ? found : null;
};

/** The sent messages' ids in these audit rows, for this chat only. Pure. */
export function broadcastIdsFrom(rows: readonly BroadcastLogRow[], conversationId: string): Set<string> {
  const ids = new Set<string>();
  for (const row of rows) {
    if (textAt(row.requestedPayload, "conversationId") !== conversationId) continue;
    const messageId = textAt(row.metaResponse, "messageId");
    if (messageId) ids.add(messageId);
  }
  return ids;
}

const globalForBroadcasts = globalThis as unknown as { __tnluBroadcastReadFailed?: boolean };

/**
 * The ids of the messages sent to this chat by Claude's send_message since `since`.
 *
 * Never throws: any failure is an empty set, logged once per process. That is today's behaviour
 * (every unmarked Page message is read as the owner's), and a customer's reply must not depend on an
 * audit table. Not cached, on purpose: a broadcast that lands while the bot is writing is exactly the
 * case this answers, and a few seconds of staleness would read it as the owner.
 */
export async function loadBroadcastMessageIds(
  conversationId: string,
  since: Date,
  log: BroadcastLog = prismaBroadcastLog,
): Promise<Set<string>> {
  try {
    const rows = await log.recipientRows(conversationId, new Date(since.getTime() - BROADCAST_LOG_SKEW_MS));
    return broadcastIdsFrom(rows, conversationId);
  } catch (err) {
    if (!globalForBroadcasts.__tnluBroadcastReadFailed) {
      globalForBroadcasts.__tnluBroadcastReadFailed = true;
      console.error(
        "[bot] could not read which messages Claude sent to a chat; they are read as the owner's until it works again:",
        err instanceof Error ? err.message : String(err),
      );
    }
    return new Set();
  }
}

/** Test seam: forgets that a failed read was already logged. */
export function resetBroadcastReadWarning(): void {
  globalForBroadcasts.__tnluBroadcastReadFailed = false;
}
