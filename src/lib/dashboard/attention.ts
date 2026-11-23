import { cache } from "react";
import type { RestockStatus } from "@/lib/purchasing/restockPlan";
import { MAX_NBG_STALE_DAYS, daysBetween, type FxBook } from "@/lib/fx/core";
import type { DashShipment } from "@/lib/westore/feed";
import { loadFxBookSafe, loadHomeAds, rowsInRange, summarizeAds, type AdDaily } from "./ads";
import { loadBotHealth, type BotHealth } from "./bot";
import { LESSONS_HREF, loadPendingLessons, type PendingLessons } from "./botLessons";
import { displayName, loadCatalog, type DashProduct } from "./catalog";
import { CHAT_ISSUES_HREF, loadChatIssues, type ChatIssues } from "./chatLabels";
import { loadUnitCosts, type UnitCost } from "./costs";
import { formatAgeShort, formatCount, formatGel } from "./format";
import { currentShipments, loadFulfilmentFeed, orderStage, shipmentStage } from "./fulfilment";
import { TEST_CONVERSATION_PREFIXES } from "./filters";
import { HOME_LABELS, TODO_KINDS, attentionLabel, todoKindLabel, type TodoKind, type TodoSeverity } from "./labels";
import { settleRestockPlan } from "./models";
import { isTestConversationFrom, loadExclusions, loadHomeOrders, sumGel, type DashOrder } from "./orders";
import { addDaysToKey, tbilisiDayKey } from "./tbilisi";

/**
 * Home's To-do: the only section that asks the owner to act, so it doesn't depend on the period.
 * Each KIND of problem is one grouped row (severity, title, count, oldest age), most severe first,
 * listing up to 10 orders ("#151 · 26 სთ").
 *
 * Severity:
 * - critical: anything Westore flagged on a shipment (a customer asking to change or cancel a parcel
 *   already with the courier, a status that contradicts ours — critique M4: every attention code is
 *   critical), a send nobody can confirm, a parcel coming back, oversold stock, a stock-out risk, and
 *   an order waiting more than 24 h to be sent;
 * - warning: an order to send (under 24 h), missing details, Westore delivered but still pending here,
 *   open lost sales, unknown unit costs, a missing exchange rate, bot failures in the last day, and
 *   chats of the last 7 days where a customer reported a problem while one of them still waits for
 *   our answer;
 * - info: unread chats, an unknown Westore status, a stale rate, problem chats we have all answered
 *   (still worth a look, but nothing to clear: the chip would otherwise stay lit for the whole week),
 *   lessons the bot drew from the owner's replies and that wait for his OK (a warning once the
 *   oldest has waited two days: until he decides, the bot keeps answering the old way),
 *   and Meta blocking the bot — that one muted unless it is rising, since the owner can't act on it
 *   (critique S18).
 *
 * "Waiting to send" needs the Westore shipment feed: without it, every order sent by hand in the
 * cabinet would turn red after 24 h, so the rule stays off until the feed can be read.
 */

export const NOT_SENT_CRITICAL_AFTER_MS = 24 * 3_600_000;
/** A lesson card nobody has decided on for this long turns its row from info into a warning. */
export const LESSON_WARNING_AFTER_MS = 48 * 3_600_000;
export const MAX_REFS = 10;

export type AttentionRef = { key: string; label: string; href: string; ageMs: number | null; note: string | null };

export type AttentionItem = {
  kind: TodoKind;
  severity: TodoSeverity;
  /** Shown quietly (info the owner can't act on, and not getting worse). */
  muted: boolean;
  title: string;
  hint: string;
  count: number;
  amountGel: number | null;
  amountText: string | null;
  oldestAgeMs: number | null;
  /** "უძველესი: 26 სთ". */
  oldestText: string | null;
  href: string;
  refs: AttentionRef[];
  /** Refs beyond the first MAX_REFS. */
  moreCount: number;
};

export type AttentionInput = {
  now: Date;
  orders: readonly DashOrder[];
  feed: { available: boolean; shipments: readonly DashShipment[] };
  products: readonly DashProduct[];
  /** Items inside a live offer (catalog.inLiveOffers): sold even when inactive on their own. */
  inLiveOffers: ReadonlySet<string>;
  /** Unit costs; null when they couldn't be loaded (the cost rule is then skipped, not guessed). */
  costs: ReadonlyMap<string, Pick<UnitCost, "gel">> | null;
  fx: { missingDays: number; stale: boolean } | null;
  unreadChats: number | null;
  bot: BotHealth | null;
  /** Chats with an issue in the last 7 days (lib/dashboard/chatLabels); null when labels couldn't be read. */
  chatIssues: ChatIssues | null;
  /** Lesson cards waiting for the owner (lib/dashboard/botLessons); null when they couldn't be read. */
  botLessons: PendingLessons | null;
};

