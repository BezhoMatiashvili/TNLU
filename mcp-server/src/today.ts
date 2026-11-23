import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { prisma } from "../../src/lib/db";
import { graphRequest } from "../../src/lib/meta/client";
import {
  accountAdsRecent,
  loadCampaignScope,
  readAccountAds,
  summarizeInsight,
  tnluCampaignSet,
  type AccountAd,
  type CampaignScope,
} from "../../src/lib/meta/adsManage";
import { CHAT_CATEGORIES, isIssue } from "../../src/lib/chatLabels/categories";
import { loadAdDaily, type AdDaily } from "../../src/lib/dashboard/ads";
import type { IsTest, IsTestConversation } from "../../src/lib/dashboard/filters";
import { formatTime } from "../../src/lib/dashboard/format";
import {
  cashIn,
  inWindow,
  isTestConversationFrom,
  isTestFrom,
  loadExclusions,
  sumGel,
  toDashOrder,
  type DashOrder,
  type OrderRow,
} from "../../src/lib/dashboard/orders";
import { cashDateOf, type OrderOutcome } from "../../src/lib/dashboard/outcome";
import { DAY_MS, addDaysToKey, dayStartFromKey, isDayKey, tbilisiDayKey } from "../../src/lib/dashboard/tbilisi";
import { getStock, getSyncStatus, tbilisiStamp } from "./reads.js";
import { errorResult, textResult } from "./result.js";

/**
 * get_today: the owner's "did we sell a camera today?" in one call. Before it, Claude had
 * to stitch list_orders (no date filter, UTC createdAt), get_sales_summary (rolling days on the
 * server's clock, test orders counted), nothing at all for new chats, and DB ad spend that then
 * stopped at yesterday. This reads one Tbilisi calendar day the way Home does — the same order classifier, the
 * same test exclusions, the same cash date — and adds Meta's own live spend for that day.
 *
 * Shape: the DB reads are focused Prisma queries (Home's loaders each load the whole Home dataset);
 * everything they return is shaped by the pure functions below, which the tests drive directly. The
 * Meta reads sit behind MetaReads so tests and offline checks never reach Meta, and any Meta failure
 * degrades to the synced copy instead of failing the tool.
 */

// --- The day ---------------------------------------------------------------------------------------

export type DayWindow = {
  /** The Tbilisi calendar day asked about, "YYYY-MM-DD". */
  day: string;
  todayKey: string;
  isToday: boolean;
  /** Tbilisi midnight opening the day, and the one closing it. */
  gte: Date;
  lt: Date;
  /**
   * What "waiting for an answer" and "the last 7 days" are measured from: now for today, the day's
   * end for a past day — so a past day shows what was left open that evening, not today's state.
   */
  asOf: Date;
};

/** "today" (also when empty), "yesterday" or a Tbilisi day YYYY-MM-DD, never in the future. */
export function resolveDay(date: string | undefined, now: Date): DayWindow {
  const todayKey = tbilisiDayKey(now);
  const text = (date ?? "").trim().toLowerCase();
  const day = text === "" || text === "today" ? todayKey : text === "yesterday" ? addDaysToKey(todayKey, -1) : text;
  if (!isDayKey(day)) {
    throw new Error(`date must be "today", "yesterday" or a Tbilisi calendar day YYYY-MM-DD, got ${JSON.stringify(date)}.`);
  }
  if (day > todayKey) throw new Error(`${day} hasn't happened yet: today in Tbilisi is ${todayKey}.`);
  const gte = dayStartFromKey(day);
  const lt = dayStartFromKey(addDaysToKey(day, 1));
  const isToday = day === todayKey;
  return { day, todayKey, isToday, gte, lt, asOf: isToday ? now : lt };
}

// --- Orders ----------------------------------------------------------------------------------------

/** Home's order row plus each line's product name, which the reply shows. */
export type TodayOrderRow = Omit<OrderRow, "items"> & {
  items: (OrderRow["items"][number] & { product: { name: string } })[];
};

/**
 * Contact details are selected only because toDashOrder turns them into the missing-details flags,
 * exactly as Home's loader does; no name, phone or address leaves this file.
 */
const ORDER_SELECT = {
  id: true,
  orderNumber: true,
  conversationId: true,
  channel: true,
  source: true,
  status: true,
  customerName: true,
  customerPhone: true,
  deliveryAddress: true,
  totalGel: true,
  createdAt: true,
  updatedAt: true,
  deliveredAt: true,
  cancelledAt: true,
  items: {
    select: { productId: true, quantity: true, unitPriceGel: true, bundleContents: true, product: { select: { name: true } } },
  },
} as const;

type OrderGroup = "booked" | "delivered" | "cancelled" | "lost";

/** The owner's words: a pending order is booked, never sold. Recovered rows are superseded duplicates. */
const GROUP_OF: Partial<Record<OrderOutcome, OrderGroup>> = {
  pending: "booked",
  delivered: "delivered",
  cancelled: "cancelled",
  lost: "lost",
};

