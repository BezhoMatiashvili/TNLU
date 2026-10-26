import { prisma } from "@/lib/db";
import type { ChatTurn } from "@/lib/bot/llm";
import { isPhotoLabel } from "@/lib/inventory/botTool";

/**
 * The one place a conversation is turned into the message list the model sees.
 *
 * Both sales channels used to build this inline and differently — reply.ts took 10 rows and
 * filtered fallbacks, chat/route.ts took 10 rows and didn't — so the bot's memory depended on
 * which surface the customer used. Worse, in both the `take` ran in SQL and the filtering ran
 * in JS afterwards, so every dropped row silently shortened the window instead of being
 * replaced. The fix is to over-fetch a generous slab, filter, and only then bound the result.
 *
 * Sizing is from this database, not a guess: conversations run p50 6 messages / p99 106 /
 * max 464, and p50 260 chars / p99 7,438 / max 56,093. So 200 rows is the entire thread for
 * over 99% of conversations, and the turn/char caps below only ever bite on the handful of
 * outliers. Against a 1M-token model that is cheap, and it is why there is no summarizer here:
 * there is nothing to compress.
 */
export const HISTORY_FETCH_ROWS = 200;
export const HISTORY_MAX_TURNS = 120;
export const HISTORY_MAX_CHARS = 12_000;

/**
 * Stands in for a customer message that carries only a photo or a file.
 *
 * 1,074 such rows exist — they arrive from the Graph sync with an empty messageText (the
 * webhook drops attachment-only events entirely), and the old `m.messageText &&` guard made
 * them vanish, so the thread read as if the customer had said nothing at all.
 *
 * Deliberately English in square brackets: if the model ever parrots it back, isGeorgianReply
 * rejects that reply and runBotTurn retries. The photo-label incident (see botTool.ts) is
 * exactly this failure mode without a backstop.
 */
export const ATTACHMENT_MARKER = "[the customer sent an attachment (photo or file) with no text]";

export type HistoryRow = {
  messageId: string;
  senderType: string;
  messageText: string | null;
  createdTime: Date;
  rawJson: unknown;
};

/** Null, empty, or whitespace-only. There are no NULL rows in practice — 1,326 blank ones. */
export function isBlankText(text: string | null | undefined): boolean {
  return !text || text.trim().length === 0;
}

/** Recognises the rows sendFallbackReply writes, so they can be kept out of the history. */
export function isFallbackMessage(rawJson: unknown): boolean {
  return typeof rawJson === "object" && rawJson !== null && (rawJson as { fallback?: unknown }).fallback === true;
}

/**
 * Customer before page within the same instant. The three writers derive createdTime
 * differently — Graph gives whole seconds, the webhook gives millisecond timestamps, the
 * widget uses new Date() — which leaves 1,198 same-timestamp groups, 316 of them containing
 * both a customer and a page message. A reply takes 10-30s to produce, so a page message
 * sharing a customer message's second is always an answer to it, never the prompt for it.
 */
export function senderRank(senderType: string): number {
  return senderType === "customer" ? 0 : 1;
}

/** Oldest first, deterministic. messageId is the final key: Message.id is a random uuid. */
export function sortHistoryRows(rows: HistoryRow[]): HistoryRow[] {
  return [...rows].sort((a, b) => {
    const byTime = a.createdTime.getTime() - b.createdTime.getTime();
    if (byTime !== 0) return byTime;
    const byRank = senderRank(a.senderType) - senderRank(b.senderType);
    if (byRank !== 0) return byRank;
    return a.messageId < b.messageId ? -1 : a.messageId > b.messageId ? 1 : 0;
  });
}

/**
 * Collapses runs of the same role into one turn.
 *
 * This is what makes a customer who types word by word read as one thought — including the
 * thousands of bursts already sitting in Postgres from before the debounce existed. It also
 * repairs the shape the model is known to choke on: consecutive same-role turns are what
 * pushed it into echoing the transcript structure back (see reply.ts).
 */
