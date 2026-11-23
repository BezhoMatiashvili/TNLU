import { test } from "node:test";
import assert from "node:assert/strict";
import { buildFxBook } from "@/lib/fx/core";
import type { DashShipment } from "@/lib/westore/feed";
import type { AdDayRow } from "./ads";
import {
  LESSON_WARNING_AFTER_MS,
  MAX_REFS,
  buildAttention,
  fxHealth,
  restockAttention,
  sortAttention,
  todoBadgeCount,
  type AttentionInput,
} from "./attention";
import type { DashProduct } from "./catalog";
import { makeIsTest } from "./filters";
import { formatAgeShort, formatGel } from "./format";
import { HOME_LABELS, attentionLabel } from "./labels";
import { toDashOrder, type DashOrder, type OrderRow } from "./orders";

const NOW = new Date("2026-10-30T10:00:00Z");
const HOUR = 3_600_000;

let seq = 0;
function order(over: Partial<OrderRow> = {}): DashOrder {
  seq += 1;
  return toDashOrder(
    {
      id: `o${seq}`,
      orderNumber: 1000 + seq,
      conversationId: `t_${seq}`,
      channel: "messenger",
      source: "bot",
      status: "pending",
      customerName: "a",
      customerPhone: "555000000",
      deliveryAddress: "თბილისი",
      totalGel: 250,
      createdAt: new Date(NOW.getTime() - 3 * HOUR),
      updatedAt: new Date(NOW.getTime() - 3 * HOUR),
      deliveredAt: null,
      cancelledAt: null,
      items: [],
      ...over,
    },
    makeIsTest([], [148]),
  );
}
function ship(o: DashOrder, over: Partial<DashShipment> = {}): DashShipment {
  return {
    orderId: o.id,
    orderNumber: o.orderNumber,
    westoreOrderId: "1",
    state: "sent",
    stage: "registered",
    westoreStatusId: 1,
    westoreStatus: "ახალი",
    codGel: o.totalGel,
    tariffGel: null,
    cityId: "25",
    sentAt: new Date(NOW.getTime() - 5 * HOUR).toISOString(),
    lastStatusAt: new Date(NOW.getTime() - 4 * HOUR).toISOString(),
    returning: false,
    attention: null,
    ...over,
  };
}
const product = (over: Partial<DashProduct> & Pick<DashProduct, "id">): DashProduct => ({
  sku: over.id,
  name: over.id,
  nameKa: null,
  category: null,
  kind: "item",
  isBundle: false,
  isActive: true,
  archived: false,
  salePriceGel: 0,
  stockQty: 3,
  isCamera: false,
  ...over,
});

const oldWaiting = order({ createdAt: new Date(NOW.getTime() - 30 * HOUR) });
const newWaiting = order({ createdAt: new Date(NOW.getTime() - 2 * HOUR) });
const noPhone = order({ customerPhone: null });
const unclear = order();
const westoreDone = order();
const comingBack = order();
const cancelAsk = order();
const orphan = order();
const oddStatus = order();
const lostOpen = order({ status: "lost", source: "bot-safety-net-lost", totalGel: 130 });
const lostDismissed = order({ status: "cancelled", source: "bot-safety-net-lost" });
const testOrder = order({ orderNumber: 148 });
const orders = [oldWaiting, newWaiting, noPhone, unclear, westoreDone, comingBack, cancelAsk, orphan, oddStatus, lostOpen, lostDismissed, testOrder];
const shipments = [
  ship(unclear, { state: "unknown", stage: null, westoreOrderId: null, westoreStatusId: null }),
  ship(westoreDone, { state: "delivered", stage: "delivered", westoreStatusId: 6 }),
  ship(comingBack, { stage: "returning", westoreStatusId: 8, returning: true }),
  ship(cancelAsk, { attention: "customer_cancel_request" }),
  ship(orphan, { attention: "orphan_outcome" }),
  ship(oddStatus, { stage: "other", westoreStatusId: 42, westoreStatus: "ახალი სტატუსი" }),
  ship(testOrder, { attention: "needs_owner" }), // a test order's flags are not the business's
];

