import { test } from "node:test";
import assert from "node:assert/strict";
import { makeIsTest, makeIsTestConversation } from "../../src/lib/dashboard/filters";
import { dayStartFromKey } from "../../src/lib/dashboard/tbilisi";
import type { AccountAd } from "../../src/lib/meta/adsManage";
import { sortSyncTypes, summarizeSales, tbilisiDayBounds, type SalesOrderRow } from "./reads.js";
import {
  buildAdsSection,
  deliveringFromAds,
  errorText,
  freshnessOf,
  lowStock,
  resolveDay,
  summarizeBilling,
  summarizeCampaignDays,
  summarizeChats,
  summarizeDayOrders,
  summarizeLabels,
  tallyBotReplies,
  tnluCampaignIds,
  waitingChats,
  type AdsDeps,
  type CampaignDay,
  type LabelLite,
  type MetaReads,
  type ScopeInputs,
  type TodayOrderRow,
} from "./today.js";

const at = (iso: string) => new Date(iso);
/** 2026-10-30 in Tbilisi: [2026-10-29T20:00Z, 2026-10-30T20:00Z). */
const DAY = resolveDay("2026-10-30", at("2026-11-03T10:00:00Z"));

// --- The day ---------------------------------------------------------------------------------------

test("today, yesterday and YYYY-MM-DD are Tbilisi calendar days, also right after Tbilisi midnight", () => {
  const now = at("2026-10-30T20:30:00Z"); // 00:30 on the 31st in Tbilisi, still the 30th in UTC
  const today = resolveDay(undefined, now);
  assert.equal(today.day, "2026-10-31");
  assert.equal(today.isToday, true);
  assert.equal(today.gte.toISOString(), "2026-10-30T20:00:00.000Z");
  assert.equal(today.lt.toISOString(), "2026-10-31T20:00:00.000Z");
  assert.equal(today.asOf, now, "today is measured from now");

  const yesterday = resolveDay("yesterday", now);
  assert.equal(yesterday.day, "2026-10-30");
  assert.equal(yesterday.isToday, false);
  assert.equal(yesterday.gte.toISOString(), "2026-10-29T20:00:00.000Z");
  assert.equal(yesterday.lt.toISOString(), "2026-10-30T20:00:00.000Z");
  assert.equal(yesterday.asOf.toISOString(), "2026-10-30T20:00:00.000Z", "a past day is measured from its end");

  assert.deepEqual(resolveDay("2026-10-30", now), yesterday);
  assert.equal(resolveDay(" TODAY ", now).day, "2026-10-31");
  assert.equal(resolveDay("", now).day, "2026-10-31");
  assert.equal(resolveDay("2026-10-31", now).isToday, true);
});

