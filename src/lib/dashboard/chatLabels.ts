import { cache } from "react";
import type { Prisma } from "@prisma/client";
import type { StageRow } from "@/components/charts/stage-list";
import {
  CATEGORY_KA,
  CATEGORY_TEXT,
  CHAT_CATEGORIES,
  FLAG_TEXT,
  isChatCategory,
  isIssue,
  type ChatCategory,
} from "@/lib/chatLabels/categories";
import { TEST_CONVERSATION_PREFIXES, type IsTestConversation } from "./filters";
import { formatCount } from "./format";
import { HOME_LABELS } from "./labels";
import { resolvePeriod, type PeriodKey, type Window } from "./period";
import { tbilisiDayKey } from "./tbilisi";

/**
 * Chat labels as the dashboard shows them. The chat-labels job writes one conversation_label row
 * per finished chat (24 h after its last message): a category and flags from the shared contract
 * in lib/chatLabels/categories.ts (imported here, never taxonomy.ts, which pulls in the model code).
 * Three readers share these rules so they can't drift apart:
 * - /conversations: the ?category= filter (one category, or "issues") and the badges, in English;
 * - Home's Chats section: the last 7 Tbilisi days by category, in Georgian;
 * - To-do: chats with an issue in those same 7 days, from the same per-request load.
 *
 * "Issues" is isIssue(): the issue category, or a sale whose customer reported a problem. Home and
 * To-do leave test chats out like the rest of Home (filters.ts); /conversations mirrors every
 * thread, tests included, as it always has.
 *
 * Pure except the cache()d loaders at the bottom, which reach the DB through dynamic imports (the
 * orders.ts pattern), so the pages that only need the filter and the badges stay light.
 */

// --- The window ------------------------------------------------------------------------------

/**
 * Home's "7 დღე": today and the six Tbilisi days before it, up to now. Labels never touch orders,
 * so the window isn't clipped to the tracking start. The Georgian text in labels.ts says "7".
 */
export const CHAT_LABEL_PERIOD: PeriodKey = "7d";

/**
 * The /conversations ?range= a Home count links with, so the list shows what the count counted.
 * Not exact at the edges: that page filters conversation.updatedTime from UTC midnight, the count
 * label.lastMessageAt from Tbilisi midnight (4 hours earlier).
 */
export const CONVERSATIONS_RANGE_DAYS = 7;

export function chatLabelWindow(now: Date): Window {
  return resolvePeriod(CHAT_LABEL_PERIOD, now).unclipped.event.current;
}

// --- /conversations: the filter ----------------------------------------------------------------

export const ISSUES_FILTER = "issues";
export type CategoryFilter = ChatCategory | typeof ISSUES_FILTER;

/** The filter pills, in order: every category, then every chat with an issue. */
export const CATEGORY_FILTERS: readonly CategoryFilter[] = [...CHAT_CATEGORIES, ISSUES_FILTER];

/** ?category= as a filter; anything else (absent, misspelt, repeated junk) means no filter. */
export function parseCategoryFilter(value: string | string[] | undefined): CategoryFilter | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (raw === ISSUES_FILTER) return ISSUES_FILTER;
  return isChatCategory(raw) ? raw : null;
}

/**
 * The Conversation where-clause for a filter, through the label relation, so an unlabeled chat
 * never matches one. "issues" is isIssue() in query form: change the two together.
 */
export function labelWhere(filter: CategoryFilter | null): Prisma.ConversationWhereInput {
  if (filter === null) return {};
  if (filter === ISSUES_FILTER) {
    return { label: { is: { OR: [{ category: "issue" }, { flags: { has: "issue" } }] } } };
  }
  return { label: { is: { category: filter } } };
}

/** "/conversations?category=hot_lead&range=7": the list behind a Home count or a To-do row. */
export function conversationsHref(filter: CategoryFilter): string {
  return `/conversations?${new URLSearchParams({ category: filter, range: String(CONVERSATIONS_RANGE_DAYS) })}`;
}

export const CHAT_ISSUES_HREF = conversationsHref(ISSUES_FILTER);

const ISSUES_FILTER_TEXT = {
  label: "Any issue",
  meaning: "The Issue category, or a sale whose customer reported a problem.",
};

/** A pill's English name and meaning (the categories' come from CATEGORY_TEXT). */
export function filterText(filter: CategoryFilter): { label: string; meaning: string } {
  return filter === ISSUES_FILTER ? ISSUES_FILTER_TEXT : CATEGORY_TEXT[filter];
}

