import { loadBroadcastMessageIds } from "@/lib/bot/broadcasts";
import { classifyPageRows, type PageKind, type ThreadRow } from "@/lib/bot/pageRows";
import { prisma } from "@/lib/db";

/**
 * Who a message in the conversation page's thread is labelled as being from.
 *
 * The page used to put "You" under every message the Page sent. Meta's own lines ("X replied to an
 * ad.", the ad greeting, an ad question's automatic answer) and the messages Claude sent for the owner
 * (send_message) are stored as `page_human` like his own typed replies, so he read lines he never
 * wrote as his own. The page now asks the same classification the bot answers by
 * (lib/bot/pageRows.ts classifyPageRows), so what it shows is what the bot took each row for:
 *   "You"               a line the owner typed;
 *   "Meta (automatic)"  Meta's notices and the Page's automatic answers (also the rare owner line that
 *                       lands within seconds of the customer's own and reads as an automatic one: the
 *                       bot reads it that way too, and a wrong "automatic" is the cheap mistake);
 *   "Sent via Claude"   a message Claude sent (the audit log knows which);
 *   "Bot"               the bot's own, also one the reply log proves it sent that is stored as the Page's.
 * Without a classification (any read failed) every label is what it always was.
 *
 * Kept out of the page file: Next accepts only a page's own exports from a page.tsx, and the mapping
 * has a test.
 */

/** What each sender type was called before the classification existed: the fallback for every label. */
export const SENDER_LABEL: Record<string, string> = {
  customer: "Customer",
  page_human: "You",
  page_bot: "Bot",
};

const KIND_LABEL: Partial<Record<PageKind, string>> = {
  owner: "You",
  bot: "Bot",
  notice: "Meta (automatic)",
  automation: "Meta (automatic)",
  broadcast: "Sent via Claude",
};

/** The label for a message of this sender type, given what the classification made of it (Page rows only). */
export function senderLabel(senderType: string, kind?: PageKind): string {
  const named = senderType !== "customer" && kind ? KIND_LABEL[kind] : undefined;
  return named ?? SENDER_LABEL[senderType] ?? senderType;
}

/** The two reads the classification needs beyond the thread itself, injectable so the mapping is tested without a database. */
export type ThreadSenderDeps = {
  /** Which of these message ids the reply log says the bot sent (bot_reply_attempt.sentMessageId). */
  botReplyIds(messageIds: readonly string[]): Promise<string[]>;
  /** The ids of the messages Claude's send_message sent to this chat since `since` (lib/bot/broadcasts.ts; never throws). */
  broadcastIds(conversationId: string, since: Date): Promise<ReadonlySet<string>>;
};

export const prismaThreadSenderDeps: ThreadSenderDeps = {
  async botReplyIds(messageIds) {
    const attempts = await prisma.botReplyAttempt.findMany({ where: { sentMessageId: { in: [...messageIds] } }, select: { sentMessageId: true } });
    return attempts.flatMap((attempt) => (attempt.sentMessageId ? [attempt.sentMessageId] : []));
  },
  broadcastIds: (conversationId, since) => loadBroadcastMessageIds(conversationId, since),
};

const globalForSenders = globalThis as unknown as { __tnluThreadSenderReadFailed?: boolean };

/**
 * What the bot's classification makes of every Page row of this thread, by message id (customer rows are not
 * in the map). At most two reads beyond the thread: the reply log, for the rows the Page left unattributed
 * (the bot's own sends are stored as page_human now and then), and the audit log, for Claude's sends. A thread
 * with no such row costs none.
 *
 * Never throws: any failure is an empty map, logged once per process, and the page shows its old labels. A
 * read-only page must not turn into an error page because a classification could not be made.
 */
export async function threadPageKinds(
  conversation: { conversationId: string; participantName: string | null },
  messages: readonly ThreadRow[],
  deps: ThreadSenderDeps = prismaThreadSenderDeps,
): Promise<ReadonlyMap<string, PageKind>> {
  try {
    const unattributed = messages.filter((message) => message.senderType === "page_human");
    if (unattributed.length === 0) return new Map();
    const since = new Date(unattributed.reduce((oldest, message) => Math.min(oldest, message.createdTime.getTime()), Infinity));
    const [botReplyIds, broadcastMessageIds] = await Promise.all([
      deps.botReplyIds(unattributed.map((message) => message.messageId)),
      deps.broadcastIds(conversation.conversationId, since),
    ]);
    return classifyPageRows(messages, {
      participantName: conversation.participantName,
      botMessageIds: new Set(botReplyIds),
      broadcastMessageIds,
    });
  } catch (err) {
    if (!globalForSenders.__tnluThreadSenderReadFailed) {
      globalForSenders.__tnluThreadSenderReadFailed = true;
      console.error(
        "[conversation thread] could not tell who sent each Page message; the labels show as they did before:",
        err instanceof Error ? err.message : String(err),
      );
    }
    return new Map();
  }
}

/** Test seam: forgets that a failed read was already logged. */
export function resetThreadSenderWarning(): void {
  globalForSenders.__tnluThreadSenderReadFailed = false;
}