const ORDERS_NOTE =
  "booked = pending: the customer committed, no cash yet — never call it sold. delivered = sold (the courier " +
  "collected the cash). booked/delivered/cancelled/lost are the orders CREATED that day by their status now; " +
  "deliveredThatDay are the day's sales (delivered that day, whenever booked). lost = wanted an out-of-stock product. " +
  "Offers (camera + card kits) count as their own product.";

type OrderBrief = {
  orderNumber: number;
  status: string;
  items: string[];
  totalGel: number;
  source: string;
  createdAt: string;
  conversationId: string | null;
  missing?: string[];
};

/** The day's orders. Pure: rows from the loader, Home's test predicate, the day's bounds. */
export function summarizeDayOrders(rows: readonly TodayOrderRow[], window: { gte: Date; lt: Date }, isTest: IsTest) {
  const linesOf = new Map(rows.map((row) => [row.id, row.items.map((item) => ({ name: item.product.name, quantity: item.quantity }))]));
  const items = (order: DashOrder) => (linesOf.get(order.id) ?? []).map((line) => `${line.name} x${line.quantity}`);
  const orders = rows.map((row) => toDashOrder(row, isTest));
  // Both lists read as the day went: bookings by creation, sales by delivery.
  const created = orders
    .filter((order) => inWindow(order.createdAt, window))
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const sold = cashIn(orders, window).sort((a, b) => cashDateOf(a).at.getTime() - cashDateOf(b).at.getTime());

  const groups: Record<OrderGroup, OrderBrief[]> = { booked: [], delivered: [], cancelled: [], lost: [] };
  const bookedOrders: DashOrder[] = [];
  let recovered = 0;
  for (const order of created) {
    const group = GROUP_OF[order.outcome];
    if (order.outcome === "recovered") recovered += 1;
    if (!group) continue;
    if (group === "booked") bookedOrders.push(order);
    groups[group].push({
      orderNumber: order.orderNumber,
      status: order.status,
      items: items(order),
      totalGel: order.totalGel,
      source: order.source,
      createdAt: formatTime(order.createdAt),
      conversationId: order.conversationId,
      // A booked order without a phone or address can't be handed to the courier yet.
      ...(group === "booked" && order.missing.length > 0 ? { missing: order.missing } : {}),
    });
  }

  const units: Record<string, { booked: number; delivered: number }> = {};
  const addUnits = (order: DashOrder, kind: "booked" | "delivered") => {
    for (const line of linesOf.get(order.id) ?? []) {
      units[line.name] ??= { booked: 0, delivered: 0 };
      units[line.name][kind] += line.quantity;
    }
  };
  for (const order of bookedOrders) addUnits(order, "booked");
  for (const order of sold) addUnits(order, "delivered");

  // Rows the classifier left out (analysis backfill, tests) that touch this day, so a missing
  // order is explained instead of looking lost.
  const excluded: Record<string, number> = {};
  for (const order of orders) {
    if (!order.reason) continue;
    if (inWindow(order.createdAt, window) || inWindow(order.deliveredAt, window)) {
      excluded[order.reason] = (excluded[order.reason] ?? 0) + 1;
    }
  }

  return {
    note: ORDERS_NOTE,
    counts: {
      booked: groups.booked.length,
      delivered: groups.delivered.length,
      cancelled: groups.cancelled.length,
      lost: groups.lost.length,
      deliveredThatDay: sold.length,
    },
    bookedGel: sumGel(bookedOrders),
    deliveredThatDayGel: sumGel(sold),
    ...groups,
    deliveredThatDay: sold.map((order) => {
      const cash = cashDateOf(order);
      return {
        orderNumber: order.orderNumber,
        items: items(order),
        totalGel: order.totalGel,
        source: order.source,
        deliveredAt: formatTime(cash.at),
        bookedOn: tbilisiDayKey(order.createdAt),
        // Older delivered orders carry no deliveredAt; Home dates them by their last update.
        ...(cash.fromUpdatedAt ? { deliveredAtFromLastUpdate: true } : {}),
      };
    }),
    unitsByProduct: units,
    ...(recovered > 0 ? { recoveredDuplicates: recovered } : {}),
    ...(Object.keys(excluded).length > 0 ? { excluded } : {}),
  };
}

// --- Chats -----------------------------------------------------------------------------------------

/** A customer message older than this with no answer after it is a chat waiting for us. */
export const WAITING_AFTER_MS = 15 * 60_000;
/** Meta lets the Page answer only within 24 h of the customer's last message. */
export const REPLY_WINDOW_MS = 24 * 3_600_000;
const MAX_WAITING_SHOWN = 10;

type MessageLite = { conversationId: string; senderType: string; createdTime: Date };