// --- /conversations: the badges ----------------------------------------------------------------

/** components/ui/badge.tsx variants. */
export type LabelTone = "neutral" | "success" | "warning" | "critical" | "accent";

/** Colour by what the owner does next: cash in, booked, follow up, fix a problem; the rest is quiet. */
const CATEGORY_TONE: Record<ChatCategory, LabelTone> = {
  sale_delivered: "success",
  sale_booked: "accent",
  cancelled_lost: "neutral",
  hot_lead: "warning",
  request: "neutral",
  issue: "critical",
  support: "neutral",
  other: "neutral",
};

/** Flags worth a colour: a reported problem, a customer left waiting, our own mistake. */
const FLAG_TONE: Readonly<Record<string, LabelTone>> = { issue: "critical", needsReply: "warning", botMistake: "warning" };

function own<T>(map: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined;
}

export type LabelBadge = { key: string; text: string; tone: LabelTone; title?: string };

/** A category a newer labeler wrote, unknown to this build, shows its key rather than nothing. */
export function categoryBadge(category: string): LabelBadge {
  const key = `category:${category}`;
  if (!isChatCategory(category)) return { key, text: category, tone: "neutral" };
  const { label, meaning } = CATEGORY_TEXT[category];
  return { key, text: label, tone: CATEGORY_TONE[category], title: meaning };
}

export function flagBadge(flag: string): LabelBadge {
  return { key: `flag:${flag}`, text: own<string>(FLAG_TEXT, flag) ?? flag, tone: own(FLAG_TONE, flag) ?? "neutral" };
}

type LabelLike = { category: string; flags: readonly string[] };

/**
 * A list row: the category, plus "Reports a problem" when a sale's customer did, so every row
 * under "Any issue" shows why it is there.
 */
export function listBadges(label: LabelLike): LabelBadge[] {
  const badges = [categoryBadge(label.category)];
  if (label.category !== "issue" && label.flags.includes("issue")) badges.push(flagBadge("issue"));
  return badges;
}

/** The detail page: the category, then every flag once, in the order the job stored them. */
export function detailBadges(label: LabelLike): LabelBadge[] {
  return [categoryBadge(label.category), ...[...new Set(label.flags)].map(flagBadge)];
}

const EN_MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/**
 * "2 Nov 2026": the Tbilisi calendar day, in English for the /conversations pages. Never
 * toLocaleDateString(): the droplet runs on UTC, so an evening label would show the day before.
 */
export function formatTbilisiDay(at: Date): string {
  const [year, month, day] = tbilisiDayKey(at).split("-").map(Number);
  return `${day} ${EN_MONTHS_SHORT[month - 1]} ${year}`;
}

// --- Home and To-do ----------------------------------------------------------------------------

export type ChatLabelRow = { conversationId: string; category: string; flags: readonly string[]; lastMessageAt: Date };

export type ChatLabelSummary = {
  /** Finished chats in the window (their last message), tests left out. */
  total: number;
  byCategory: Record<ChatCategory, number>;
  /** isIssue(): the issue category, or a sale whose customer reported a problem. */
  issues: number;
  /** Of those, chats whose customer was left waiting for our answer (the needsReply flag). */
  issuesAwaitingReply: number;
};

/** Counts by category for the chats whose last message falls in the window. Pure. */
export function summarizeChatLabels(
  rows: readonly ChatLabelRow[],
  window: Window,
  isTestConversation: IsTestConversation,
): ChatLabelSummary {
  const byCategory = Object.fromEntries(CHAT_CATEGORIES.map((category) => [category, 0])) as Record<ChatCategory, number>;
  let total = 0;
  let issues = 0;
  let issuesAwaitingReply = 0;
  const lo = window.gte.getTime();
  const hi = window.lt.getTime();
  for (const row of rows) {
    const t = row.lastMessageAt.getTime();
    if (t < lo || t >= hi || isTestConversation(row.conversationId)) continue;
    // A category this build doesn't know (a newer labeler) has no row to sit in; leaving it out
    // keeps the rows adding up to the total and to the lists they link to.
    if (!isChatCategory(row.category)) continue;
    total += 1;
    byCategory[row.category] += 1;
    if (isIssue(row)) {
      issues += 1;
      if (row.flags.includes("needsReply")) issuesAwaitingReply += 1;
    }
  }
  return { total, byCategory, issues, issuesAwaitingReply };
}

