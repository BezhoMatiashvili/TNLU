import { prisma } from "@/lib/db";
import type { IsTest } from "@/lib/dashboard/filters";
import { isTestFrom, loadExclusions, type Exclusions } from "@/lib/dashboard/orders";
import { DAY_MS, tbilisiDayKey } from "@/lib/dashboard/tbilisi";
import { containsPhone, factsHashOf, type LabelFacts, type OrderFact } from "@/lib/chatLabels/taxonomy";
import {
  isCustomerText,
  viewMessage,
  type ChatOrder,
  type EarlierOrder,
  type TranscriptMedia,
  type TranscriptMessage,
} from "@/lib/chatLabels/transcript";

/**
 * What the database says about a chat, independent of any model: its orders, how much the
 * customer wrote, whether they left a phone number, and its newest message. The label job
 * (label.ts) relabels a chat when its newest message is newer than its label, and recomputes the
 * category without Jev when only these facts changed (factsHashOf).
 *
 * A Messenger thread holds a customer's whole history, so a label describes its LATEST EPISODE:
 * the messages since the last silence of EPISODE_GAP_MS or more (episodeStartOf). Only the
 * orders booked in it decide the sale stage, and the customer's messages are counted in it: a
 * buyer from August who asks for help in November is that November question, not a sale again.
 * Orders from before the episode go to Jev as context (earlierOrders), never into the category.
 *
 * Test orders are left out exactly as Home leaves them out (dashboard/orders.ts loadExclusions:
 * the exclude_order_ids setting, restock_settings.excludeConversationIds, the verify prefixes).
 * analysis-backfill orders stay in: they are the owner's record of sales made before the system,
 * which Home keeps out of cash figures, not out of a chat's history. They are dated by the chat's
 * last activity when they were recorded, so they fall in the episode they were sold in.
 */

/**
 * A silence this long between two messages ends a conversation: the next message starts a new
 * episode. Two weeks: a chat about one purchase (questions, booking, delivery, a setup question)
 * has no gap that long, and a returning customer is rarely back sooner.
 */
export const EPISODE_GAP_MS = 14 * DAY_MS;
/** An order booked up to a day before the episode's first message still belongs to it (a call, then the chat). */
export const ORDER_LEAD_MS = DAY_MS;

/** The Message columns facts and transcripts read. */
export type FactsMessageRow = TranscriptMessage & { conversationId: string; createdTime: Date; messageId?: string };

/** The Order columns the facts read: the facts-only pass loads these for every chat order, every run. */
export type OrderFactRow = {
  id: string;
  orderNumber: number;
  conversationId: string | null;
  status: string;
  source: string;
  /** A Prisma Decimal (Number() reads it). */
  totalGel: unknown;
  createdAt: Date;
};

/** ...and what a chat being labelled adds: what each order contained, and the name it was booked under (masked). */
export type FactsOrderRow = OrderFactRow & {
  customerName: string | null;
  items: { quantity: number; product: { name: string } }[];
};

export type MessageFacts = {
  /** Messages the customer typed in the episode (photos, stickers and Meta's notices are not text). */
  customerMessageCount: number;
  /** A phone number in the customer's own typed text in the episode, read before any masking. */
  leftPhone: boolean;
  /** Every stored message row of the chat, every episode. */
  messageCount: number;
  /**
   * max(createdTime) over EVERY row, empty ones included: the same definition candidate selection
   * uses (label.ts), or a chat ending in an empty row would look newer than its label forever.
   */
  lastMessageAt: Date | null;
};

export type ChatFacts = MessageFacts & {
  conversationId: string;
  /** The first message of the latest episode; null for a chat without messages. */
  episodeStart: Date | null;
  /** The messages before the episode (left out of the label and the transcript), and the last one's time. */
  before: { messages: number; lastAt: Date } | null;
  facts: LabelFacts;
  factsHash: string;
  /** The episode's orders with what they contained, for the transcript. */
  orders: ChatOrder[];
  /** Orders from before the episode: Jev's context only. */
  earlierOrders: EarlierOrder[];
};