/**
 * Chats whose newest message before `asOf` is the customer's, sent more than 15 min and at most 24 h before `asOf`:
 * nobody (bot or human) has answered and the Page still may. Oldest first — the one whose 24-hour
 * window closes soonest. `messages` are the last 24 hours' messages (any sender). Pure.
 */
export function waitingChats(messages: readonly MessageLite[], asOf: Date, isTestConversation: IsTestConversation) {
  const end = asOf.getTime();
  const newest = new Map<string, { customer: boolean; at: Date }>();
  for (const message of messages) {
    const t = message.createdTime.getTime();
    if (t >= end || t < end - REPLY_WINDOW_MS) continue;
    const customer = message.senderType === "customer";
    const seen = newest.get(message.conversationId);
    // On a tie the answer wins: a reply stamped the same millisecond is still a reply.
    if (!seen || t > seen.at.getTime() || (t === seen.at.getTime() && !customer)) {
      newest.set(message.conversationId, { customer, at: message.createdTime });
    }
  }
  return [...newest]
    .filter(([id, last]) => last.customer && last.at.getTime() < end - WAITING_AFTER_MS && !isTestConversation(id))
    .map(([conversationId, last]) => ({ conversationId, lastCustomerAt: last.at }))
    .sort((a, b) => a.lastCustomerAt.getTime() - b.lastCustomerAt.getTime());
}

/** bot_reply_attempt rows of the day: one per customer message (or comment) the bot handled. Pure. */
export function tallyBotReplies(
  groups: readonly { channel: string; status: string; conversationId: string | null; count: number }[],
  isTestConversation: IsTestConversation,
) {
  let sent = 0;
  const sentByChannel: Record<string, number> = {};
  const notSent: Record<string, number> = {};
  for (const group of groups) {
    if (isTestConversation(group.conversationId)) continue;
    if (group.status === "sent") {
      sent += group.count;
      sentByChannel[group.channel] = (sentByChannel[group.channel] ?? 0) + group.count;
    } else {
      notSent[group.status] = (notSent[group.status] ?? 0) + group.count;
    }
  }
  return { sent, sentByChannel, ...(Object.keys(notSent).length > 0 ? { notSent } : {}) };
}

type ChatInputs = {
  /** Conversations whose first customer message ever falls in the day. */
  firstMessages: readonly { conversationId: string }[];
  customerMessages: readonly { conversationId: string; count: number }[];
  botAttempts: readonly { channel: string; status: string; conversationId: string | null; count: number }[];
  /** Every message of the 24 hours before asOf. */
  recentMessages: readonly MessageLite[];
  conversations: ReadonlyMap<string, { name: string | null; platform: string; botEnabled: boolean }>;
};

const CHATS_NOTE =
  "newChats: the customer's first message ever was that day. botReplies counts customer messages the bot answered " +
  "(a burst answered in one reply counts each message). botReplies.notSent.owner_answered is not a failure: the owner " +
  "replied to those messages in the chat first, so the bot stayed quiet on purpose. waitingForUs: the customer wrote " +
  "last, 15 min to 24 h before asOf, and nobody answered yet (Meta lets the Page reply for 24 h).";

/** The day's chat figures. Pure. */
export function summarizeChats(input: ChatInputs, window: DayWindow, isTestConversation: IsTestConversation) {
  const newChats = input.firstMessages.filter((row) => !isTestConversation(row.conversationId));
  const byPlatform: Record<string, number> = {};
  for (const row of newChats) {
    const platform = input.conversations.get(row.conversationId)?.platform ?? "unknown";
    byPlatform[platform] = (byPlatform[platform] ?? 0) + 1;
  }
  const active = input.customerMessages.filter((row) => !isTestConversation(row.conversationId));
  const waiting = waitingChats(input.recentMessages, window.asOf, isTestConversation);
  return {
    note: CHATS_NOTE,
    newChats: newChats.length,
    newChatsByPlatform: byPlatform,
    chatsWithCustomerMessages: active.length,
    customerMessages: active.reduce((sum, row) => sum + row.count, 0),
    botReplies: tallyBotReplies(input.botAttempts, isTestConversation),
    waitingForUs: {
      asOf: tbilisiStamp(window.asOf),
      count: waiting.length,
      chats: waiting.slice(0, MAX_WAITING_SHOWN).map((chat) => {
        const conversation = input.conversations.get(chat.conversationId);
        return {
          name: conversation?.name ?? null,
          conversationId: chat.conversationId,
          lastCustomerMessageAt: tbilisiStamp(chat.lastCustomerAt),
          waitingMinutes: Math.round((window.asOf.getTime() - chat.lastCustomerAt.getTime()) / 60_000),
          botOn: conversation?.botEnabled ?? false,
          ...(conversation && conversation.platform !== "facebook" ? { platform: conversation.platform } : {}),
        };
      }),
    },
  };
}

// --- Chat labels -----------------------------------------------------------------------------------