function input(over: Partial<AttentionInput> = {}): AttentionInput {
  return {
    now: NOW,
    orders,
    feed: { available: true, shipments },
    products: [
      product({ id: "solar", isCamera: true }),
      product({ id: "card", isActive: false }),
      product({ id: "ups", stockQty: -2, isCamera: true }),
      product({ id: "wifi", isCamera: true }),
      product({ id: "kit", isBundle: true, kind: "bundle", stockQty: 0 }),
    ],
    inLiveOffers: new Set(["solar", "card"]),
    costs: new Map([
      ["solar", { gel: 62.31 }],
      ["card", { gel: null }],
      ["ups", { gel: 50 }],
      ["wifi", { gel: null }],
    ]),
    fx: { missingDays: 3, stale: false },
    unreadChats: 4,
    bot: { failures24h: 2, blocked24h: 3, blockedDailyAvgPrior7d: 2 },
    chatIssues: { count: 2, awaitingReply: 1 },
    botLessons: { count: 3, oldestAt: new Date(NOW.getTime() - 5 * HOUR) },
    ...over,
  };
}

test("critical first, then warnings, then info (muted last); kinds in dictionary order within a severity", () => {
  const items = buildAttention(input());
  assert.deepEqual(
    items.map((i) => [i.kind, i.severity, i.count]),
    [
      ["westore_attention", "critical", 1],
      ["customer_cancel_request", "critical", 1],
      ["send_unknown", "critical", 1],
      ["returning", "critical", 1],
      ["oversold", "critical", 1],
      ["not_sent", "critical", 2],
      ["missing_details", "warning", 1],
      ["delivered_pending", "warning", 1],
      ["chat_issues", "warning", 2],
      ["lost_open", "warning", 1],
      ["unit_cost_missing", "warning", 2],
      ["fx_missing", "warning", 3],
      ["bot_failures", "warning", 2],
      ["bot_lessons", "info", 3],
      ["unknown_status", "info", 1],
      ["unread_chats", "info", 4],
      ["bot_blocked", "info", 3],
    ],
  );
  const byKind = Object.fromEntries(items.map((i) => [i.kind, i]));
  assert.equal(byKind.bot_blocked.muted, true, "3 today against ~2 a day before isn't rising");
  assert.equal(byKind.customer_cancel_request.refs[0].note, attentionLabel("customer_cancel_request"));
  assert.equal(byKind.westore_attention.title, HOME_LABELS.todo.kinds.westore_attention.title);
  assert.equal(byKind.lost_open.amountText, formatGel(130), "the dismissed lost sale is closed");
  assert.equal(byKind.not_sent.oldestAgeMs, 30 * HOUR);
  assert.equal(byKind.not_sent.refs[0].key, oldWaiting.id, "oldest first");
  assert.equal(byKind.not_sent.href, "/orders");
  assert.equal(byKind.send_unknown.href, `/orders/${unclear.id}`, "one order: straight to it");
  assert.equal(byKind.unit_cost_missing.href, "/settings#costs");
  assert.equal(byKind.fx_missing.href, "/settings#fx");
  assert.equal(byKind.oversold.refs[0].href, "/inventory?q=ups");
  // fx_missing is 3 spend DAYS but one thing to do (set a rate): it adds 1 to the chip, not 3.
  assert.equal(todoBadgeCount(items), 1 + 1 + 1 + 1 + 1 + 2 + 1 + 1 + 2 + 1 + 2 + 1 + 2);
  assert.deepEqual(JSON.parse(JSON.stringify(items)), items);
});

test("waiting to send stays a warning under 24 h, and is off entirely without the shipment feed", () => {
  const fresh = buildAttention(input({ orders: [newWaiting], feed: { available: true, shipments: [] } }));
  assert.deepEqual(
    fresh.filter((i) => i.kind === "not_sent").map((i) => i.severity),
    ["warning"],
  );
  const blind = buildAttention(input({ orders: [oldWaiting, noPhone], feed: { available: false, shipments: [] } }));
  assert.equal(blind.some((i) => i.kind === "not_sent"), false, "every hand-sent order would turn red");
  assert.equal(blind.find((i) => i.kind === "missing_details")?.count, 1);
});