const SEVERITY_RANK: Record<TodoSeverity, number> = { critical: 0, warning: 1, info: 2 };
const KIND_RANK = new Map<string, number>(TODO_KINDS.map((kind, i) => [kind, i]));

/** Shipment attention codes with a To-do kind of their own; the rest are "Westore needs a decision". */
const ATTENTION_KIND: Record<string, TodoKind> = {
  customer_change_request: "customer_change_request",
  customer_cancel_request: "customer_cancel_request",
  status_conflict: "status_conflict",
  westore_delivered_tnlu_closed: "status_conflict",
  returned_after_delivered: "status_conflict",
};

const GROUP_HREF: Partial<Record<TodoKind, string>> = {
  oversold: "/inventory",
  restock: "/purchasing",
  unit_cost_missing: "/settings#costs",
  fx_missing: "/settings#fx",
  fx_stale: "/settings#fx",
  bot_failures: "/conversations",
  bot_blocked: "/conversations",
  unread_chats: "/conversations",
  // The filtered list, so the row carries no refs: with several, the card would fold it into a
  // <details> whose own links only know the plain pages.
  chat_issues: CHAT_ISSUES_HREF,
  // No refs either: the cards are approved or rejected on their own page, one after another.
  bot_lessons: LESSONS_HREF,
};

type Draft = {
  kind: TodoKind;
  severity: TodoSeverity;
  muted?: boolean;
  count: number;
  amountGel?: number | null;
  refs?: AttentionRef[];
  /** For a group without refs: how long its oldest item has waited. */
  oldestAgeMs?: number | null;
};

function orderRef(order: Pick<DashOrder, "id" | "orderNumber">, ageMs: number | null, note: string | null = null): AttentionRef {
  return {
    key: order.id,
    label: HOME_LABELS.todo.orderRef(order.orderNumber, ageMs == null ? "—" : formatAgeShort(ageMs)),
    href: `/orders/${encodeURIComponent(order.id)}`,
    ageMs,
    note,
  };
}

function productRef(product: Pick<DashProduct, "id" | "sku" | "name" | "nameKa">, note: string | null = null): AttentionRef {
  return {
    key: product.id,
    label: displayName(product, product.sku),
    href: `/inventory?q=${encodeURIComponent(product.sku)}`,
    ageMs: null,
    note,
  };
}

function finish(draft: Draft): AttentionItem {
  const { title, hint } = todoKindLabel(draft.kind);
  // Oldest first: the order waiting longest is the one to open first.
  const refs = [...(draft.refs ?? [])].sort((a, b) => (b.ageMs ?? -1) - (a.ageMs ?? -1));
  const ages = refs.map((r) => r.ageMs).filter((a): a is number => a != null);
  const oldest = ages.length > 0 ? Math.max(...ages) : (draft.oldestAgeMs ?? null);
  const amount = draft.amountGel ?? null;
  return {
    kind: draft.kind,
    severity: draft.severity,
    muted: draft.muted ?? false,
    title,
    hint,
    count: draft.count,
    amountGel: amount,
    amountText: amount == null ? null : formatGel(amount),
    oldestAgeMs: oldest,
    oldestText: oldest == null ? null : HOME_LABELS.todo.oldest(formatAgeShort(oldest)),
    href: draft.count === 1 && refs.length === 1 ? refs[0].href : (GROUP_HREF[draft.kind] ?? "/orders"),
    refs: refs.slice(0, MAX_REFS),
    moreCount: Math.max(0, refs.length - MAX_REFS),
  };
}

export function sortAttention(items: readonly AttentionItem[]): AttentionItem[] {
  return [...items].sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      Number(a.muted) - Number(b.muted) ||
      (KIND_RANK.get(a.kind) ?? 99) - (KIND_RANK.get(b.kind) ?? 99),
  );
}