/** What a label stores in conversation_label.orderFacts. */
export type StoredOrderFacts = {
  /** ISO time of the first message of the episode the label describes (null: written before episodes). */
  episodeStart: string | null;
  /** The episode's orders, the ones that set the sale stage. */
  orders: OrderFact[];
  /** Orders from before the episode, by number: context the label was read with. */
  earlierOrderNumbers: number[];
};

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * The first message after the chat's last silence of EPISODE_GAP_MS or more, or its first
 * message; null without messages. Every row counts, whoever wrote it: the same rows as
 * lastMessageAt, so the episode always ends at the label's watermark. Any order. Pure.
 */
export function episodeStartOf(messages: readonly { createdTime: Date }[]): Date | null {
  const times = messages.map((m) => m.createdTime.getTime()).sort((a, b) => a - b);
  if (times.length === 0) return null;
  let start = times[0]!;
  for (let i = 1; i < times.length; i++) {
    if (times[i]! - times[i - 1]! >= EPISODE_GAP_MS) start = times[i]!;
  }
  return new Date(start);
}

/** Whether an order booked at `createdAt` is part of the episode starting at `episodeStart` (null: every order is). Pure. */
export function inEpisode(createdAt: Date, episodeStart: Date | null): boolean {
  return episodeStart === null || createdAt.getTime() >= episodeStart.getTime() - ORDER_LEAD_MS;
}

/** The episode start stored with a label (StoredOrderFacts), read leniently: null when there is none. Pure. */
export function storedEpisodeStart(orderFacts: unknown): Date | null {
  if (!orderFacts || typeof orderFacts !== "object" || Array.isArray(orderFacts)) return null;
  const value = (orderFacts as { episodeStart?: unknown }).episodeStart;
  if (typeof value !== "string") return null;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? null : at;
}

export function messageFactsOf(messages: readonly FactsMessageRow[]): MessageFacts {
  let customerMessageCount = 0;
  let leftPhone = false;
  let last: Date | null = null;
  for (const message of messages) {
    if (!last || message.createdTime.getTime() > last.getTime()) last = message.createdTime;
    const view = viewMessage(message);
    if (isCustomerText(view)) {
      customerMessageCount += 1;
      if (!leftPhone && containsPhone(view.text)) leftPhone = true;
    }
  }
  return { customerMessageCount, leftPhone, messageCount: messages.length, lastMessageAt: last };
}

const itemName = (item: FactsOrderRow["items"][number]) => (item.quantity > 1 ? `${item.product.name} × ${item.quantity}` : item.product.name);

const isRealOrder = (isTest: IsTest) => (row: OrderFactRow) =>
  !isTest({ id: row.id, orderNumber: row.orderNumber, conversationId: row.conversationId });

/** A chat's real orders, oldest number first, with when each was booked: test orders (by id, number or chat) left out. */
export function chatOrdersOf(rows: readonly FactsOrderRow[], isTest: IsTest): (ChatOrder & { createdAt: Date })[] {
  return rows
    .filter(isRealOrder(isTest))
    .sort((a, b) => a.orderNumber - b.orderNumber)
    .map((row) => ({
      orderNumber: row.orderNumber,
      status: row.status,
      totalGel: round2(Number(row.totalGel) || 0),
      items: row.items.map(itemName),
      createdAt: row.createdAt,
    }));
}

export const orderFactOf = (order: Pick<ChatOrder, "orderNumber" | "status" | "totalGel">): OrderFact => ({
  orderNumber: order.orderNumber,
  status: order.status,
  totalGel: order.totalGel,
});

