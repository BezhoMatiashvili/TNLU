import { test } from "node:test";
import assert from "node:assert/strict";
import { buildFxBook } from "@/lib/fx/core";
import {
  adHorizon,
  adsDailyPoints,
  buildAdsView,
  formatNativeSpend,
  perUnit,
  primaryCurrency,
  rateCaption,
  summarizeAds,
  windowToDayRange,
  type AdDayRow,
} from "./ads";
import { makeIsTest, makeIsTestConversation } from "./filters";
import { formatGel, formatRate, formatShortDate } from "./format";
import { HOME_LABELS } from "./labels";
import { toDashOrder, type OrderRow } from "./orders";
import { resolvePeriod } from "./period";

const NOW = new Date("2026-10-30T10:00:00Z");
const TRACKING = new Date("2026-10-24T09:00:00Z");

const row = (over: Partial<AdDayRow> = {}): AdDayRow => ({
  day: "2026-10-28",
  campaignId: "c1",
  currency: "USD",
  accountTz: "Asia/Tbilisi",
  scope: "tnlu",
  spend: 10,
  impressions: 100,
  clicks: 5,
  metaChats: 3,
  formLeads: 0,
  ...over,
});
const RANGE = { from: "2026-10-24", toExclusive: "2026-10-31", days: 7 };

test("a window's ad days: midnight ends stop the day before, a mid-day end includes that day", () => {
  assert.deepEqual(windowToDayRange({ gte: new Date("2026-10-23T20:00:00Z"), lt: NOW }), {
    from: "2026-10-24",
    toExclusive: "2026-10-31",
    days: 7,
  });
  assert.deepEqual(windowToDayRange({ gte: new Date("2026-09-30T20:00:00Z"), lt: new Date("2026-10-23T20:00:00Z") }), {
    from: "2026-10-01",
    toExclusive: "2026-10-24",
    days: 23,
  });
  const empty = new Date("2026-10-23T20:00:00Z");
  assert.equal(windowToDayRange({ gte: empty, lt: empty }).days, 0);
});

test("one ad query covers the 90-day prior window and six months of P&L", () => {
  assert.deepEqual(adHorizon(NOW), { fromDay: "2026-05-01", toDayExclusive: "2026-10-31" });
});

test("scope split reconciles to the account total; lari per day at that day's rate", () => {
  const book = buildFxBook({ USD: { "2026-10-27": 2.6, "2026-10-29": 2.5957 } }, {});
  const rows = [
    row({ spend: 10 }),
    row({ day: "2026-10-29", campaignId: "c2", spend: 5, metaChats: 1 }),
    row({ scope: "other", spend: 7, campaignId: "x" }),
    row({ scope: "unattributed", spend: 3, campaignId: "y" }),
    row({ day: "2026-10-20", spend: 99 }), // outside the range
  ];
  const s = summarizeAds(rows, RANGE, book);
  assert.deepEqual(s.tnlu.native, { USD: 15 });
  assert.equal(s.tnlu.gel, 38.98, "10 × 2.6 (the 27th's rate carried to the 28th) + 5 × 2.5957");
  assert.equal(s.tnlu.metaChats, 4);
  assert.equal(s.other.gel, 18.2);
  assert.equal(s.unattributed.gel, 7.8);
  assert.equal(s.tnlu.native.USD + s.other.native.USD + s.unattributed.native.USD, s.total.native.USD);
  assert.deepEqual(
    s.campaigns.map((c) => [c.campaignId, c.gel]),
    [
      ["c1", 26],
      ["c2", 12.98],
    ],
  );
  assert.equal(s.tnlu.quality.latestRate?.rateDay, "2026-10-29");
});

test("no rate means lari unknown (null), never 0; native spend still shows; quiet days need no rate", () => {
  const none = buildFxBook({}, {});
  const s = summarizeAds([row({ spend: 12.5 }), row({ day: "2026-10-29", spend: 0 })], RANGE, none);
  assert.equal(s.tnlu.gel, null);
  assert.deepEqual(s.tnlu.native, { USD: 12.5 });
  assert.deepEqual(
    s.tnlu.quality.missing.map((m) => m.day),
    ["2026-10-28"],
  );
  const manual = summarizeAds([row({ spend: 10 })], RANGE, buildFxBook({}, { USD: 2.7 }));
  assert.equal(manual.tnlu.gel, 27);
  assert.equal(manual.tnlu.quality.manualDays, 1);
});

test("without META_PAGE_ID TNLU's spend is unknown, not 'everything'", () => {
  const s = summarizeAds([row({ spend: 10 })], RANGE, buildFxBook({}, { USD: 2.7 }), false);
  assert.equal(s.scopeKnown, false);
  assert.equal(s.tnlu.gel, null);
});