test("rising Meta blocks stop being muted; skipped checks don't invent items", () => {
  const rising = buildAttention(input({ bot: { failures24h: 0, blocked24h: 9, blockedDailyAvgPrior7d: 2 } }));
  assert.equal(rising.find((i) => i.kind === "bot_blocked")?.muted, false);
  assert.equal(rising.some((i) => i.kind === "bot_failures"), false);
  const skipped = buildAttention(input({ costs: null, fx: null, unreadChats: null, bot: null, chatIssues: null, botLessons: null }));
  for (const kind of ["unit_cost_missing", "fx_missing", "unread_chats", "bot_blocked", "bot_failures", "chat_issues", "bot_lessons"]) {
    assert.equal(skipped.some((i) => i.kind === kind), false, kind);
  }
});

test("problem chats: a warning on the chip while a customer waits for us, info once all are answered", () => {
  const only = (chatIssues: AttentionInput["chatIssues"]) =>
    buildAttention(
      input({ orders: [], feed: { available: true, shipments: [] }, products: [], fx: null, unreadChats: null, bot: null, botLessons: null, chatIssues }),
    );

  const waiting = only({ count: 3, awaitingReply: 1 });
  assert.deepEqual(
    waiting.map((i) => [i.kind, i.severity, i.count]),
    [["chat_issues", "warning", 3]],
  );
  const [item] = waiting;
  assert.equal(item.href, "/conversations?category=issues&range=7", "the filtered list, the same 7 days");
  assert.deepEqual(item.refs, [], "no refs: the row links straight to the list");
  assert.equal(item.title, HOME_LABELS.todo.kinds.chat_issues.title);
  assert.equal(item.hint, HOME_LABELS.todo.kinds.chat_issues.hint);
  assert.equal(todoBadgeCount(waiting), 3, "every chat in the group counts, like every order of not_sent");
  assert.deepEqual(JSON.parse(JSON.stringify(waiting)), waiting);

  const answered = only({ count: 3, awaitingReply: 0 });
  assert.deepEqual(
    answered.map((i) => [i.kind, i.severity, i.muted]),
    [["chat_issues", "info", false]],
  );
  assert.equal(todoBadgeCount(answered), 0, "answered complaints stay listed but don't light the chip for a week");

  assert.deepEqual(only({ count: 0, awaitingReply: 0 }), [], "no problem chats, no row");

  // Among the info rows it sorts first: a customer's complaint before Westore and rate housekeeping.
  const mixed = buildAttention(input({ chatIssues: { count: 1, awaitingReply: 0 } }));
  const infos = mixed.filter((i) => i.severity === "info").map((i) => i.kind);
  assert.deepEqual(infos, ["chat_issues", "bot_lessons", "unknown_status", "unread_chats", "bot_blocked"]);
});

test("lessons waiting for the owner: info, a warning once the oldest has waited two days, one on the chip", () => {
  const only = (botLessons: AttentionInput["botLessons"]) =>
    buildAttention(
      input({ orders: [], feed: { available: true, shipments: [] }, products: [], fx: null, unreadChats: null, bot: null, chatIssues: null, botLessons }),
    );
  const ago = (ms: number) => new Date(NOW.getTime() - ms);

  const fresh = only({ count: 4, oldestAt: ago(47 * HOUR) });
  assert.deepEqual(
    fresh.map((i) => [i.kind, i.severity, i.muted, i.count]),
    [["bot_lessons", "info", false, 4]],
  );
  const [item] = fresh;
  assert.equal(item.href, "/lessons");
  assert.deepEqual(item.refs, [], "no refs: the row links straight to the page");
  assert.equal(item.title, HOME_LABELS.todo.kinds.bot_lessons.title);
  assert.equal(item.hint, HOME_LABELS.todo.kinds.bot_lessons.hint);
  assert.equal(item.oldestAgeMs, 47 * HOUR);
  assert.equal(item.oldestText, HOME_LABELS.todo.oldest(formatAgeShort(47 * HOUR)), "how long the oldest card has waited");
  assert.equal(todoBadgeCount(fresh), 0, "nothing breaks while a card waits: info stays off the chip");
  assert.deepEqual(JSON.parse(JSON.stringify(fresh)), fresh);

  assert.equal(LESSON_WARNING_AFTER_MS, 48 * HOUR);
  assert.equal(only({ count: 4, oldestAt: ago(48 * HOUR) })[0].severity, "info", "exactly two days is not yet over");
  const old = only({ count: 15, oldestAt: ago(48 * HOUR + 60_000) });
  assert.deepEqual(
    old.map((i) => [i.kind, i.severity, i.count]),
    [["bot_lessons", "warning", 15]],
  );
  assert.equal(todoBadgeCount(old), 1, "fifteen cards are one sitting on one page, not fifteen things on the chip");

  assert.deepEqual(only({ count: 0, oldestAt: null }), [], "no cards, no row");
  // A count without a date (the read raced an approval) still shows, as info.
  assert.deepEqual(
    only({ count: 1, oldestAt: null }).map((i) => [i.severity, i.oldestText]),
    [["info", null]],
  );

  // As a warning it sorts after the bot's failed answers and before Westore housekeeping.
  const mixed = buildAttention(input({ botLessons: { count: 2, oldestAt: ago(72 * HOUR) } })).map((i) => i.kind);
  assert.equal(mixed.indexOf("bot_lessons"), mixed.indexOf("bot_failures") + 1);
  assert.ok(mixed.indexOf("bot_lessons") < mixed.indexOf("unknown_status"));
});