/** Every To-do group except the restock plan's (which waits on the memoised plan). Pure. */
export function buildAttention(input: AttentionInput): AttentionItem[] {
  const { now, orders } = input;
  const ageOf = (at: Date | string | null | undefined) => {
    if (!at) return null;
    const t = (typeof at === "string" ? new Date(at) : at).getTime();
    return Number.isNaN(t) ? null : Math.max(0, now.getTime() - t);
  };
  const ordersById = new Map(orders.map((o) => [o.id, o]));
  const excluded = (orderId: string) => {
    const o = ordersById.get(orderId);
    return !!o && (o.outcome === "excluded" || o.outcome === "recovered");
  };
  const drafts: Draft[] = [];
  const push = (draft: Draft) => {
    if (draft.count > 0) drafts.push(draft);
  };

  // --- Westore shipments ---
  const current = currentShipments(input.feed.shipments);
  const flagged = new Map<TodoKind, AttentionRef[]>();
  const seenFlags = new Set<string>();
  for (const s of input.feed.shipments) {
    if (!s.attention || excluded(s.orderId)) continue;
    // One row per order and code, even if an old and a new shipment both carry it.
    const key = `${s.orderId}|${s.attention}`;
    if (seenFlags.has(key)) continue;
    seenFlags.add(key);
    const kind = ATTENTION_KIND[s.attention] ?? "westore_attention";
    const order = ordersById.get(s.orderId) ?? { id: s.orderId, orderNumber: s.orderNumber };
    const refs = flagged.get(kind) ?? [];
    refs.push(orderRef(order, ageOf(s.lastStatusAt ?? s.sentAt), attentionLabel(s.attention)));
    flagged.set(kind, refs);
  }
  for (const [kind, refs] of flagged) push({ kind, severity: "critical", count: refs.length, refs });

  const unknownSends: AttentionRef[] = [];
  const unknownStatus: AttentionRef[] = [];
  for (const s of current.values()) {
    if (excluded(s.orderId)) continue;
    const order = ordersById.get(s.orderId) ?? { id: s.orderId, orderNumber: s.orderNumber };
    if (s.state === "unknown") unknownSends.push(orderRef(order, ageOf(s.sentAt)));
    else if (shipmentStage(s) === "other") unknownStatus.push(orderRef(order, ageOf(s.lastStatusAt), s.westoreStatus));
  }
  push({ kind: "send_unknown", severity: "critical", count: unknownSends.length, refs: unknownSends });
  push({ kind: "unknown_status", severity: "info", count: unknownStatus.length, refs: unknownStatus });

  // --- Pending orders by where they are ---
  const pending = orders.filter((o) => o.outcome === "pending");
  const byStage = { returning: [] as DashOrder[], delivered: [] as DashOrder[], not_sent: [] as DashOrder[], needs: [] as DashOrder[] };
  for (const order of pending) {
    if (!input.feed.available) {
      if (order.missing.length > 0) byStage.needs.push(order);
      continue;
    }
    const stage = orderStage(order, current.get(order.id));
    if (stage === "returning" || stage === "returned" || stage === "cancelled") byStage.returning.push(order);
    else if (stage === "delivered") byStage.delivered.push(order);
    else if (stage === "not_sent") byStage.not_sent.push(order);
    else if (stage === "needs_details") byStage.needs.push(order);
  }
  push({
    kind: "returning",
    severity: "critical",
    count: byStage.returning.length,
    amountGel: sumGel(byStage.returning),
    refs: byStage.returning.map((o) => orderRef(o, ageOf(current.get(o.id)?.lastStatusAt ?? o.createdAt))),
  });
  const notSentAges = byStage.not_sent.map((o) => ageOf(o.createdAt) ?? 0);
  push({
    kind: "not_sent",
    severity: notSentAges.some((age) => age >= NOT_SENT_CRITICAL_AFTER_MS) ? "critical" : "warning",
    count: byStage.not_sent.length,
    amountGel: sumGel(byStage.not_sent),
    refs: byStage.not_sent.map((o) => orderRef(o, ageOf(o.createdAt))),
  });
  push({
    kind: "missing_details",
    severity: "warning",
    count: byStage.needs.length,
    refs: byStage.needs.map((o) => orderRef(o, ageOf(o.createdAt))),
  });
  push({
    kind: "delivered_pending",
    severity: "warning",
    count: byStage.delivered.length,
    amountGel: sumGel(byStage.delivered),
    refs: byStage.delivered.map((o) => orderRef(o, ageOf(current.get(o.id)?.lastStatusAt ?? o.createdAt))),
  });

  // --- Stock and costs ---
  const items = input.products.filter((p) => !p.isBundle && !p.archived);
  const oversold = items.filter((p) => p.stockQty < 0);
  push({
    kind: "oversold",
    severity: "critical",
    count: oversold.length,
    refs: oversold.map((p) => productRef(p, formatCount(p.stockQty))),
  });
  if (input.costs) {
    const costs = input.costs;
    const noCost = items.filter((p) => (p.isActive || input.inLiveOffers.has(p.id)) && costs.get(p.id)?.gel == null);
    push({ kind: "unit_cost_missing", severity: "warning", count: noCost.length, refs: noCost.map((p) => productRef(p)) });
  }

  // --- Lost sales still open (a dismissed one is closed) ---
  const lostOpen = orders.filter((o) => o.outcome === "lost" && !o.dismissedLost);
  push({
    kind: "lost_open",
    severity: "warning",
    count: lostOpen.length,
    amountGel: sumGel(lostOpen),
    refs: lostOpen.map((o) => orderRef(o, ageOf(o.createdAt))),
  });

  // --- Money conversion, chats, the bot ---
  if (input.fx) {
    push({ kind: "fx_missing", severity: "warning", count: input.fx.missingDays });
    push({ kind: "fx_stale", severity: "info", count: input.fx.stale ? 1 : 0 });
  }
  if (input.bot) {
    push({ kind: "bot_failures", severity: "warning", count: input.bot.failures24h });
    const rising = input.bot.blocked24h > Math.max(2, 2 * input.bot.blockedDailyAvgPrior7d);
    push({ kind: "bot_blocked", severity: "info", muted: !rising, count: input.bot.blocked24h });
  }
  if (input.unreadChats != null) push({ kind: "unread_chats", severity: "info", count: input.unreadChats });
  if (input.chatIssues) {
    // Like not_sent: the worst chat sets the severity, the count is every chat in the group. A
    // customer still waiting asks for action; once we answer, the chat's next label (a day after
    // it goes quiet again) drops needsReply and the row steps down to info.
    push({
      kind: "chat_issues",
      severity: input.chatIssues.awaitingReply > 0 ? "warning" : "info",
      count: input.chatIssues.count,
    });
  }
  if (input.botLessons) {
    // Nothing breaks while a card waits: the bot simply keeps answering as before. So it is info,
    // and only a card left for two days asks for attention.
    const waited = ageOf(input.botLessons.oldestAt);
    push({
      kind: "bot_lessons",
      severity: waited != null && waited > LESSON_WARNING_AFTER_MS ? "warning" : "info",
      count: input.botLessons.count,
      oldestAgeMs: waited,
    });
  }

  return sortAttention(drafts.map(finish));
}