/** One chat's facts from its rows (any order). Pure. */
export function chatFactsOf(
  conversationId: string,
  messages: readonly FactsMessageRow[],
  orderRows: readonly FactsOrderRow[],
  isTest: IsTest,
): ChatFacts {
  const episodeStart = episodeStartOf(messages);
  const episode = episodeStart ? messages.filter((m) => m.createdTime.getTime() >= episodeStart.getTime()) : [...messages];
  const earlier = episodeStart ? messages.filter((m) => m.createdTime.getTime() < episodeStart.getTime()) : [];
  const all = messageFactsOf(messages);
  const inIt = messageFactsOf(episode);
  const orders: ChatOrder[] = [];
  const earlierOrders: EarlierOrder[] = [];
  for (const { createdAt, ...order } of chatOrdersOf(orderRows, isTest)) {
    if (inEpisode(createdAt, episodeStart)) orders.push(order);
    else earlierOrders.push({ orderNumber: order.orderNumber, status: order.status, day: tbilisiDayKey(createdAt), items: order.items });
  }
  const facts: LabelFacts = { orders: orders.map(orderFactOf), customerMessageCount: inIt.customerMessageCount, leftPhone: inIt.leftPhone };
  const lastBefore = messageFactsOf(earlier).lastMessageAt;
  return {
    conversationId,
    customerMessageCount: inIt.customerMessageCount,
    leftPhone: inIt.leftPhone,
    messageCount: all.messageCount,
    lastMessageAt: all.lastMessageAt,
    episodeStart,
    before: lastBefore ? { messages: earlier.length, lastAt: lastBefore } : null,
    facts,
    factsHash: factsHashOf(facts),
    orders,
    earlierOrders,
  };
}

/** What a label of this chat stores as orderFacts. Pure. */
export function storedOrderFactsOf(chat: Pick<ChatFacts, "episodeStart" | "facts" | "earlierOrders">): StoredOrderFacts {
  return {
    episodeStart: chat.episodeStart ? chat.episodeStart.toISOString() : null,
    orders: chat.facts.orders,
    earlierOrderNumbers: chat.earlierOrders.map((o) => o.orderNumber),
  };
}

/** A chat order as the facts-only pass sees it: its fact, and when it was booked. */
export type DatedOrderFact = OrderFact & { createdAt: Date };

/** Orders of many chats as dated OrderFacts, grouped by chat, oldest number first (test orders left out). Pure. */
export function orderFactsByChat(rows: readonly OrderFactRow[], isTest: IsTest): Map<string, DatedOrderFact[]> {
  const out = new Map<string, DatedOrderFact[]>();
  for (const row of [...rows].sort((a, b) => a.orderNumber - b.orderNumber)) {
    if (!row.conversationId || !isRealOrder(isTest)(row)) continue;
    const fact: DatedOrderFact = { ...orderFactOf({ orderNumber: row.orderNumber, status: row.status, totalGel: round2(Number(row.totalGel) || 0) }), createdAt: row.createdAt };
    const list = out.get(row.conversationId);
    if (list) list.push(fact);
    else out.set(row.conversationId, [fact]);
  }
  return out;
}

// ─── Loading ─────────────────────────────────────────────────────────────────────────────

/** The reads facts need, injectable so the label job is tested without a database. */
export type FactsDb = {
  exclusions(): Promise<Exclusions>;
  /** Messages of these chats, oldest first within each chat. */
  messagesFor(conversationIds: string[]): Promise<FactsMessageRow[]>;
  ordersFor(conversationIds: string[]): Promise<FactsOrderRow[]>;
  /** Conversation.participantName of these chats (the name Meta shows), for masking. */
  participantNames(conversationIds: string[]): Promise<{ conversationId: string; participantName: string | null }[]>;
  /**
   * Which of these page_bot message ids are bot ANSWERS (they appear as bot_reply_attempt.sentMessageId).
   * Optional: without it every page_bot message counts as the bot's.
   */
  botReplyMessageIds?(messageIds: string[]): Promise<string[]>;
  /**
   * What the bot understood of these chats' photos and voice notes (message_media), one row per
   * attachment, for the transcript to show instead of "[attachment]". Optional: without it a chat reads
   * exactly as it did before photos and voice notes were understood.
   */
  mediaFor?(conversationIds: string[]): Promise<(TranscriptMedia & { messageId: string })[]>;
};

/** What the facts-only pass reads of every chat order. */
export const ORDER_FACT_SELECT = {
  id: true,
  orderNumber: true,
  conversationId: true,
  status: true,
  source: true,
  totalGel: true,
  createdAt: true,
} as const;

/** What a chat being labelled reads of its orders. */
export const FACTS_ORDER_SELECT = {
  ...ORDER_FACT_SELECT,
  customerName: true,
  items: { select: { quantity: true, product: { select: { name: true } } } },
} as const;