test("a long list shows ten orders and says how many more", () => {
  const many = Array.from({ length: 12 }, (_, i) => order({ createdAt: new Date(NOW.getTime() - (i + 1) * HOUR) }));
  const item = buildAttention(input({ orders: many, feed: { available: true, shipments: [] } })).find((i) => i.kind === "not_sent")!;
  assert.equal(item.count, 12);
  assert.equal(item.refs.length, MAX_REFS);
  assert.equal(item.moreCount, 2);
});

test("merged with the rest, the restock group lands in the critical block in dictionary order", () => {
  const merged = sortAttention([
    ...buildAttention(input()),
    ...restockAttention([{ productId: "solar", sku: "solar-4g", name: "Solar", nameKa: null, status: "stockout_risk" }]),
  ]);
  const kinds = merged.map((i) => i.kind);
  assert.equal(kinds.indexOf("restock"), kinds.indexOf("oversold") + 1);
  assert.equal(kinds.indexOf("not_sent"), kinds.indexOf("restock") + 1);
  assert.ok(merged.slice(0, kinds.indexOf("restock") + 1).every((i) => i.severity === "critical"));
});

test("restock: stock-out risk and order-now lines become one critical group", () => {
  assert.deepEqual(restockAttention(null), []);
  const [item] = restockAttention([
    { productId: "solar", sku: "solar-4g", name: "Solar", nameKa: "მზის კამერა", status: "order_now" },
    { productId: "wifi", sku: "wifi-indoor", name: "WiFi", nameKa: null, status: "ok" },
    { productId: "card", sku: "sd-64gb", name: "Card", nameKa: null, status: "stockout_risk" },
  ]);
  assert.equal(item.kind, "restock");
  assert.equal(item.severity, "critical");
  assert.equal(item.count, 2);
  assert.equal(item.href, "/purchasing");
  assert.equal(item.refs.find((r) => r.key === "solar")?.label, "მზის კამერა");
});

test("exchange-rate health: TNLU spend days without a rate, and a stale NBG feed only when it should be fetching", () => {
  const row = (day: string, spend: number, scope: AdDayRow["scope"] = "tnlu"): AdDayRow => ({
    day,
    campaignId: "c",
    currency: "USD",
    accountTz: "Asia/Tbilisi",
    scope,
    spend,
    impressions: 0,
    clicks: 0,
    metaChats: 0,
    formLeads: 0,
  });
  const ads = {
    fromDay: "2026-05-01",
    toDayExclusive: "2026-10-31",
    pageIdMissing: false,
    rows: [row("2026-10-10", 3), row("2026-10-28", 4), row("2026-10-29", 0), row("2026-10-28", 9, "other"), row("2026-08-01", 5)],
  };
  assert.deepEqual(fxHealth(ads, buildFxBook({}, {}), NOW, false), { missingDays: 2, stale: false });
  const old = buildFxBook({ USD: { "2026-10-15": 2.7 } }, {});
  assert.deepEqual(fxHealth(ads, old, NOW, true), { missingDays: 1, stale: true }, "the 10th predates every rate");
  assert.equal(fxHealth(ads, old, NOW, false).stale, false, "no auto-sync here: nothing to go stale");
});