/** Restock lines at risk of running out, as one critical group. Pure. */
export function restockAttention(
  lines: readonly { productId: string; sku: string; name: string; nameKa: string | null; status: RestockStatus }[] | null,
): AttentionItem[] {
  const atRisk = (lines ?? []).filter((l) => l.status === "stockout_risk" || l.status === "order_now");
  if (atRisk.length === 0) return [];
  const refs = atRisk.map((l) => ({
    key: l.productId,
    label: displayName(l, l.sku),
    href: `/inventory?q=${encodeURIComponent(l.sku)}`,
    ageMs: null,
    note: HOME_LABELS.cameras.restock[l.status],
  }));
  return [finish({ kind: "restock", severity: "critical", count: atRisk.length, refs })];
}

/**
 * Groups whose count is days or occurrences rather than things to handle: a missing exchange rate
 * is ONE thing to set however many spend days it covers. Counted whole, it alone would open the
 * chip at ~30 on a server without rates yet and drown the orders that need sending. Lesson cards
 * are one sitting on one page too: the first run over two weeks of replies makes about fifteen at once.
 */
const ONE_ACTION_KINDS: ReadonlySet<TodoKind> = new Set(["fx_missing", "fx_stale", "bot_lessons"]);

/** What the nav's To-do chip counts: everything critical or a warning (info doesn't ask for action). */
export function todoBadgeCount(items: readonly AttentionItem[]): number {
  return items.reduce((sum, item) => {
    if (item.severity === "info" || item.muted || item.count <= 0) return sum;
    return sum + (ONE_ACTION_KINDS.has(item.kind) ? 1 : item.count);
  }, 0);
}

