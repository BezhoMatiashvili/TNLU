import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import {
  CATEGORY_TEXT,
  CHAT_CATEGORIES,
  CHAT_FLAGS,
  FLAG_TEXT,
  isIssue,
  type ChatCategory,
  type ChatFlag,
} from "@/lib/chatLabels/categories";
import { TEST_CONVERSATION_PREFIXES } from "@/lib/dashboard/filters";
import { loadExclusions, type Exclusions } from "@/lib/dashboard/orders";
import { TBILISI_OFFSET_MS, TBILISI_TZ, addDaysToKey, dayStartFromKey, isDayKey, tbilisiDayKey } from "@/lib/dashboard/tbilisi";
import { CHAT_LABELS_ENABLED_KEY, readToggleValue, type ChatLabelsToggle } from "@/lib/chatLabels/toggle";

/**
 * Reading chat labels back: the MCP tools list_chat_labels / summarize_chat_labels. Light on
 * purpose (categories.ts, never taxonomy.ts or label.ts, which pull in the model code). Dates
 * are Tbilisi days of the chat's last message (label.lastMessageAt); a label describes the
 * chat's latest episode (lib/chatLabels/facts.ts), so a returning customer counts in the week
 * they came back, for what they came back for. Test chats are left out at read time like Home
 * leaves them out (dashboard/filters.ts), so a chat the owner marks as a test later stops
 * counting at once.
 */

export const CHAT_LABELS_SYNC_TYPE = "chat_labels";

export type LabelWindow = { from: string | null; to: string | null; gte: Date | null; lt: Date | null };

/**
 * since / until are Tbilisi days, both inclusive. `days` counts back from `until` (or today);
 * without any of the three, `defaultDays` (null = no bound). Pure.
 */
export function resolveLabelWindow(
  args: { since?: string; until?: string; days?: number },
  now: Date,
  defaultDays: number | null,
): LabelWindow {
  for (const [name, value] of [["since", args.since], ["until", args.until]] as const) {
    if (value !== undefined && !isDayKey(value)) throw new Error(`${name} must be a Tbilisi date YYYY-MM-DD, got ${JSON.stringify(value)}.`);
  }
  const days = args.days ?? (args.since === undefined && args.until === undefined ? defaultDays : null);
  if (days !== null && (!Number.isInteger(days) || days < 1)) throw new Error(`days must be a whole number of at least 1, got ${days}.`);
  const to = args.until ?? (args.since !== undefined || days !== null ? tbilisiDayKey(now) : null);
  const from = args.since ?? (days !== null && to !== null ? addDaysToKey(to, -(days - 1)) : null);
  if (from !== null && to !== null && from > to) throw new Error(`since (${from}) is after until (${to}).`);
  return {
    from,
    to,
    gte: from === null ? null : dayStartFromKey(from),
    lt: to === null ? null : dayStartFromKey(addDaysToKey(to, 1)),
  };
}

/** "2026-11-02 14:05", Tbilisi wall clock. Pure. */
export function tbilisiTime(at: Date): string {
  return new Date(at.getTime() + TBILISI_OFFSET_MS).toISOString().slice(0, 16).replace("T", " ");
}

/** Home's test chats (filters.ts) as a where-clause: each must NOT match. Pure. */
export function testChatClauses(exclusions: Exclusions): Prisma.ConversationLabelWhereInput[] {
  return [
    ...TEST_CONVERSATION_PREFIXES.map((prefix) => ({ conversationId: { startsWith: prefix } })),
    ...(exclusions.conversationIds.length > 0 ? [{ conversationId: { in: exclusions.conversationIds } }] : []),
  ];
}

export function labelsWhere(args: {
  category?: ChatCategory;
  flag?: ChatFlag;
  window: LabelWindow;
  exclusions: Exclusions;
}): Prisma.ConversationLabelWhereInput {
  const { gte, lt } = args.window;
  return {
    ...(args.category ? { category: args.category } : {}),
    ...(args.flag ? { flags: { has: args.flag } } : {}),
    ...(gte || lt ? { lastMessageAt: { ...(gte ? { gte } : {}), ...(lt ? { lt } : {}) } } : {}),
    NOT: testChatClauses(args.exclusions),
  };
}

/** isIssue() in query form: change the two together. */
const ISSUE_CLAUSE: Prisma.ConversationLabelWhereInput = { OR: [{ category: "issue" }, { flags: { has: "issue" } }] };

const whole = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n);