/** What To-do needs: how many chats had an issue, and how many of those still wait for us. */
export type ChatIssues = { count: number; awaitingReply: number };

export function chatIssuesOf(summary: ChatLabelSummary): ChatIssues {
  return { count: summary.issues, awaitingReply: summary.issuesAwaitingReply };
}

export type ChatLabelsHighlight = { key: "issues" | "hot_lead"; text: string; href: string | null };

export type ChatLabelsVM = {
  /** Why there is nothing to show (no label written yet, or none this week); null otherwise. */
  emptyText: string | null;
  /** "ბოლო 7 დღე: 42 დასრულებული ჩატი". */
  summary: string;
  /** The two lines that ask for action: chats with a problem, hot leads without an order. */
  highlights: ChatLabelsHighlight[];
  /** Every category in contract order; sale_delivered (sold) and sale_booked stay apart. */
  stages: StageRow[];
  caption: string;
};

/** Home's Chats view model. `anyLabelEver`: the job has written at least one label. Pure. */
export function buildChatLabelsView(summary: ChatLabelSummary, anyLabelEver: boolean): ChatLabelsVM {
  const t = HOME_LABELS.chats;
  const hotLeads = summary.byCategory.hot_lead;
  return {
    emptyText: summary.total > 0 ? null : anyLabelEver ? t.noChats : t.noLabelsYet,
    summary: t.summary(summary.total),
    highlights: [
      { key: "issues", text: t.issues(summary.issues), href: summary.issues > 0 ? CHAT_ISSUES_HREF : null },
      { key: "hot_lead", text: t.hotLeads(hotLeads), href: hotLeads > 0 ? conversationsHref("hot_lead") : null },
    ],
    // Every category stays listed (an empty one is information); only one with chats links on.
    stages: CHAT_CATEGORIES.map((category) => {
      const count = summary.byCategory[category];
      return {
        key: category,
        label: CATEGORY_KA[category],
        count,
        countText: formatCount(count),
        ...(count > 0 ? { href: conversationsHref(category) } : {}),
      };
    }),
    caption: t.caption,
  };
}

/**
 * Labels whose chat ended in the window at `nowIso` (the request's now, a string so cache() can
 * match it). Test prefixes are dropped in the query; exact test ids in summarizeChatLabels. Tens
 * of rows a week on an indexed column: no memo needed.
 */
export const loadRecentChatLabels = cache(async (nowIso: string): Promise<ChatLabelRow[]> => {
  const { prisma } = await import("@/lib/db");
  const window = chatLabelWindow(new Date(nowIso));
  return prisma.conversationLabel.findMany({
    where: {
      lastMessageAt: { gte: window.gte, lt: window.lt },
      NOT: TEST_CONVERSATION_PREFIXES.map((prefix) => ({ conversationId: { startsWith: prefix } })),
    },
    select: { conversationId: true, category: true, flags: true, lastMessageAt: true },
  });
});

/** The window's summary, shared by Home's Chats section and To-do within one request. */
export const loadChatLabelSummary = cache(async (nowIso: string): Promise<ChatLabelSummary> => {
  const { loadExclusions, isTestConversationFrom } = await import("./orders");
  const [rows, exclusions] = await Promise.all([loadRecentChatLabels(nowIso), loadExclusions()]);
  return summarizeChatLabels(rows, chatLabelWindow(new Date(nowIso)), isTestConversationFrom(exclusions));
});

/** To-do's chat issues: the same numbers Home's Chats section shows. */
export const loadChatIssues = cache(async (nowIso: string): Promise<ChatIssues> => chatIssuesOf(await loadChatLabelSummary(nowIso)));

async function hasAnyLabel(): Promise<boolean> {
  const { prisma } = await import("@/lib/db");
  return (await prisma.conversationLabel.findFirst({ select: { id: true } })) !== null;
}

/**
 * Home's Chats section. Always the last 7 days, whatever the period: a chat is only labeled a day
 * after it goes quiet, so "today" would always be empty. Serializable.
 */
export const loadChatLabelsView = cache(async (): Promise<ChatLabelsVM> => {
  const { requestNow } = await import("./request");
  const summary = await loadChatLabelSummary(requestNow().toISOString());
  // Only an empty week needs to know whether the job has labeled anything at all.
  const anyLabelEver = summary.total > 0 || (await hasAnyLabel());
  return buildChatLabelsView(summary, anyLabelEver);
});