/**
 * TNLU spend days in the last 30 with no exchange rate, and whether NBG rates have gone stale
 * (only when this server fetches them: TNLU_FX_SYNC=1). Pure.
 */
export function fxHealth(ads: AdDaily, book: FxBook, now: Date, autoSync: boolean): { missingDays: number; stale: boolean } {
  const today = tbilisiDayKey(now);
  const range = { from: addDaysToKey(today, -29), toExclusive: addDaysToKey(today, 1), days: 30 };
  const summary = summarizeAds(ads.rows, range, book, !ads.pageIdMissing);
  const missingDays = new Set(summary.tnlu.quality.missing.map((m) => m.day)).size;
  const currencies = new Set(rowsInRange(ads.rows, range).filter((r) => r.spend > 0 && r.currency !== "GEL").map((r) => r.currency));
  const stale =
    autoSync &&
    [...currencies].some((currency) => {
      const list = book.nbg[currency] ?? [];
      const newest = list[list.length - 1];
      return !newest || daysBetween(newest.day, today) > MAX_NBG_STALE_DAYS;
    });
  return { missingDays, stale };
}

/** Conversations with unread messages, test chats left out. */
const loadUnreadChats = cache(async (): Promise<number> => {
  const [{ prisma }, exclusions] = await Promise.all([import("@/lib/db"), loadExclusions()]);
  const isTest = isTestConversationFrom(exclusions);
  // Prefixes in the query (startsWith, not LIKE), exact ids checked after: the list is tiny.
  const rows = await prisma.conversation.findMany({
    where: {
      unreadCount: { gt: 0 },
      NOT: TEST_CONVERSATION_PREFIXES.map((prefix) => ({ conversationId: { startsWith: prefix } })),
    },
    select: { conversationId: true },
  });
  return rows.filter((r) => !isTest(r.conversationId)).length;
});

async function settled<T>(label: string, load: () => Promise<T>): Promise<T | null> {
  try {
    return await load();
  } catch (err) {
    console.error(`[dashboard] To-do: ${label} unavailable:`, err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * Every To-do group except the restock plan's — the fast path for a layout that streams restock
 * behind its own Suspense (loadRestockAttention), merging the two with sortAttention. Orders, the
 * Westore feed and the catalog are required; the side checks (costs, rates, chats, bot, chat
 * labels, bot lessons) each degrade to "skipped" rather than blanking the list.
 */
export const loadAttentionWithoutRestock = cache(async (): Promise<AttentionItem[]> => {
  const { requestNow } = await import("./request");
  const now = requestNow();
  const [orders, feed, catalog, costs, fx, unreadChats, bot, chatIssues, botLessons] = await Promise.all([
    loadHomeOrders(),
    loadFulfilmentFeed(),
    loadCatalog(),
    settled("unit costs", () => loadUnitCosts()),
    settled("exchange rates", async () => {
      const [ads, book] = await Promise.all([loadHomeAds(), loadFxBookSafe()]);
      return fxHealth(ads, book.book, now, process.env.TNLU_FX_SYNC === "1");
    }),
    settled("unread chats", () => loadUnreadChats()),
    settled("bot health", () => loadBotHealth(now.toISOString())),
    // Same request-cached load as Home's Chats section, so the two counts agree.
    settled("chat labels", () => loadChatIssues(now.toISOString())),
    settled("bot lessons", () => loadPendingLessons()),
  ]);
  return buildAttention({
    now,
    orders,
    feed,
    products: catalog.products,
    inLiveOffers: catalog.inLiveOffers,
    costs,
    fx,
    unreadChats,
    bot,
    chatIssues,
    botLessons,
  });
});

/** The restock group alone: it waits on the memoised plan (seconds when cold), so it can stream separately. */
export const loadRestockAttention = cache(async (): Promise<AttentionItem[]> => {
  const { plan } = await settleRestockPlan();
  return restockAttention(plan?.lines ?? null);
});

/** The whole To-do list, restock included, most severe first. Serializable. */
export const loadAttention = cache(async (): Promise<AttentionItem[]> => {
  const [base, restock] = await Promise.all([loadAttentionWithoutRestock(), loadRestockAttention()]);
  return sortAttention([...base, ...restock]);
});

/** The nav chip's number: every critical or warning item, restock included. */
export const loadTodoCount = cache(async (): Promise<number> => todoBadgeCount(await loadAttention()));