/**
 * The app's Prisma client, or a transaction of it (a check that must leave no rows behind).
 * `messageMedia` is optional: a client without it still builds the facts it always did.
 */
export type FactsClient = Pick<typeof prisma, "message" | "order" | "conversation" | "botReplyAttempt"> & {
  messageMedia?: Pick<typeof prisma.messageMedia, "findMany">;
};

export function prismaFactsDbFor(client: FactsClient): FactsDb {
  return {
    exclusions: () => loadExclusions(),
    messagesFor: (conversationIds) =>
      client.message.findMany({
        where: { conversationId: { in: conversationIds } },
        select: { conversationId: true, messageId: true, senderType: true, messageText: true, rawJson: true, createdTime: true },
        orderBy: [{ conversationId: "asc" }, { createdTime: "asc" }, { messageId: "asc" }],
      }),
    ordersFor: (conversationIds) =>
      client.order.findMany({ where: { conversationId: { in: conversationIds } }, select: FACTS_ORDER_SELECT }),
    participantNames: (conversationIds) =>
      client.conversation.findMany({
        where: { conversationId: { in: conversationIds } },
        select: { conversationId: true, participantName: true },
      }),
    // By sentMessageId, not conversationId: private replies to comments have no conversationId.
    botReplyMessageIds: async (messageIds) => {
      const out: string[] = [];
      for (let i = 0; i < messageIds.length; i += 1_000) {
        const rows = await client.botReplyAttempt.findMany({
          where: { sentMessageId: { in: messageIds.slice(i, i + 1_000) } },
          select: { sentMessageId: true },
        });
        for (const row of rows) if (row.sentMessageId) out.push(row.sentMessageId);
      }
      return out;
    },
    // One query for all the chats. Only photos and voice notes: a sticker's marker row says nothing.
    ...(client.messageMedia
      ? {
          mediaFor: (conversationIds: string[]) =>
            client.messageMedia!.findMany({
              where: { conversationId: { in: conversationIds }, kind: { in: ["image", "audio"] } },
              select: { messageId: true, kind: true, status: true, position: true, reason: true, text: true, details: true },
            }),
        }
      : {}),
  };
}

/**
 * A page_bot row is the bot's ANSWER only when the reply log has it (bot_reply_attempt.sentMessageId).
 * The rest went out through the bot's send path on the owner's say-so, e.g. the approved 220₾ offer
 * DMs (21 such rows since 10/24, none in the log): they are the owner's words, so the transcript
 * shows them as "owner" and Jev's botMistake never blames the bot for them. Exported for tests.
 */
export function asOwnerUnlessBotReply<T extends { senderType: string; messageId?: string; conversationId?: string; messageText?: string | null }>(
  messages: readonly T[],
  botReplyIds: ReadonlySet<string>,
): T[] {
  return messages.map((m) => (isOwnerSentBotRow(m, botReplyIds) ? { ...m, senderType: "page_human" } : m));
}

/** The bot's photo sends are stored as "[photo] <product> (sku=…)" (lib/inventory/botTool.ts photoLabel). */
const BOT_PHOTO_PREFIX = "[photo]";

/**
 * Only Messenger TEXT rows can be owner-sent through the bot's path. Website chats (web:*) log their
 * replies differently, and photo rows are the bot's own sends without a reply-log row of their own:
 * both stay the bot's (checked on the 10/31 dump: 67 web and 56 photo rows vs 7 campaign DMs).
 */
function isOwnerSentBotRow(m: { senderType: string; messageId?: string; conversationId?: string; messageText?: string | null }, botReplyIds: ReadonlySet<string>): boolean {
  if (m.senderType !== "page_bot" || !m.messageId || botReplyIds.has(m.messageId)) return false;
  if (m.conversationId?.startsWith("web:")) return false;
  const text = (m.messageText ?? "").trim();
  return text !== "" && !text.startsWith(BOT_PHOTO_PREFIX);
}

export const prismaFactsDb: FactsDb = prismaFactsDbFor(prisma);

let mediaReadWarned = false;