test("daily points: lari per bucket, null where a day has no rate, native in the main currency", () => {
  const period = resolvePeriod("7d", NOW, TRACKING);
  const book = buildFxBook({ USD: { "2026-10-28": 2.6 } }, {});
  const rows = [row({ day: "2026-10-27", spend: 4 }), row({ spend: 10 }), row({ scope: "other", spend: 50 })];
  assert.equal(primaryCurrency(rows), "USD");
  const points = adsDailyPoints(rows, period.chart, book, "USD");
  const byKey = new Map(points.map((p) => [p.key, p]));
  assert.equal(points.length, 14);
  assert.equal(byKey.get("2026-10-27")!.spendGel, null, "no rate on or before the 27th");
  assert.equal(byKey.get("2026-10-27")!.spendNative, 4);
  assert.equal(byKey.get("2026-10-28")!.spendGel, 26, "other businesses' spend is not TNLU's");
  assert.equal(byKey.get("2026-10-28")!.metaChats, 3);
  assert.equal(byKey.get("2026-10-29")!.spendGel, 0);
});

test("money words: native side by side, rate caption, per-unit costs", () => {
  assert.equal(formatNativeSpend({ USD: 30.37 }), "$30.37");
  const both = formatNativeSpend({ USD: 30.37, EUR: 4 });
  assert.ok(both.includes(" + ") && both.includes("$30.37"));
  const book = buildFxBook({ USD: { "2026-10-29": 2.5957 } }, {});
  const s = summarizeAds([row({ day: "2026-10-29" })], RANGE, book);
  assert.deepEqual(rateCaption(s.tnlu.quality), {
    rate: formatRate(2.5957),
    source: HOME_LABELS.ads.rateSourceOn(HOME_LABELS.ads.rateSource.nbg, formatShortDate("2026-10-29")),
  });
  assert.equal(perUnit(27, 3), 9);
  assert.equal(perUnit(null, 3), null);
  assert.equal(perUnit(27, 0), null);
});

test("ads view: ad-only figures use the raw window, anything per order the clipped one", () => {
  const period = resolvePeriod("30d", NOW, TRACKING);
  const book = buildFxBook({}, { USD: 2.7 });
  const ads = {
    fromDay: "2026-05-01",
    toDayExclusive: "2026-10-31",
    pageIdMissing: false,
    rows: [row({ day: "2026-10-05", spend: 20, metaChats: 4 }), row({ day: "2026-10-28", spend: 10, metaChats: 2 })],
  };
  const isTest = makeIsTest([], []);
  const order = (over: Partial<OrderRow>) =>
    toDashOrder(
      {
        id: over.id ?? "o",
        orderNumber: 1,
        conversationId: null,
        channel: "messenger",
        source: "bot",
        status: "pending",
        customerName: "a",
        customerPhone: "5",
        deliveryAddress: "თბილისი",
        totalGel: 250,
        createdAt: new Date("2026-10-26T08:00:00Z"),
        updatedAt: new Date("2026-10-26T08:00:00Z"),
        deliveredAt: null,
        cancelledAt: null,
        items: [],
        ...over,
      },
      isTest,
    );
  const orders = [
    order({ id: "o1", conversationId: "t_a", status: "delivered", deliveredAt: NOW }),
    order({ id: "o2" }),
    order({ id: "o3", conversationId: "t_z" }),
  ];
  const starts = new Map([
    ["t_a", new Date("2026-10-25T08:00:00Z")],
    ["t_b", new Date("2026-10-26T08:00:00Z")],
    ["t_c", new Date("2026-10-05T08:00:00Z")], // before tracking: not in the order cohort
    ["verify-x", new Date("2026-10-27T08:00:00Z")],
  ]);
  const vm = buildAdsView({
    period,
    ads,
    book,
    orders,
    chatStarts: starts,
    isTestConversation: makeIsTestConversation([]),
    extras: {
      campaignInfo: new Map([["c1", { name: "Solar 250", status: "ACTIVE" }]]),
      activeTnluCampaigns: 1,
      followers: { now: 1200, change30d: 15 },
    },
  });
  const eff = Object.fromEntries(vm.efficiency.map((e) => [e.key, e.gel]));
  assert.equal(eff.costPerChat, 13.5, "81 ₾ over the whole 30 days ÷ 6 Meta chats");
  assert.equal(eff.costPerOrder, 9, "27 ₾ since tracking ÷ 3 booked orders");
  assert.equal(eff.costPerDelivered, 27, "27 ₾ ÷ the one cohort order now delivered");
  assert.deepEqual(
    vm.funnel.map((f) => f.value),
    [2, 1, 1],
  );
  assert.equal(vm.spend.gel, 81);
  assert.equal(vm.spend.text, formatGel(81));
  assert.equal(vm.campaigns[0].name, "Solar 250");
  assert.equal(vm.campaigns[0].statusText, HOME_LABELS.ads.campaignStatus.ACTIVE);
  assert.equal(vm.campaigns[0].href, "/campaigns/c1");
  assert.ok(vm.more.some((m) => m.key === "followersChange" && m.valueText === "+15"));
  assert.ok(vm.notes.includes(HOME_LABELS.ads.restated));
  assert.ok(vm.notes.includes(HOME_LABELS.notes.trackingSince(formatShortDate("2026-10-24"))), "the funnel starts at tracking");
  assert.equal(vm.daily.currency, "USD");
  assert.deepEqual(JSON.parse(JSON.stringify(vm)), vm);
});