test("a date that isn't a Tbilisi calendar day, or hasn't happened yet, is refused", () => {
  const now = at("2026-10-30T20:30:00Z");
  assert.throws(() => resolveDay("2026-02-30", now), /YYYY-MM-DD/);
  assert.throws(() => resolveDay("30.10.2026", now), /YYYY-MM-DD/);
  assert.throws(() => resolveDay("last week", now), /YYYY-MM-DD/);
  assert.throws(() => resolveDay("2026-11-01", now), /hasn't happened yet: today in Tbilisi is 2026-10-31/);
});

test("list_orders since/until are inclusive Tbilisi days", () => {
  const both = tbilisiDayBounds("2026-10-30", "2026-10-30");
  assert.equal(both?.gte?.toISOString(), "2026-10-29T20:00:00.000Z");
  assert.equal(both?.lt?.toISOString(), "2026-10-30T20:00:00.000Z");
  // 23:30 on the 30th in Tbilisi is in; 00:30 on the 31st is out.
  const inside = at("2026-10-30T19:30:00Z").getTime();
  const after = at("2026-10-30T20:30:00Z").getTime();
  assert.ok(inside < both!.lt!.getTime() && after >= both!.lt!.getTime());

  assert.deepEqual(tbilisiDayBounds("2026-10-24"), { gte: at("2026-10-23T20:00:00Z") });
  assert.deepEqual(tbilisiDayBounds(undefined, "2026-10-24"), { lt: at("2026-10-24T20:00:00Z") });
  assert.equal(tbilisiDayBounds(), undefined);
  assert.equal(tbilisiDayBounds(" ", ""), undefined);
  assert.throws(() => tbilisiDayBounds("2026-10-31", "2026-10-30"), /since \(2026-10-31\) is after until \(2026-10-30\)/);
  assert.throws(() => tbilisiDayBounds("2026-02-30"), /since must be a Tbilisi calendar day/);
  assert.throws(() => tbilisiDayBounds(undefined, "yesterday"), /until must be a Tbilisi calendar day/);
});

// --- Orders ----------------------------------------------------------------------------------------

function order(orderNumber: number, fields: Partial<TodayOrderRow> = {}, product = "Kit", quantity = 1): TodayOrderRow {
  const createdAt = fields.createdAt ?? at("2026-10-30T08:00:00Z");
  return {
    id: `o${orderNumber}`,
    orderNumber,
    conversationId: `t_${orderNumber}`,
    channel: "messenger",
    source: "bot",
    status: "pending",
    customerName: "Customer",
    customerPhone: "555000000",
    deliveryAddress: "თბილისი, ვაკე",
    totalGel: 250 * quantity,
    createdAt,
    updatedAt: createdAt,
    deliveredAt: null,
    cancelledAt: null,
    items: [{ productId: product, quantity, unitPriceGel: 250, bundleContents: null, product: { name: product } }],
    ...fields,
  };
}

test("the day's orders: booked = pending, deliveredThatDay = the day's sales, tests and history left out", () => {
  const isTest = makeIsTest([], [148]);
  const rows: TodayOrderRow[] = [
    order(152, { createdAt: at("2026-10-30T06:57:00Z") }),
    order(154, { createdAt: at("2026-10-30T19:30:00Z"), totalGel: 500, deliveryAddress: null }, "Solar kit", 2),
    order(155, { createdAt: at("2026-10-30T20:30:00Z") }), // 00:30 on the 31st: another day
    // Booked on the 29th, delivered at 00:35 on the 30th: a sale of the 30th.
    order(150, { status: "delivered", createdAt: at("2026-10-29T04:43:00Z"), deliveredAt: at("2026-10-29T20:35:00Z") }),
    // Booked and delivered the same day (walk-in): created.delivered and a sale.
    order(160, { status: "delivered", channel: "walk-in", deliveredAt: at("2026-10-30T09:00:00Z") }),
    // A delivered order from before deliveredAt existed, last updated that day.
    order(174, { status: "delivered", createdAt: at("2026-10-20T08:00:00Z"), updatedAt: at("2026-10-30T10:00:00Z") }),
    // Delivered, then cancelled: deliveredAt is never cleared, but it is not a sale.
    order(175, { status: "cancelled", createdAt: at("2026-10-20T08:00:00Z"), deliveredAt: at("2026-10-30T10:00:00Z") }),
    order(148, { status: "cancelled" }), // the owner's test order
    order(176, { conversationId: "verify-bundle-1" }), // a verify script's chat
    order(177, { source: "analysis-backfill", status: "delivered", deliveredAt: at("2026-10-30T10:00:00Z") }),
    order(170, { status: "cancelled", source: "bot-safety-net-lost" }), // a lost sale someone dismissed: still lost
    order(171, { status: "lost" }),
    order(172, { status: "cancelled" }),
    order(173, { status: "cancelled", source: "bot-safety-net-booked" }), // recovered: a superseded duplicate
  ];
  const day = summarizeDayOrders(rows, DAY, isTest);

  assert.deepEqual(day.counts, { booked: 2, delivered: 1, cancelled: 1, lost: 2, deliveredThatDay: 3 });
  assert.deepEqual(
    day.booked.map((o) => [o.orderNumber, o.status, o.createdAt, o.items, o.missing]),
    [
      [152, "pending", "10:57", ["Kit x1"], undefined],
      [154, "pending", "23:30", ["Solar kit x2"], ["address"]],
    ],
  );
  assert.equal(day.bookedGel, 750);
  assert.deepEqual(day.delivered.map((o) => o.orderNumber), [160]);
  assert.deepEqual(day.cancelled.map((o) => o.orderNumber), [172]);
  assert.deepEqual(day.lost.map((o) => [o.orderNumber, o.status]), [[170, "cancelled"], [171, "lost"]]);

  assert.deepEqual(
    day.deliveredThatDay.map((o) => [o.orderNumber, o.deliveredAt, o.bookedOn, "deliveredAtFromLastUpdate" in o]),
    [
      [150, "00:35", "2026-10-29", false],
      [160, "13:00", "2026-10-30", false],
      [174, "14:00", "2026-10-20", true],
    ],
  );
  assert.equal(day.deliveredThatDayGel, 750);
  assert.deepEqual(day.unitsByProduct, { Kit: { booked: 1, delivered: 3 }, "Solar kit": { booked: 2, delivered: 0 } });
  assert.equal(day.recoveredDuplicates, 1);
  assert.deepEqual(day.excluded, { test: 2, backfill: 1 });
  // No contact detail leaves the summary.
  const text = JSON.stringify(day);
  assert.ok(!text.includes("555000000") && !text.includes("Customer") && !text.includes("ვაკე"));
});

test("a quiet day has empty groups, no excluded key and zero money", () => {
  const day = summarizeDayOrders([], DAY, makeIsTest());
  assert.deepEqual(day.counts, { booked: 0, delivered: 0, cancelled: 0, lost: 0, deliveredThatDay: 0 });
  assert.equal(day.bookedGel, 0);
  assert.deepEqual(day.unitsByProduct, {});
  assert.ok(!("excluded" in day) && !("recoveredDuplicates" in day));
});

function salesRow(orderNumber: number, fields: Partial<SalesOrderRow> = {}): SalesOrderRow {
  const createdAt = fields.createdAt ?? at("2026-10-28T08:00:00Z");
  return {
    id: `o${orderNumber}`,
    orderNumber,
    conversationId: `t_${orderNumber}`,
    status: "pending",
    source: "bot",
    totalGel: 250,
    createdAt,
    updatedAt: createdAt,
    deliveredAt: null,
    items: [{ quantity: 1, unitPriceGel: 250, product: { sku: "solar-4g-sd64-kit", name: "Kit" } }],
    ...fields,
  };
}

test("get_sales_summary: Tbilisi-midnight window, Home's exclusions, booked vs delivered kept apart", () => {
  const since = dayStartFromKey("2026-10-24"); // 2026-10-23T20:00Z
  const summary = summarizeSales(
    [
      salesRow(1, { createdAt: at("2026-10-23T20:30:00Z") }), // 00:30 on the 24th in Tbilisi: in
      salesRow(2, { createdAt: at("2026-10-23T19:30:00Z") }), // 23:30 on the 23rd: out
      salesRow(3, { status: "delivered", deliveredAt: at("2026-10-29T10:00:00Z") }),
      // Booked before the window, delivered in it: a sale of the window, not a booking.
      salesRow(4, { status: "delivered", createdAt: at("2026-10-20T08:00:00Z"), deliveredAt: at("2026-10-25T10:00:00Z") }),
      salesRow(148, { status: "pending" }), // owner test
      salesRow(5, { conversationId: "verify-race-1" }),
      salesRow(6, { source: "analysis-backfill", status: "delivered" }),
      salesRow(7, { status: "cancelled" }),
      salesRow(8, { status: "cancelled", source: "bot-safety-net-booked" }),
      salesRow(9, { status: "cancelled", source: "bot-safety-net-lost", totalGel: 130 }),
      salesRow(10, { status: "lost", totalGel: 150 }),
    ],
    since,
    makeIsTest([], [148]),
  );
  assert.equal(summary.ordersBooked, 2); // #1 and #3
  assert.equal(summary.ordersPending, 1);
  assert.equal(summary.ordersDelivered, 1);
  assert.equal(summary.valueBookedGel, 500);
  assert.equal(summary.ordersCancelled, 1); // #7 only: a recovered row is not a customer cancelling
  assert.equal(summary.ordersRecovered, 1);
  assert.equal(summary.ordersLost, 2); // #9 (dismissed) and #10
  assert.equal(summary.valueLostGel, 280);
  assert.deepEqual(summary.byProduct, [{ sku: "solar-4g-sd64-kit", name: "Kit", units: 2, valueGel: 500 }]);
  assert.deepEqual(summary.deliveredInWindow, {
    orders: 2,
    valueGel: 500,
    byProduct: [{ sku: "solar-4g-sd64-kit", name: "Kit", units: 2, valueGel: 500 }],
  });
  assert.deepEqual(summary.excluded, { test: 2, backfill: 1, unknownStatus: 0 });
});

// --- Chats -----------------------------------------------------------------------------------------

const msg = (conversationId: string, senderType: string, iso: string) => ({ conversationId, senderType, createdTime: at(iso) });

test("waiting for us: the customer wrote last, 15 min to 24 h before asOf; oldest first", () => {
  const asOf = at("2026-10-30T12:00:00Z");
  const waiting = waitingChats(
    [
      msg("t_answered", "customer", "2026-10-30T11:00:00Z"),
      msg("t_answered", "page_bot", "2026-10-30T11:01:00Z"),
      msg("t_hour", "page_human", "2026-10-30T09:00:00Z"),
      msg("t_hour", "customer", "2026-10-30T11:00:00Z"),
      msg("t_fresh", "customer", "2026-10-30T11:50:00Z"), // 10 min: the bot may still be answering
      msg("t_edge", "customer", "2026-10-30T11:45:00Z"), // exactly 15 min: not MORE than 15 yet
      msg("t_16min", "customer", "2026-10-30T11:44:00Z"),
      msg("t_old", "customer", "2026-10-29T11:00:00Z"), // 25 h: Meta's window closed
      msg("t_23h", "customer", "2026-10-29T13:00:00Z"),
      msg("verify-x", "customer", "2026-10-30T11:00:00Z"),
      msg("t_tie", "customer", "2026-10-30T10:00:00Z"),
      msg("t_tie", "page_human", "2026-10-30T10:00:00Z"),
      msg("t_later", "page_human", "2026-10-30T10:00:00Z"),
      msg("t_later", "customer", "2026-10-30T12:30:00Z"), // after asOf: not seen yet
    ],
    asOf,
    makeIsTestConversation(),
  );
  assert.deepEqual(
    waiting.map((w) => [w.conversationId, w.lastCustomerAt.toISOString()]),
    [
      ["t_23h", "2026-10-29T13:00:00.000Z"],
      ["t_hour", "2026-10-30T11:00:00.000Z"],
      ["t_16min", "2026-10-30T11:44:00.000Z"],
    ],
  );
});

test("bot replies: sent by channel, the rest by status, test chats left out", () => {
  const tally = tallyBotReplies(
    [
      { channel: "messenger", status: "sent", conversationId: "t_1", count: 5 },
      { channel: "messenger", status: "sent", conversationId: "verify-x", count: 2 },
      { channel: "comment", status: "sent", conversationId: null, count: 3 },
      { channel: "messenger", status: "failed", conversationId: "t_2", count: 1 },
      { channel: "messenger", status: "blocked_by_meta", conversationId: "t_3", count: 2 },
    ],
    makeIsTestConversation(),
  );
  assert.deepEqual(tally, { sent: 8, sentByChannel: { messenger: 5, comment: 3 }, notSent: { failed: 1, blocked_by_meta: 2 } });
  assert.deepEqual(tallyBotReplies([], makeIsTestConversation()), { sent: 0, sentByChannel: {} });
});

test("messages the owner answered first are listed under notSent, and the note says they are not failures", () => {
  const chats = summarizeChats(
    {
      firstMessages: [],
      customerMessages: [{ conversationId: "t_1", count: 5 }],
      botAttempts: [
        { channel: "messenger", status: "sent", conversationId: "t_1", count: 3 },
        { channel: "messenger", status: "owner_answered", conversationId: "t_1", count: 2 },
      ],
      recentMessages: [],
      conversations: new Map([["t_1", { name: "Nino", platform: "facebook", botEnabled: true }]]),
    },
    DAY,
    makeIsTestConversation(),
  );
  assert.deepEqual(chats.botReplies, { sent: 3, sentByChannel: { messenger: 3 }, notSent: { owner_answered: 2 } });
  // Without the sentence a reader of get_today counts those two as messages the bot dropped.
  assert.match(chats.note, /notSent\.owner_answered is not a failure/);
  assert.match(chats.note, /the owner\s+replied to those messages/);
});

test("the day's chats: new chats by platform, messages, and who is waiting, as of the day's end", () => {
  const isTestConversation = makeIsTestConversation(["t_owner"]);
  const chats = summarizeChats(
    {
      firstMessages: [{ conversationId: "t_1" }, { conversationId: "web:abc" }, { conversationId: "t_owner" }, { conversationId: "verify-1" }],
      customerMessages: [
        { conversationId: "t_1", count: 4 },
        { conversationId: "t_2", count: 3 },
        { conversationId: "t_owner", count: 9 },
      ],
      botAttempts: [{ channel: "messenger", status: "sent", conversationId: "t_1", count: 4 }],
      recentMessages: [msg("t_2", "customer", "2026-10-30T18:00:00Z"), msg("web:abc", "customer", "2026-10-30T19:00:00Z")],
      conversations: new Map([
        ["t_1", { name: "Nino", platform: "facebook", botEnabled: true }],
        ["web:abc", { name: null, platform: "website", botEnabled: true }],
        ["t_2", { name: "Giorgi", platform: "facebook", botEnabled: false }],
      ]),
    },
    DAY,
    isTestConversation,
  );
  assert.equal(chats.newChats, 2);
  assert.deepEqual(chats.newChatsByPlatform, { facebook: 1, website: 1 });
  assert.equal(chats.chatsWithCustomerMessages, 2);
  assert.equal(chats.customerMessages, 7);
  assert.equal(chats.botReplies.sent, 4);
  assert.equal(chats.waitingForUs.asOf, "2026-10-31 00:00");
  assert.deepEqual(chats.waitingForUs.chats, [
    { name: "Giorgi", conversationId: "t_2", lastCustomerMessageAt: "2026-10-30 22:00", waitingMinutes: 120, botOn: false },
    { name: null, conversationId: "web:abc", lastCustomerMessageAt: "2026-10-30 23:00", waitingMinutes: 60, botOn: true, platform: "website" },
  ]);
});

// --- Labels ----------------------------------------------------------------------------------------

const label = (conversationId: string, category: string, iso: string, flags: string[] = []): LabelLite => ({
  conversationId,
  category,
  flags,
  lastMessageAt: at(iso),
  participantName: `name ${conversationId}`,
});

test("labels: the day's categories, plus the last 7 days' issues (category or flag) and hot leads", () => {
  const labels = summarizeLabels(
    [
      label("t_weird", "brand_new_category", "2026-10-30T09:00:00Z"),
      label("t_booked", "sale_booked", "2026-10-30T10:00:00Z"),
      label("t_hot", "hot_lead", "2026-10-30T11:00:00Z", ["leftPhone"]),
      label("t_flagged", "request", "2026-10-30T12:00:00Z", ["issue", "needsReply"]),
      label("t_issue", "issue", "2026-10-27T12:00:00Z"),
      label("t_hot_old", "hot_lead", "2026-10-22T12:00:00Z"), // 8 days before asOf
      label("t_hot_next_day", "hot_lead", "2026-10-31T05:00:00Z"), // after asOf
      label("verify-1", "issue", "2026-10-30T12:00:00Z"),
    ],
    DAY,
    makeIsTestConversation(),
  );
  assert.equal(labels.labeledChatsThatDay, 4);
  assert.deepEqual(Object.entries(labels.byCategory), [
    ["sale_booked", 1],
    ["hot_lead", 1],
    ["request", 1],
    ["brand_new_category", 1],
  ]);
  assert.equal(labels.openIssues.count, 2);
  assert.deepEqual(
    labels.openIssues.chats.map((c) => [c.conversationId, c.lastMessageAt, c.flags]),
    [
      ["t_flagged", "2026-10-30 16:00", ["issue", "needsReply"]],
      ["t_issue", "2026-10-27 16:00", []],
    ],
  );
  assert.deepEqual(labels.hotLeads, {
    count: 1,
    chats: [{ name: "name t_hot", conversationId: "t_hot", lastMessageAt: "2026-10-30 15:00", flags: ["leftPhone"] }],
  });
});

test("labels: at most 8 chats per list, the count still says how many", () => {
  const many = Array.from({ length: 11 }, (_, i) => label(`t_${i}`, "hot_lead", `2026-10-30T${String(i + 2).padStart(2, "0")}:00:00Z`));
  const labels = summarizeLabels(many, DAY, makeIsTestConversation());
  assert.equal(labels.hotLeads.count, 11);
  assert.equal(labels.hotLeads.chats.length, 8);
  assert.equal(labels.hotLeads.chats[0].conversationId, "t_10", "newest first");
});

// --- Ads -------------------------------------------------------------------------------------------

const SCOPE: ScopeInputs = {
  overrides: new Map<string, boolean | null>([
    ["E", true],
    ["F", false],
    ["A", null],
  ]),
  mirrorAds: [
    { campaignId: "G", story: "111_7" }, // archived since: only the synced copy knows it
    { campaignId: "A", story: "222_x" }, // A is listed live, so its live ads decide
    { campaignId: "H", story: null }, // unknown to Meta, no post: unattributed, not TNLU's
  ],
  pageId: "111",
};
const LIVE_ADS = [
  { campaignId: "A", story: "111_1" },
  { campaignId: "A", story: "111_2" },
  { campaignId: "B", story: "222_9" },
  { campaignId: "C", story: "111_3" },
  { campaignId: "C", story: "222_4" },
  { campaignId: "D", story: null },
  { campaignId: "E", story: "222_5" },
  { campaignId: "F", story: "111_6" },
];

test("TNLU campaigns: get_live_ad_results' rule, with the synced ads for campaigns Meta no longer lists", () => {
  assert.deepEqual([...tnluCampaignIds(LIVE_ADS, SCOPE)].sort(), ["A", "D", "E", "G"]);
  assert.throws(() => tnluCampaignIds(LIVE_ADS, { ...SCOPE, pageId: null }), /META_PAGE_ID is not set/);
});

test("campaign days: TNLU's campaigns and total, everyone else's spend as one number", () => {
  const rows: CampaignDay[] = [
    { campaignId: "G", name: "old", spendUsd: 2.5, impressions: 10, chats: 0 },
    { campaignId: "A", name: "solar", spendUsd: 5.123, impressions: 1000, chats: 3 },
    { campaignId: "B", name: "other shop", spendUsd: 4, impressions: 500, chats: 9 },
  ];
  const tnlu = new Set(["A", "G"]);
  assert.deepEqual(summarizeCampaignDays(rows, (id) => tnlu.has(id)), {
    spendUsd: 7.62,
    impressions: 1010,
    chats: 3,
    costPerChatUsd: 2.54,
    campaigns: [
      { campaignId: "A", name: "solar", spendUsd: 5.12, impressions: 1000, chats: 3, costPerChatUsd: 1.71 },
      { campaignId: "G", name: "old", spendUsd: 2.5, impressions: 10, chats: 0, costPerChatUsd: null },
    ],
    otherBusinessesSpendUsd: 4,
  });
});

test("billing: Meta's cents as dollars, balance is what is not charged yet", () => {
  const billing = summarizeBilling({
    balance: "1234",
    amount_spent: "56789",
    currency: "USD",
    funding_source_details: { display_string: "Visa *4242" },
  });
  assert.equal(billing.unbilledDueUsd, 12.34);
  assert.equal(billing.amountSpentUsd, 567.89);
  assert.equal(billing.fundingSource, "Visa *4242");
  assert.equal(billing.scope, "whole shared ad account", "the account is shared: not TNLU's own spend");
  assert.match(billing.note, /other businesses share — not TNLU's alone/);
  assert.match(billing.note, /NOT money left/);
  assert.match(billing.note, /Billing page/);
  assert.ok(!("warning" in billing));

  const sparse = summarizeBilling({ currency: "EUR", balance: "" });
  assert.equal(sparse.unbilledDueUsd, null);
  assert.equal(sparse.amountSpentUsd, null);
  assert.equal(sparse.fundingSource, null);
  assert.match(String(sparse.warning), /bills in EUR/);
});

/** The account's ads as Meta lists them now (archived included), for what delivers and whose campaign is whose. */
const ACCOUNT_ADS: AccountAd[] = [
  { id: "ad1", name: "solar video", status: "ACTIVE", effectiveStatus: "ACTIVE", campaignId: "A", story: "111_1" },
  { id: "ad2", name: "solar b", status: "ACTIVE", effectiveStatus: "ADSET_PAUSED", campaignId: "A", story: "111_2" },
  { id: "ad3", name: "other shop", status: "ACTIVE", effectiveStatus: "ACTIVE", campaignId: "B", story: "222_9" },
  { id: "ad4", name: "wifi", status: "PAUSED", effectiveStatus: "PAUSED", campaignId: "C", story: "111_3" },
  { id: "ad5", name: "other in C", status: "ACTIVE", effectiveStatus: "ACTIVE", campaignId: "C", story: "222_4" },
  { id: "ad6", name: "no post", status: "ACTIVE", effectiveStatus: "ACTIVE", campaignId: "D", story: null },
  { id: "ad7", name: "marked TNLU", status: "ACTIVE", effectiveStatus: "ACTIVE", campaignId: "E", story: "222_5" },
  { id: "ad8", name: "marked other", status: "ACTIVE", effectiveStatus: "ACTIVE", campaignId: "F", story: "111_6" },
  { id: "ad9", name: "old solar", status: "ARCHIVED", effectiveStatus: "ARCHIVED", campaignId: "A", story: "111_9" },
];

test("delivering now: get_delivery_status' per-ad rule, archived ads out of the counts", () => {
  assert.deepEqual(deliveringFromAds(ACCOUNT_ADS, SCOPE), {
    summary:
      "TNLU: 2 of 4 ads are delivering right now; 3 are switched on (toggle ON in Ads Manager), 1 of them held back " +
      "(paused campaign or ad set, review, billing): get_delivery_status says why.",
    delivering: [
      { id: "ad1", name: "solar video" },
      { id: "ad7", name: "marked TNLU" },
    ],
  });
  // The same read also tells whose campaign is whose, as the separate story read did.
  assert.deepEqual([...tnluCampaignIds(ACCOUNT_ADS, SCOPE)].sort(), ["A", "D", "E", "G"]);
  assert.match(deliveringFromAds([], SCOPE).summary, /^TNLU: 0 of 0 ads are delivering right now; 0 are switched on \(toggle ON in Ads Manager\)\.$/);
});

/** Fake Meta reads that record each Graph read get_today would make. */
function fakeMeta(overrides: Partial<MetaReads> = {}): MetaReads & { calls: string[] } {
  const calls: string[] = [];
  const reads: MetaReads = {
    async campaignInsights() {
      calls.push("insights");
      return [
        { campaignId: "A", name: "solar", spendUsd: 3.2, impressions: 800, chats: 4 },
        { campaignId: "B", name: "other shop", spendUsd: 1, impressions: 90, chats: 0 },
      ];
    },
    async accountAds() {
      calls.push("ads, live");
      return ACCOUNT_ADS;
    },
    async adStories() {
      calls.push("ads, up to 5 min old");
      return LIVE_ADS;
    },
    async billing() {
      calls.push("billing");
      return { balance: "500", amount_spent: "100000", currency: "USD" };
    },
  };
  return Object.assign(reads, overrides, { calls });
}

function adsDeps(meta: MetaReads | null, extra: Partial<AdsDeps> = {}): AdsDeps & { dbCalls: string[] } {
  const dbCalls: string[] = [];
  return {
    meta,
    scopeInputs: async () => SCOPE,
    dbDay: async (day) => {
      dbCalls.push(day);
      return summarizeCampaignDays([{ campaignId: "A", name: "solar", spendUsd: 12.07, impressions: 3000, chats: 20 }], () => true);
    },
    // 13:45 on the 30th in Tbilisi: today's sync has run.
    lastAdsSyncStart: async () => at("2026-10-30T09:45:00Z"),
    dbCalls,
    ...extra,
  };
}

const TODAY = resolveDay("today", at("2026-10-30T10:00:00Z"));

/** One field of the (union-typed) ads section, read without narrowing it first. */
const get = (value: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>((current, key) => (current as Record<string, unknown> | null | undefined)?.[key], value);

test("ads, live: TNLU's spend for the day, what delivers now (today only) and billing", async () => {
  const today = await buildAdsSection(TODAY, adsDeps(fakeMeta()));
  assert.equal(today.live, true);
  assert.equal(get(today, "spendUsd"), 3.2);
  assert.deepEqual(get(today, "campaigns"), [
    { campaignId: "A", name: "solar", spendUsd: 3.2, impressions: 800, chats: 4, costPerChatUsd: 0.8 },
  ]);
  assert.equal(get(today, "otherBusinessesSpendUsd"), 1);
  assert.deepEqual(get(today, "deliveringNow", "delivering"), [
    { id: "ad1", name: "solar video" },
    { id: "ad7", name: "marked TNLU" },
  ]);
  assert.match(String(get(today, "deliveringNow", "summary")), /^TNLU: 2 of 4 ads are delivering right now/);
  assert.equal(get(today, "billing", "unbilledDueUsd"), 5);
  assert.equal(get(today, "billing", "amountSpentUsd"), 1000);
  assert.equal(get(today, "billing", "scope"), "whole shared ad account");

  const past = await buildAdsSection(DAY, adsDeps(fakeMeta()));
  assert.equal(past.live, true);
  assert.equal(get(past, "deliveringNow"), undefined, "what delivers now means nothing for a past day");
});

test("ads, Graph budget: one /ads read per call (fresh today, up to 5 min old for a past day), 3 calls in all", async () => {
  const today = fakeMeta();
  await buildAdsSection(TODAY, adsDeps(today));
  assert.deepEqual([...today.calls].sort(), ["ads, live", "billing", "insights"]);

  const past = fakeMeta();
  await buildAdsSection(DAY, adsDeps(past));
  assert.deepEqual([...past.calls].sort(), ["ads, up to 5 min old", "billing", "insights"]);
});

test("ads, Meta failing: the synced copy instead, billing and delivery keep their own result", async () => {
  const deps = adsDeps(
    fakeMeta({
      async campaignInsights() {
        throw new Error("(#17) User request limit reached https://graph.facebook.com/v21.0/x?access_token=EAAsecret&fields=spend");
      },
    }),
  );
  const result = await buildAdsSection(DAY, deps);
  assert.equal(result.live, false);
  const error = String(get(result, "error"));
  assert.match(error, /User request limit reached/);
  assert.ok(!error.includes("EAAsecret") && error.includes("access_token=***"));
  assert.match(String(get(result, "fromDb", "source")), /^ad_insight_daily/);
  assert.equal(get(result, "fromDb", "spendUsd"), 12.07);
  assert.equal(get(result, "fromDb", "partial"), undefined, "a past day is whole");
  assert.deepEqual(deps.dbCalls, ["2026-10-30"]);
  assert.equal(get(result, "billing", "unbilledDueUsd"), 5);

  // A read that throws before returning a promise is still just a failed read.
  const syncThrow = await buildAdsSection(
    DAY,
    adsDeps(
      fakeMeta({
        billing: (() => {
          throw new Error("META_DEDICATED_AD_ACCOUNT_ID is not set.");
        }) as MetaReads["billing"],
      }),
    ),
  );
  assert.equal(syncThrow.live, true);
  assert.deepEqual(get(syncThrow, "billing"), { error: "META_DEDICATED_AD_ACCOUNT_ID is not set." });

  // Today's one /ads read failing: no delivery status and no attribution, so spend comes from the synced copy.
  const noAds = await buildAdsSection(TODAY, adsDeps(fakeMeta({ accountAds: async () => Promise.reject(new Error("rate limited")) })));
  assert.equal(noAds.live, false);
  assert.deepEqual(get(noAds, "deliveringNow"), { error: "rate limited" });
  assert.equal(get(noAds, "fromDb", "spendUsd"), 12.07);
  assert.equal(get(noAds, "billing", "unbilledDueUsd"), 5);
});

test("ads, Meta silent: a timeout is a failed read, not a hung tool", async () => {
  const hanging = fakeMeta({ campaignInsights: () => new Promise<CampaignDay[]>(() => undefined) });
  const started = Date.now();
  const result = await buildAdsSection(DAY, adsDeps(hanging, { timeoutMs: 30 }));
  assert.ok(Date.now() - started < 2_000);
  assert.equal(result.live, false);
  assert.match(String(get(result, "error")), /insights: Meta did not answer within/);
});

test("ads, today without Meta: the synced copy's today so far, labelled partial and as of its sync", async () => {
  const deps = adsDeps(fakeMeta({ campaignInsights: async () => Promise.reject(new Error("down")) }));
  const result = await buildAdsSection(TODAY, deps);
  assert.equal(result.live, false);
  assert.equal(get(result, "fromDb", "spendUsd"), 12.07);
  assert.equal(get(result, "fromDb", "partial"), true);
  assert.equal(get(result, "fromDb", "asOf"), "2026-10-30 13:45");
  assert.match(String(get(result, "fromDb", "note")), /Today so far from the synced copy, NOT live/);
  assert.deepEqual(deps.dbCalls, ["2026-10-30"]);
});

test("ads, today with no ads sync since Tbilisi midnight: spend is unknown — never 0", async () => {
  for (const started of [at("2026-10-29T19:55:00Z"), null]) {
    // 23:55 on the 29th in Tbilisi: that sync's "today" was the 29th.
    const deps = adsDeps(fakeMeta({ campaignInsights: async () => Promise.reject(new Error("down")) }), {
      lastAdsSyncStart: async () => started,
    });
    const result = await buildAdsSection(TODAY, deps);
    assert.equal(result.live, false);
    assert.equal(get(result, "fromDb", "spendUsd"), null);
    assert.match(String(get(result, "fromDb", "note")), /not 0/);
    assert.deepEqual(deps.dbCalls, [], "no rows for today would read as $0");
  }
});

test("ads, Meta switched off: skipped, from the synced copy, no Meta call at all", async () => {
  const result = await buildAdsSection(DAY, adsDeps(null));
  assert.equal(result.live, false);
  assert.equal(get(result, "skipped"), true);
  assert.equal(get(result, "fromDb", "spendUsd"), 12.07);
  assert.equal(get(result, "billing"), undefined);

  const today = await buildAdsSection(TODAY, adsDeps(null));
  assert.equal(get(today, "fromDb", "partial"), true);
  assert.equal(get(today, "fromDb", "spendUsd"), 12.07);
});

test("errorText masks an access token wherever it appears", () => {
  assert.equal(errorText(new Error("GET /me?access_token=abc123&x=1 failed")), "GET /me?access_token=***&x=1 failed");
  assert.equal(errorText("plain"), "plain");
});

// --- Stock, freshness ------------------------------------------------------------------------------

test("low stock: active products at 2 or fewer, offers in complete sets, out of stock flagged", () => {
  assert.deepEqual(
    lowStock([
      { sku: "wifi-indoor", name: "WiFi camera", stockQty: 2, isActive: true, kind: "item" },
      { sku: "solar-4g", name: "Solar camera", stockQty: 8, isActive: true, kind: "item" },
      { sku: "kit", name: "Solar kit", stockQty: 0, isActive: true, kind: "offer" },
      { sku: "dash-cam", name: "Dash cam", stockQty: 0, isActive: false, kind: "item" },
      { sku: "4g-ups", name: "4G camera", stockQty: -1, isActive: true, kind: "item" },
    ]),
    [
      { name: "4G camera", sku: "4g-ups", stockQty: -1, outOfStock: true },
      { name: "Solar kit", sku: "kit", stockQty: 0, outOfStock: true, offer: true },
      { name: "WiFi camera", sku: "wifi-indoor", stockQty: 2 },
    ],
  );
});

test("freshness: each sync's last success on the Tbilisi clock, and its age", () => {
  assert.deepEqual(
    freshnessOf([
      { syncType: "ads", status: "success", lastSuccessAt: at("2026-10-31T01:50:28Z"), ageMinutes: { sinceLastSuccess: 30 } },
      { syncType: "conversations", status: "running", lastSuccessAt: null, ageMinutes: { sinceLastSuccess: null } },
    ]),
    {
      ads: { lastSuccess: "2026-10-31 05:50", ageMinutes: 30 },
      conversations: { lastSuccess: null, ageMinutes: null, newestRun: "running" },
    },
  );
});

test("sync types: the Meta syncs first in their usual order, then every other type alphabetically", () => {
  assert.deepEqual(sortSyncTypes(["westore", "ads", "chat_labels", "page", "conversations"]), [
    "page",
    "ads",
    "conversations",
    "chat_labels",
    "westore",
  ]);
});