/**
 * The messages with what was understood of their photos and voice notes attached. An optional read
 * in front of every label: if it fails (the table is not there yet) the chat is labelled from its
 * messages alone, as before, and the failure is logged once.
 */
async function withMedia<T extends FactsMessageRow>(db: FactsDb, conversationIds: string[], messages: readonly T[]): Promise<T[]> {
  if (!db.mediaFor) return [...messages];
  let rows: Awaited<ReturnType<NonNullable<FactsDb["mediaFor"]>>>;
  try {
    rows = await db.mediaFor(conversationIds);
  } catch (err) {
    if (!mediaReadWarned) {
      mediaReadWarned = true;
      console.error("[labels] could not read what was understood of photos and voice notes; chats are labelled without it:", err instanceof Error ? err.message : String(err));
    }
    return [...messages];
  }
  if (rows.length === 0) return [...messages];
  const byMessage = new Map<string, TranscriptMedia[]>();
  for (const { messageId, ...media } of rows) {
    const list = byMessage.get(messageId);
    if (list) list.push(media);
    else byMessage.set(messageId, [media]);
  }
  return messages.map((message) => {
    const media = message.messageId ? byMessage.get(message.messageId) : undefined;
    return media ? { ...message, media } : message;
  });
}

export type LoadedChat = {
  facts: ChatFacts;
  /** Every message of the chat, oldest first. */
  messages: FactsMessageRow[];
  /** The latest episode's messages: what the transcript is built from. */
  episode: FactsMessageRow[];
  /** The customer's names to mask: participantName and every order's customerName (test orders too). */
  names: string[];
};

/**
 * Facts (and the messages behind them) for a batch of chats, one entry per id; a chat without
 * messages comes back with lastMessageAt null. `isTest` defaults to Home's test predicate.
 */
export async function loadChatFacts(
  conversationIds: readonly string[],
  opts: { db?: FactsDb; isTest?: IsTest } = {},
): Promise<Map<string, LoadedChat>> {
  const db = opts.db ?? prismaFactsDb;
  const ids = [...new Set(conversationIds)];
  if (ids.length === 0) return new Map();
  const [loadedMessages, orders, participants, isTest] = await Promise.all([
    db.messagesFor(ids),
    db.ordersFor(ids),
    db.participantNames(ids),
    opts.isTest ? Promise.resolve(opts.isTest) : db.exclusions().then(isTestFrom),
  ]);
  const botMessageIds = loadedMessages.filter((m) => m.senderType === "page_bot" && m.messageId).map((m) => m.messageId!);
  const withOwners =
    db.botReplyMessageIds && botMessageIds.length > 0
      ? asOwnerUnlessBotReply(loadedMessages, new Set(await db.botReplyMessageIds(botMessageIds)))
      : loadedMessages;
  const messages = await withMedia(db, ids, withOwners);
  const messagesById = new Map<string, FactsMessageRow[]>();
  for (const message of messages) {
    const list = messagesById.get(message.conversationId);
    if (list) list.push(message);
    else messagesById.set(message.conversationId, [message]);
  }
  const ordersById = new Map<string, FactsOrderRow[]>();
  for (const order of orders) {
    if (!order.conversationId) continue;
    const list = ordersById.get(order.conversationId);
    if (list) list.push(order);
    else ordersById.set(order.conversationId, [order]);
  }
  const participantById = new Map(participants.map((p) => [p.conversationId, p.participantName]));
  const out = new Map<string, LoadedChat>();
  for (const id of ids) {
    // Sorted again (stable, so equal times keep the stored order): another reader may not sort.
    const chatMessages = (messagesById.get(id) ?? []).slice().sort((a, b) => a.createdTime.getTime() - b.createdTime.getTime());
    const chatOrders = ordersById.get(id) ?? [];
    const facts = chatFactsOf(id, chatMessages, chatOrders, isTest);
    const start = facts.episodeStart?.getTime() ?? Number.NEGATIVE_INFINITY;
    const names = [participantById.get(id), ...chatOrders.map((o) => o.customerName)].filter((n): n is string => !!n && n.trim() !== "");
    out.set(id, { facts, messages: chatMessages, episode: chatMessages.filter((m) => m.createdTime.getTime() >= start), names });
  }
  return out;
}