/**
 * The numbers of the orders that set a label's sale stage, read leniently from orderFacts:
 * { episodeStart, orders: [{ orderNumber, status, totalGel }], earlierOrderNumbers } (facts.ts
 * StoredOrderFacts), or the bare orders array of a label written before episodes. Pure.
 */
export function orderNumbersOf(orderFacts: unknown): number[] {
  const orders = Array.isArray(orderFacts)
    ? orderFacts
    : orderFacts && typeof orderFacts === "object"
      ? (orderFacts as { orders?: unknown }).orders
      : undefined;
  if (!Array.isArray(orders)) return [];
  return orders.flatMap((o) => {
    const n = o && typeof o === "object" ? (o as { orderNumber?: unknown }).orderNumber : undefined;
    return whole(n) ? [n] : [];
  });
}

/** The chat's orders from before the episode its label describes, read leniently. Pure. */
export function earlierOrderNumbersOf(orderFacts: unknown): number[] {
  if (!orderFacts || typeof orderFacts !== "object" || Array.isArray(orderFacts)) return [];
  const list = (orderFacts as { earlierOrderNumbers?: unknown }).earlierOrderNumbers;
  return Array.isArray(list) ? list.filter(whole) : [];
}

const ROW_SELECT = {
  conversationId: true,
  category: true,
  flags: true,
  productInterest: true,
  lastMessageAt: true,
  orderFacts: true,
  conversation: { select: { participantName: true } },
} as const;

type Row = {
  conversationId: string;
  category: string;
  flags: string[];
  productInterest: string | null;
  lastMessageAt: Date;
  orderFacts: unknown;
  conversation: { participantName: string | null };
};

export type ChatLabelItem = {
  conversationId: string;
  participantName: string | null;
  category: string;
  flags: string[];
  productInterest: string | null;
  /** Tbilisi time of the newest message the label read. */
  lastMessageAt: string;
  /** The orders of the chat's latest episode: they set the sale stage. */
  orderNumbers: number[];
  /** Only when there are some: the customer's orders from an earlier conversation (a returning buyer). */
  earlierOrders?: number[];
};

export function toItem(row: Row): ChatLabelItem {
  const earlier = earlierOrderNumbersOf(row.orderFacts);
  return {
    conversationId: row.conversationId,
    participantName: row.conversation.participantName,
    category: row.category,
    flags: row.flags,
    productInterest: row.productInterest,
    lastMessageAt: tbilisiTime(row.lastMessageAt),
    orderNumbers: orderNumbersOf(row.orderFacts),
    ...(earlier.length > 0 ? { earlierOrders: earlier } : {}),
  };
}

export type LabelCounts = {
  byCategory: { category: string; label: string; chats: number }[];
  byFlag: { flag: ChatFlag; label: string; chats: number }[];
  issues: number;
};

/** Counts per category (every known one, zeros included, then any unknown) and per flag. Pure. */
export function countLabels(rows: readonly { category: string; flags: readonly string[] }[]): LabelCounts {
  const perCategory = new Map<string, number>();
  for (const row of rows) perCategory.set(row.category, (perCategory.get(row.category) ?? 0) + 1);
  const known = new Set<string>(CHAT_CATEGORIES);
  const byCategory = [
    ...CHAT_CATEGORIES.map((category) => ({ category, label: CATEGORY_TEXT[category].label, chats: perCategory.get(category) ?? 0 })),
    // A category a newer labeler wrote still shows, under its key.
    ...[...perCategory].filter(([category]) => !known.has(category)).map(([category, chats]) => ({ category, label: category, chats })),
  ];
  const byFlag = CHAT_FLAGS.map((flag) => ({ flag, label: FLAG_TEXT[flag], chats: rows.filter((r) => r.flags.includes(flag)).length }));
  return { byCategory, byFlag, issues: rows.filter((r) => isIssue(r)).length };
}

const windowOut = (w: LabelWindow) => ({ from: w.from, to: w.to, timezone: TBILISI_TZ, dateOf: "the chat's last message" });

const SALES_NOTE =
  "sale_booked = a pending order (booked, not sold yet); sale_delivered = delivered (sold, cash collected). " +
  "A label is about the chat's latest conversation (a message after 14+ quiet days starts a new one): sale stages " +
  "come from the real orders booked in it, earlierOrders are the customer's orders from before; the other " +
  "categories are Jev's reading of the chat.";

const NEWEST_FIRST = [{ lastMessageAt: "desc" as const }, { conversationId: "asc" as const }];

/** The app's Prisma client, or a transaction of it (a check that must leave no rows behind). */
export type ReadClient = Pick<typeof prisma, "conversationLabel" | "syncRun" | "appSetting">;