/** How far back open issues and hot leads reach, from asOf. */
export const RECENT_LABELS_MS = 7 * DAY_MS;
const MAX_LABELED_SHOWN = 8;

export type LabelLite = {
  conversationId: string;
  category: string;
  flags: string[];
  lastMessageAt: Date;
  participantName: string | null;
};

const LABELS_NOTE =
  "A chat is labeled about 24 h after its last message, so today's chats appear here tomorrow. byCategory: chats whose " +
  "last message was that day. openIssues (category issue or the issue flag) and hotLeads (wanted to buy, no order " +
  "saved) are from the 7 days before asOf, newest first.";

/** Label counts for the day and the recent issues and hot leads. Pure. */
export function summarizeLabels(rows: readonly LabelLite[], window: DayWindow, isTestConversation: IsTestConversation) {
  const real = rows.filter((row) => !isTestConversation(row.conversationId));
  const inDay = real.filter((row) => inWindow(row.lastMessageAt, window));
  const counts = new Map<string, number>();
  for (const row of inDay) counts.set(row.category, (counts.get(row.category) ?? 0) + 1);
  // The contract's order (sales first); a category it doesn't know yet goes last rather than vanishing.
  const rank = (category: string) => {
    const i = (CHAT_CATEGORIES as readonly string[]).indexOf(category);
    return i < 0 ? CHAT_CATEGORIES.length : i;
  };
  const byCategory = Object.fromEntries([...counts].sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b)));

  const recent = real
    .filter((row) => inWindow(row.lastMessageAt, { gte: new Date(window.asOf.getTime() - RECENT_LABELS_MS), lt: window.asOf }))
    .sort((a, b) => b.lastMessageAt.getTime() - a.lastMessageAt.getTime());
  const brief = (row: LabelLite) => ({
    name: row.participantName,
    conversationId: row.conversationId,
    lastMessageAt: tbilisiStamp(row.lastMessageAt),
    flags: row.flags,
  });
  const issues = recent.filter((row) => isIssue(row));
  const hotLeads = recent.filter((row) => row.category === "hot_lead");
  return {
    note: LABELS_NOTE,
    labeledChatsThatDay: inDay.length,
    byCategory,
    openIssues: { count: issues.length, chats: issues.slice(0, MAX_LABELED_SHOWN).map(brief) },
    hotLeads: { count: hotLeads.length, chats: hotLeads.slice(0, MAX_LABELED_SHOWN).map(brief) },
  };
}

// --- Ads -------------------------------------------------------------------------------------------

/** Meta's own numbers for one TNLU campaign on one ad-account day. */
export type CampaignDay = { campaignId: string; name: string | null; spendUsd: number; impressions: number; chats: number };

/**
 * The live Meta reads get_today makes. Injected, so tests and offline checks never reach Meta.
 * A call makes at most one /ads read: today's is fresh (it says what delivers), a past day's comes
 * from a read up to 5 minutes old. With insights and billing that is 3 Graph calls (one more per 200
 * ads past the first 200), on the dev-tier ad-account quota the owner's pause and budget writes need.
 */
export type MetaReads = {
  /** Campaign-level insights for one ad-account day (time_range since = until = day), every business in the account. */
  campaignInsights(day: string): Promise<CampaignDay[]>;
  /** Every ad in the dedicated account, read live now (archived ones too): status, campaign, story. */
  accountAds(): Promise<AccountAd[]>;
  /** Each ad's campaign and "{pageId}_{postId}" story, from a live read at most 5 minutes old. */
  adStories(): Promise<{ campaignId: string; story: string | null }[]>;
  /** The dedicated ad account's billing fields, as Meta returns them. */
  billing(): Promise<RawBilling>;
};

export type RawBilling = {
  balance?: string | number;
  amount_spent?: string | number;
  currency?: string;
  funding_source_details?: { display_string?: string };
};

/** The synced side of TNLU scope: the owner's overrides, the synced ads and TNLU's Page. */
export type ScopeInputs = CampaignScope;

/** TNLU's campaigns: get_live_ad_results' own rule (adsManage.ts tnluCampaignSet), so the two agree. */
export const tnluCampaignIds = tnluCampaignSet;

/** Out of the counts: Ads Manager has put these away (get_delivery_status doesn't list them either). */
const PUT_AWAY = new Set(["ARCHIVED", "DELETED"]);

/**
 * Which ads are delivering right now, by get_delivery_status' per-ad rule (delivery.ts
 * liveScopeResolver), so the two tools agree: the campaign's manualOverride first, else the Page
 * the ad's story runs for; an ad without a story is unattributed, not TNLU's. Pure.
 */