export function mergeSameRoleTurns(turns: ChatTurn[]): ChatTurn[] {
  const merged: ChatTurn[] = [];
  for (const turn of turns) {
    const last = merged[merged.length - 1];
    if (last && last.role === turn.role) {
      last.content = `${last.content}\n${turn.content}`;
    } else {
      merged.push({ ...turn });
    }
  }
  return merged;
}

/**
 * Drops whole turns from the OLDEST end until the total fits. A single turn longer than the
 * whole budget is truncated rather than dropped, so the most recent thing the customer said
 * can never disappear entirely.
 */
export function capTurnsByChars(turns: ChatTurn[], maxChars: number): ChatTurn[] {
  let total = turns.reduce((sum, turn) => sum + turn.content.length, 0);
  let start = 0;
  while (start < turns.length && total > maxChars) {
    total -= turns[start].content.length;
    start += 1;
  }
  const kept = turns.slice(start);
  if (kept.length === 0 && turns.length > 0) {
    const last = turns[turns.length - 1];
    return [{ role: last.role, content: last.content.slice(0, maxChars) }];
  }
  return kept;
}

/**
 * Rows (any order) to the model's message list. Pure, so every rule above is checked by
 * `npm run verify:guards` without a model, a database, or a network call.
 */
export function rowsToChatTurns(
  rows: HistoryRow[],
  opts: { maxTurns?: number; maxChars?: number } = {},
): ChatTurn[] {
  const maxTurns = opts.maxTurns ?? HISTORY_MAX_TURNS;
  const maxChars = opts.maxChars ?? HISTORY_MAX_CHARS;

  const turns: ChatTurn[] = [];
  for (const row of sortHistoryRows(rows)) {
    const isCustomer = row.senderType === "customer";
    if (isCustomer) {
      // An attachment-only message becomes a marker instead of disappearing.
      turns.push({ role: "user", content: isBlankText(row.messageText) ? ATTACHMENT_MARKER : row.messageText!.trim() });
      continue;
    }
    // Page side: a blank row, a photo label, or a "sorry, technical difficulty" apology is not
    // something anyone chose to say, and replaying one invites the model to keep explaining a
    // problem the customer never asked about.
    if (isBlankText(row.messageText)) continue;
    if (isPhotoLabel(row.messageText!)) continue;
    if (isFallbackMessage(row.rawJson)) continue;
    // page_human and page_bot both map to assistant with no inline marker. page_human is 60% of
    // every message in this database against 56 for page_bot, so a per-turn "[human]" tag would
    // sit on nearly every assistant turn — the exact shape the model has already been caught
    // echoing verbatim. buildSystemPrompt states it once instead, which is also just true.
    turns.push({ role: "assistant", content: row.messageText!.trim() });
  }

  return capTurnsByChars(mergeSameRoleTurns(turns).slice(-maxTurns), maxChars);
}

/**
 * The conversation as the model should see it.
 *
 * Only the id exclusion is pushed into SQL. Content filtering stays in JS on purpose: in
 * Postgres `NOT (messageText LIKE …)` is NULL — and therefore false — for a NULL row, which
 * would silently drop rows this function is specifically meant to keep, and a rawJson JSON-path
 * filter breaks on any row whose rawJson is not an object.
 */
export async function buildChatHistory(
  conversationId: string,
  opts: { excludeMessageIds?: string[]; since?: Date } = {},
): Promise<ChatTurn[]> {
  const exclude = opts.excludeMessageIds ?? [];
  const rows = await prisma.message.findMany({
    where: {
      conversationId,
      ...(exclude.length > 0 ? { messageId: { notIn: exclude } } : {}),
      ...(opts.since ? { createdTime: { gte: opts.since } } : {}),
    },
    // Newest-first with a tiebreak so the slab itself is stable; sortHistoryRows re-orders.
    orderBy: [{ createdTime: "desc" }, { messageId: "desc" }],
    take: HISTORY_FETCH_ROWS,
    select: { messageId: true, senderType: true, messageText: true, createdTime: true, rawJson: true },
  });
  return rowsToChatTurns(rows);
}