/** The owner's switch (toggle.ts) as summarize_chat_labels reports it. Pure. */
export function labellingOf(toggle: ChatLabelsToggle) {
  const changedAt = toggle.changedAt ? new Date(toggle.changedAt) : null;
  return {
    switchedOn: toggle.enabled,
    changedBy: toggle.changedBy,
    changedAt: changedAt && !Number.isNaN(changedAt.getTime()) ? tbilisiTime(changedAt) : null,
  };
}

export type ListArgs = { category?: ChatCategory; flag?: ChatFlag; since?: string; until?: string; limit?: number };

export async function listChatLabels(args: ListArgs, now: Date = new Date(), client: ReadClient = prisma) {
  const window = resolveLabelWindow({ since: args.since, until: args.until }, now, null);
  const limit = Math.min(100, Math.max(1, Math.floor(args.limit ?? 30)));
  const where = labelsWhere({ category: args.category, flag: args.flag, window, exclusions: await loadExclusions() });
  const [total, rows] = await Promise.all([
    client.conversationLabel.count({ where }),
    client.conversationLabel.findMany({ where, orderBy: NEWEST_FIRST, take: limit, select: ROW_SELECT }),
  ]);
  return {
    window: windowOut(window),
    filter: { category: args.category ?? null, flag: args.flag ?? null },
    total,
    shown: rows.length,
    labels: rows.map(toItem),
    note: SALES_NOTE,
  };
}

export type SummaryArgs = { since?: string; until?: string; days?: number };

/** The last chat_labels run, from its SyncRun row: how current the labels are. */
function lastRunOf(row: { startedAt: Date; status: string; rawLog: unknown } | null) {
  if (!row) return null;
  const log = row.rawLog && typeof row.rawLog === "object" ? (row.rawLog as Record<string, unknown>) : {};
  const num = (key: string) => (typeof log[key] === "number" ? (log[key] as number) : null);
  // A chat that fails no longer fails the run (label.ts): say how many did, when any did.
  const failed = num("failed") ?? 0;
  const waiting = num("waiting") ?? 0;
  return {
    at: tbilisiTime(row.startedAt),
    status: row.status,
    stillDue: num("remaining"),
    stoppedForCredit: log.stoppedForCredit === true,
    ...(failed > 0 ? { failedChats: failed } : {}),
    ...(waiting > 0 ? { waitingAfterFailure: waiting } : {}),
  };
}

export async function summarizeChatLabels(args: SummaryArgs, now: Date = new Date(), client: ReadClient = prisma) {
  const window = resolveLabelWindow(args, now, 30);
  const where = labelsWhere({ window, exclusions: await loadExclusions() });
  const [rows, issues, hotLeads, lastRun, toggle] = await Promise.all([
    client.conversationLabel.findMany({ where, select: { category: true, flags: true } }),
    client.conversationLabel.findMany({ where: { AND: [where, ISSUE_CLAUSE] }, orderBy: NEWEST_FIRST, take: 10, select: ROW_SELECT }),
    client.conversationLabel.findMany({ where: { AND: [where, { category: "hot_lead" }] }, orderBy: NEWEST_FIRST, take: 10, select: ROW_SELECT }),
    client.syncRun.findFirst({
      where: { syncType: CHAT_LABELS_SYNC_TYPE },
      orderBy: { startedAt: "desc" },
      select: { startedAt: true, status: true, rawLog: true },
    }),
    client.appSetting.findUnique({ where: { key: CHAT_LABELS_ENABLED_KEY }, select: { value: true } }),
  ]);
  const counts = countLabels(rows);
  const hot = counts.byCategory.find((c) => c.category === "hot_lead")?.chats ?? 0;
  return {
    window: windowOut(window),
    chats: rows.length,
    byCategory: counts.byCategory,
    byFlag: counts.byFlag,
    issues: { chats: counts.issues, latest: issues.map(toItem) },
    hotLeads: { chats: hot, latest: hotLeads.map(toItem) },
    // The MCP process can't see the app server's environment: the switch is what it reports.
    labelling: labellingOf(readToggleValue(toggle ? toggle.value : undefined)),
    lastRun: lastRunOf(lastRun),
    note:
      `${SALES_NOTE} A chat is labelled after 24 quiet hours; chats still going (or not reached yet) are not counted. ` +
      "labelling.switchedOn is the owner's switch (set_chat_labeling); the job also needs TNLU_CHAT_LABELS=1 on the " +
      "server, and lastRun shows when it last ran.",
  };
}