export function deliveringFromAds(ads: readonly AccountAd[], scope: ScopeInputs) {
  const isTnlu = (ad: AccountAd) => {
    const owner = scope.overrides.get(ad.campaignId);
    if (owner === true || owner === false) return owner;
    return Boolean(ad.story && scope.pageId && ad.story.split("_")[0] === scope.pageId);
  };
  const tnlu = ads.filter((ad) => isTnlu(ad) && !PUT_AWAY.has(ad.effectiveStatus));
  const delivering = tnlu.filter((ad) => ad.effectiveStatus === "ACTIVE");
  const switchedOn = tnlu.filter((ad) => ad.status === "ACTIVE");
  const heldBack = switchedOn.length - switchedOn.filter((ad) => ad.effectiveStatus === "ACTIVE").length;
  return {
    summary:
      `TNLU: ${delivering.length} of ${tnlu.length} ads are delivering right now; ${switchedOn.length} are switched on ` +
      "(toggle ON in Ads Manager)" +
      (heldBack > 0 ? `, ${heldBack} of them held back (paused campaign or ad set, review, billing): get_delivery_status says why.` : "."),
    delivering: delivering.map(({ id, name }) => ({ id, name })),
  };
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const costPerChat = (spend: number, chats: number) => (chats > 0 ? round2(spend / chats) : null);

/** TNLU's campaigns of the day with their total; everyone else's spend as one reconciling number. Pure. */
export function summarizeCampaignDays(rows: readonly CampaignDay[], isTnlu: (campaignId: string) => boolean) {
  const tnlu = rows.filter((row) => isTnlu(row.campaignId)).sort((a, b) => b.spendUsd - a.spendUsd);
  const spend = round2(tnlu.reduce((sum, row) => sum + row.spendUsd, 0));
  const chats = tnlu.reduce((sum, row) => sum + row.chats, 0);
  const others = round2(rows.filter((row) => !isTnlu(row.campaignId)).reduce((sum, row) => sum + row.spendUsd, 0));
  return {
    spendUsd: spend,
    impressions: tnlu.reduce((sum, row) => sum + row.impressions, 0),
    chats,
    costPerChatUsd: costPerChat(spend, chats),
    campaigns: tnlu.map((row) => ({ ...row, spendUsd: round2(row.spendUsd), costPerChatUsd: costPerChat(row.spendUsd, row.chats) })),
    ...(others > 0 ? { otherBusinessesSpendUsd: others } : {}),
  };
}

/** Meta keeps billing per ad account, and this account is shared: never read these as TNLU's own spend. */
const BILLING_SCOPE = "whole shared ad account";

const BILLING_NOTE =
  "Both amounts are for the WHOLE ad account, which other businesses share — not TNLU's alone (TNLU's own spend is " +
  "spendUsd above; get_ad_performance for longer windows). unbilledDueUsd is Meta's balance: spend not charged to the " +
  "card yet — NOT money left to spend. amountSpentUsd is the account's spend to date (since its spending limit was " +
  "last reset). Prepaid funds, if any, are only visible on Meta's Billing page (Ads Manager → Billing & payments).";

/** Meta's billing fields in the owner's terms. balance and amount_spent are cents (minor units). Pure. */
export function summarizeBilling(raw: RawBilling) {
  const cents = (value: string | number | undefined) => {
    const n = value === undefined || value === "" ? NaN : Number(value);
    return Number.isFinite(n) ? round2(n / 100) : null;
  };
  return {
    scope: BILLING_SCOPE,
    currency: raw.currency ?? null,
    unbilledDueUsd: cents(raw.balance),
    amountSpentUsd: cents(raw.amount_spent),
    fundingSource: raw.funding_source_details?.display_string ?? null,
    note: BILLING_NOTE,
    ...(raw.currency && raw.currency !== "USD" ? { warning: `The account bills in ${raw.currency}: the *Usd amounts are ${raw.currency}.` } : {}),
  };
}

/** The synced spend for one day (Home's own query and TNLU rule), for when Meta can't be read. Pure. */
export function summarizeDbDay(ads: AdDaily, names: ReadonlyMap<string, string>) {
  const byCampaign = new Map<string, CampaignDay>();
  for (const row of ads.rows) {
    if (row.scope !== "tnlu") continue;
    const entry = byCampaign.get(row.campaignId) ?? {
      campaignId: row.campaignId,
      name: names.get(row.campaignId) ?? null,
      spendUsd: 0,
      impressions: 0,
      chats: 0,
    };
    entry.spendUsd += row.spend;
    entry.impressions += row.impressions;
    entry.chats += row.metaChats;
    byCampaign.set(row.campaignId, entry);
  }
  const summary = summarizeCampaignDays([...byCampaign.values()], () => true);
  return ads.pageIdMissing
    ? { ...summary, warning: "META_PAGE_ID is not set: TNLU's spend can't be told apart, so it is unknown, not 0." }
    : summary;
}

/** Long enough for Meta on a slow day, short enough that the reply still arrives with the DB figures. */
export const META_TIMEOUT_MS = 20_000;

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}: Meta did not answer within ${Math.round(ms / 1000)} s.`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Runs a read so that a synchronous throw becomes a rejection like any other failure. */
function attempt<T>(read: () => Promise<T>): Promise<T> {
  return Promise.resolve().then(read);
}

/** An error as text for the reply, with any access token a URL might carry masked. */
export function errorText(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(/access_token=[^&\s"']+/gi, "access_token=***");
}

const LIVE_SOURCE = "live Meta insights for that day (the ad account's day is the Tbilisi day); spend in US dollars";
const DB_SOURCE =
  "ad_insight_daily, the synced copy of Meta's daily results (the ads sync re-reads the last 30 days, today included, about every 15 min)";
const DB_TODAY_SO_FAR =
  "Today so far from the synced copy, NOT live: as of the last ads sync (asOf = when it started; freshness.ads says how " +
  "old it is, normally under ~15 min). Say so, and that today's spend is still rising.";
const DB_NOT_SYNCED_TODAY =
  "No ads sync has read today yet (see freshness.ads), so today's spend is unknown until Meta answers (call get_today " +
  "again, or get_live_ad_results) — it is not 0.";

export type AdsDeps = {
  /** null: skip Meta (offline checks). */
  meta: MetaReads | null;
  scopeInputs: () => Promise<ScopeInputs>;
  dbDay: (day: string) => Promise<ReturnType<typeof summarizeDbDay>>;
  /** When the newest successful ads sync started, or null: whether the synced copy has read today yet. */
  lastAdsSyncStart: () => Promise<Date | null>;
  timeoutMs?: number;
};

/**
 * Live spend for the day per TNLU campaign, what is delivering now (today only) and the account's
 * billing. A failed or slow Meta read never fails get_today: spend falls back to the synced copy
 * (live:false, error, fromDb), and billing or delivery carry their own error.
 */
export async function buildAdsSection(window: DayWindow, deps: AdsDeps) {
  const fromDb = async () => {
    if (!window.isToday) return { source: DB_SOURCE, ...(await deps.dbDay(window.day)) };
    // A sync fixes its "today" when it starts, so one that started before Tbilisi midnight never read
    // today: no rows then would read as $0, which it isn't.
    const syncStarted = await deps.lastAdsSyncStart();
    if (!syncStarted || syncStarted.getTime() < window.gte.getTime()) {
      return { source: DB_SOURCE, spendUsd: null, note: DB_NOT_SYNCED_TODAY };
    }
    return { source: DB_SOURCE, partial: true, asOf: tbilisiStamp(syncStarted), ...(await deps.dbDay(window.day)), note: DB_TODAY_SO_FAR };
  };
  if (!deps.meta) return { live: false, skipped: true, error: "Live Meta reads were skipped.", fromDb: await fromDb() };

  const meta = deps.meta;
  const ms = deps.timeoutMs ?? META_TIMEOUT_MS;
  // One /ads read per call. Today's is fresh: what delivers can't come from a memo, and the same read
  // tells whose campaign is whose. A past day only needs the latter, from a read up to 5 min old.
  const adsNow = window.isToday ? attempt(() => meta.accountAds()) : null;
  const stories = adsNow
    ? adsNow.then((ads) => ads.map(({ campaignId, story }) => ({ campaignId, story })))
    : attempt(() => meta.adStories());
  const scope = attempt(deps.scopeInputs);
  const [spend, delivering, billing] = await Promise.allSettled([
    withTimeout(
      Promise.all([attempt(() => meta.campaignInsights(window.day)), stories, scope]).then(([rows, adStories, scopeInputs]) => {
        const tnlu = tnluCampaignIds(adStories, scopeInputs);
        return summarizeCampaignDays(rows, (id) => tnlu.has(id));
      }),
      ms,
      "insights",
    ),
    adsNow
      ? withTimeout(
          Promise.all([adsNow, scope]).then(([ads, scopeInputs]) => deliveringFromAds(ads, scopeInputs)),
          ms,
          "delivery status",
        )
      : Promise.resolve(null),
    withTimeout(attempt(() => meta.billing()), ms, "billing"),
  ]);

  const extras = {
    ...(delivering.status === "rejected"
      ? { deliveringNow: { error: errorText(delivering.reason) } }
      : delivering.value
        ? { deliveringNow: delivering.value }
        : {}),
    billing: billing.status === "fulfilled" ? summarizeBilling(billing.value) : { error: errorText(billing.reason) },
  };
  if (spend.status === "rejected") {
    return { live: false, error: errorText(spend.reason), fromDb: await fromDb(), ...extras };
  }
  return { live: true, source: LIVE_SOURCE, ...spend.value, ...extras };
}

function dedicatedAccount(): string {
  const id = process.env.META_DEDICATED_AD_ACCOUNT_ID?.trim();
  if (!id) throw new Error("META_DEDICATED_AD_ACCOUNT_ID is not set.");
  return id.startsWith("act_") ? id : `act_${id}`;
}

type InsightRow = Parameters<typeof summarizeInsight>[0];

/** The real Meta reads. Read-only Graph GETs; nothing here writes. */
export const liveMeta: MetaReads = {
  async campaignInsights(day) {
    const page = await graphRequest<{ data: InsightRow[] }>(`${dedicatedAccount()}/insights`, {
      params: {
        level: "campaign",
        time_range: JSON.stringify({ since: day, until: day }),
        fields: "campaign_id,campaign_name,spend,impressions,clicks,actions",
        limit: 500,
      },
    });
    return page.data.map((row) => {
      const summary = summarizeInsight(row);
      return {
        campaignId: String(row.campaign_id ?? ""),
        name: typeof row.campaign_name === "string" ? row.campaign_name : null,
        spendUsd: summary.spendUsd,
        impressions: summary.impressions,
        chats: summary.chats,
      };
    });
  },
  // Paged (archived ads included) and shared with get_live_ad_results through adsManage's memo.
  async accountAds() {
    return (await readAccountAds()).ads;
  },
  async adStories() {
    return (await accountAdsRecent()).ads.map(({ campaignId, story }) => ({ campaignId, story }));
  },
  async billing() {
    return graphRequest<RawBilling>(dedicatedAccount(), {
      params: { fields: "balance,amount_spent,currency,funding_source_details" },
    });
  },
};

async function loadLastAdsSyncStart(): Promise<Date | null> {
  const run = await prisma.syncRun.findFirst({
    where: { syncType: "ads", status: "success" },
    orderBy: { startedAt: "desc" },
    select: { startedAt: true },
  });
  return run?.startedAt ?? null;
}

async function loadDbDay(day: string) {
  const ads = await loadAdDaily(day, addDaysToKey(day, 1));
  const ids = [...new Set(ads.rows.map((row) => row.campaignId))];
  const campaigns = ids.length
    ? await prisma.campaign.findMany({ where: { campaignId: { in: ids } }, select: { campaignId: true, name: true } })
    : [];
  return summarizeDbDay(ads, new Map(campaigns.map((c) => [c.campaignId, c.name])));
}

// --- Stock and freshness ---------------------------------------------------------------------------

/** At or below this many on the shelf a product is worth a mention. */
export const LOW_STOCK_MAX = 2;

/** Active products running low. Offers count in complete sets their items make (getStock). Pure. */
export function lowStock(products: readonly { sku: string; name: string; stockQty: number; isActive: boolean; kind: string }[]) {
  return products
    .filter((product) => product.isActive && product.stockQty <= LOW_STOCK_MAX)
    .sort((a, b) => a.stockQty - b.stockQty || a.name.localeCompare(b.name))
    .map((product) => ({
      name: product.name,
      sku: product.sku,
      stockQty: product.stockQty,
      ...(product.stockQty <= 0 ? { outOfStock: true } : {}),
      ...(product.kind === "offer" ? { offer: true } : {}),
    }));
}

/** When each sync last landed data, on the Tbilisi clock. Pure. */
export function freshnessOf(
  runs: readonly { syncType: string; status: string; lastSuccessAt: Date | null; ageMinutes: { sinceLastSuccess: number | null } }[],
) {
  return Object.fromEntries(
    runs.map((run) => [
      run.syncType,
      {
        lastSuccess: run.lastSuccessAt ? tbilisiStamp(run.lastSuccessAt) : null,
        ageMinutes: run.ageMinutes.sinceLastSuccess,
        ...(run.status !== "success" ? { newestRun: run.status } : {}),
      },
    ]),
  );
}

// --- The whole day ---------------------------------------------------------------------------------

export type TodayDeps = {
  now?: Date;
  /** Live Meta reads (default: the real ones); null skips them, a fake replaces them in tests. */
  meta?: MetaReads | null;
  metaTimeoutMs?: number;
};

const RULES =
  "Tbilisi time. Sold = delivered (cash collected): orders.deliveredThatDay are the day's sales. A pending order is " +
  "booked, never sold. Test orders and chats are left out, as on Home.";

export async function getToday(input: { date?: string } = {}, deps: TodayDeps = {}) {
  const now = deps.now ?? new Date();
  const window = resolveDay(input.date, now);
  const between = { gte: window.gte, lt: window.lt };

  // Started first so Meta's round trips overlap the DB reads. Marked handled at once: if a DB read
  // below fails first, a later rejection here must not surface as an unhandled one (it would end the
  // stdio server); it is still awaited, and so still reported, on the normal path.
  const adsSection = buildAdsSection(window, {
    meta: deps.meta === undefined ? liveMeta : deps.meta,
    scopeInputs: loadCampaignScope,
    dbDay: loadDbDay,
    lastAdsSyncStart: loadLastAdsSyncStart,
    timeoutMs: deps.metaTimeoutMs,
  });
  adsSection.catch(() => undefined);
  const [orderRows, exclusions, firstMessages, customerMessages, botAttempts, recentMessages, labelRows, products, syncRuns] =
    await Promise.all([
      prisma.order.findMany({
        where: {
          OR: [
            { createdAt: between },
            { deliveredAt: between },
            // A delivered order without deliveredAt is dated by updatedAt, as on Home (cashDateOf).
            { status: "delivered", deliveredAt: null, updatedAt: between },
          ],
        },
        orderBy: { createdAt: "asc" },
        select: ORDER_SELECT,
      }),
      loadExclusions(),
      // The chat's first customer message ever falls in the day: a new chat. No horizon, unlike Home's memo.
      prisma.message.groupBy({
        by: ["conversationId"],
        where: { senderType: "customer", createdTime: { lt: window.lt } },
        having: { createdTime: { _min: { gte: window.gte } } },
      }),
      prisma.message.groupBy({
        by: ["conversationId"],
        where: { senderType: "customer", createdTime: between },
        _count: { _all: true },
      }),
      prisma.botReplyAttempt.groupBy({
        by: ["channel", "status", "conversationId"],
        where: { createdAt: between },
        _count: { _all: true },
      }),
      prisma.message.findMany({
        where: { createdTime: { gte: new Date(window.asOf.getTime() - REPLY_WINDOW_MS), lt: window.asOf } },
        select: { conversationId: true, senderType: true, createdTime: true },
      }),
      prisma.conversationLabel.findMany({
        where: {
          OR: [
            { lastMessageAt: between },
            {
              lastMessageAt: { gte: new Date(window.asOf.getTime() - RECENT_LABELS_MS), lt: window.asOf },
              OR: [{ category: { in: ["issue", "hot_lead"] } }, { flags: { has: "issue" } }],
            },
          ],
        },
        select: {
          conversationId: true,
          category: true,
          flags: true,
          lastMessageAt: true,
          conversation: { select: { participantName: true } },
        },
      }),
      getStock(),
      getSyncStatus(now),
    ]);

  const isTestConversation = isTestConversationFrom(exclusions);
  const waitingIds = waitingChats(recentMessages, window.asOf, isTestConversation)
    .slice(0, MAX_WAITING_SHOWN)
    .map((chat) => chat.conversationId);
  const lookupIds = [...new Set([...firstMessages.map((row) => row.conversationId), ...waitingIds])];
  const conversations = lookupIds.length
    ? await prisma.conversation.findMany({
        where: { conversationId: { in: lookupIds } },
        select: { conversationId: true, participantName: true, platform: true, botEnabled: true },
      })
    : [];

  return {
    day: window.day,
    isToday: window.isToday,
    tbilisiNow: tbilisiStamp(now),
    range: { gte: window.gte.toISOString(), lt: window.lt.toISOString() },
    rules: RULES,
    orders: summarizeDayOrders(orderRows, between, isTestFrom(exclusions)),
    chats: summarizeChats(
      {
        firstMessages,
        customerMessages: customerMessages.map((row) => ({ conversationId: row.conversationId, count: row._count._all })),
        botAttempts: botAttempts.map((row) => ({
          channel: row.channel,
          status: row.status,
          conversationId: row.conversationId,
          count: row._count._all,
        })),
        recentMessages,
        conversations: new Map(
          conversations.map((c) => [c.conversationId, { name: c.participantName, platform: c.platform, botEnabled: c.botEnabled }]),
        ),
      },
      window,
      isTestConversation,
    ),
    labels: summarizeLabels(
      labelRows.map(({ conversation, ...row }) => ({ ...row, participantName: conversation.participantName })),
      window,
      isTestConversation,
    ),
    ads: await adsSection,
    stock: { asOf: "now", low: lowStock(products) },
    freshness: freshnessOf(syncRuns),
  };
}

export function registerTodayTools(server: McpServer): void {
  server.registerTool(
    "get_today",
    {
      description:
        "Use this FIRST for any today / now / yesterday / \"did we sell?\" / \"how are we doing?\" question. One call " +
        "returns a Tbilisi calendar day: orders (booked, delivered, cancelled, lost, and deliveredThatDay = the day's " +
        "sales), units by product, new chats, customer messages, bot replies, chats waiting for our answer, chat " +
        "labels with open issues and hot leads, live TNLU ad spend and chats from Meta, what is delivering now, the " +
        "shared ad account's billing (the whole account, not TNLU's alone), low stock and how fresh each sync is. All " +
        "days and HH:MM times are Tbilisi time. Sold = delivered (cash collected); a pending order is booked, never " +
        "sold. Test orders and chats are left out, as on Home.",
      inputSchema: {
        date: z
          .string()
          .optional()
          .describe("\"today\" (default), \"yesterday\", or a Tbilisi calendar day YYYY-MM-DD."),
      },
    },
    async ({ date }) => {
      try {
        return textResult(await getToday({ date }));
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}
