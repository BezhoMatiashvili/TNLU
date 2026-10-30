import { test } from "node:test";
import assert from "node:assert/strict";
import { buildFxBook } from "@/lib/fx/core";
import type { AdDaily, AdDayRow } from "./ads";
import type { Catalog } from "./expand";
import { makeIsTest, makeIsTestConversation } from "./filters";
import { formatGel, formatPct, formatRate } from "./format";
import { buildKpis, type KpiInput, type KpiTileVM } from "./kpis";
import { HOME_LABELS } from "./labels";
import { toDashOrder, type DashOrder, type OrderRow } from "./orders";
import { resolvePeriod } from "./period";
import { computePnl } from "./pnl";

const NOW = new Date("2026-10-30T10:00:00Z");
const TRACKING = new Date("2026-10-24T09:00:00Z");
const EMPTY_CATALOG: Catalog = { byId: new Map(), currentContents: new Map() };

let seq = 0;
function order(over: Partial<OrderRow> = {}): DashOrder {
  seq += 1;
  return toDashOrder(
    {
      id: `o${seq}`,
      orderNumber: 1000 + seq,
      conversationId: null,
      channel: "messenger",
      source: "bot",
      status: "pending",
      customerName: "a",
      customerPhone: "5",
      deliveryAddress: "თბილისი",
      totalGel: 250,
      createdAt: new Date("2026-10-27T08:00:00Z"),
      updatedAt: new Date("2026-10-27T08:00:00Z"),
      deliveredAt: null,
      cancelledAt: null,
      items: [],
      ...over,
    },
    makeIsTest(),
  );
}
const adRow = (day: string, spend: number, metaChats = 0): AdDayRow => ({
  day,
  campaignId: "c",
  currency: "USD",
  accountTz: "Asia/Tbilisi",
  scope: "tnlu",
  spend,
  impressions: 0,
  clicks: 0,
  metaChats,
  formLeads: 0,
});

function kpiInput(over: Partial<KpiInput> & Pick<KpiInput, "period" | "orders">): KpiInput {
  // As in loadPnl: the P&L's ads come from the same rows, so a missing Page id reaches it too.
  const pnlOf = (window: { gte: Date; lt: Date }) =>
    computePnl({
      window,
      delivered: [],
      catalog: EMPTY_CATALOG,
      costs: new Map(),
      shipments: new Map(),
      ads: { gel: 0, scopeKnown: !(over.ads?.pageIdMissing ?? false) },
      codFeeActualGel: null,
      storage: null,
    });
  const ads: AdDaily = {
    fromDay: "2026-05-01",
    toDayExclusive: "2026-10-31",
    pageIdMissing: false,
    rows: [adRow("2026-10-05", 20, 4), adRow("2026-10-28", 10, 2)],
  };
  return {
    pnl: { current: pnlOf(over.period.day.current), prior: pnlOf(over.period.day.prior) },
    ads,
    book: buildFxBook({}, { USD: 2.7 }),
    chatStarts: new Map(),
    isTestConversation: makeIsTestConversation([]),
    courier: { available: true, inTransit: { parcels: 1, gel: 250, oldestDays: 2 } },
    ...over,
  };
}
const byKey = (tiles: KpiTileVM[]) => Object.fromEntries(tiles.map((t) => [t.key, t]));

test("30 days since a 24 Oct cutover: order figures clipped, ad spend whole, deltas hidden where the prior is untracked", () => {
  const period = resolvePeriod("30d", NOW, TRACKING);
  const orders = [
    order({ conversationId: "t_a", status: "delivered", createdAt: new Date("2026-10-26T08:00:00Z"), deliveredAt: new Date("2026-10-28T08:00:00Z") }),
    order({ conversationId: "t_b" }),
    order({ status: "lost", source: "bot-safety-net-lost", totalGel: 130, createdAt: new Date("2026-10-28T08:00:00Z") }),
    order({ createdAt: new Date("2026-10-10T08:00:00Z") }), // before tracking: never counted
  ];
  const chatStarts = new Map([
    ["t_a", new Date("2026-10-25T08:00:00Z")],
    ["t_b", new Date("2026-10-26T08:00:00Z")],
    ["t_c", new Date("2026-10-05T08:00:00Z")],
    ["t_d", new Date("2026-10-29T08:00:00Z")],
    ["verify-x", new Date("2026-10-27T08:00:00Z")],
  ]);
  const { tiles, notes } = buildKpis(kpiInput({ period, orders, chatStarts }));
  assert.deepEqual(
    tiles.map((t) => t.key),
    ["revenue", "orders", "profit", "adSpend", "costPerSale", "codInTransit", "newChats", "chatToOrder"],
  );
  const k = byKey(tiles);
  assert.equal(k.revenue.value, formatGel(250));
  assert.equal(k.revenue.caption, HOME_LABELS.kpi.revenue.caption(1));
  assert.equal(k.revenue.delta, null, "the prior 30 days are before tracking");
  assert.equal(k.orders.raw, 2);
  assert.equal(k.orders.caption, HOME_LABELS.kpi.orders.caption(formatGel(500), 1));
  assert.equal(k.adSpend.raw, 81, "ad spend alone isn't clipped: 30 USD × 2.7");
  assert.equal(k.adSpend.caption, HOME_LABELS.kpi.adSpend.caption("$30.00", formatRate(2.7), HOME_LABELS.ads.rateSource.manual));
  assert.equal(k.adSpend.delta?.tone, "neutral", "more ad spend is neither good nor bad");
  assert.equal(k.costPerSale.raw, 13.5, "27 ₾ since tracking ÷ 2 orders, not 81 ₾ ÷ 2");
  assert.equal(k.costPerSale.delta, null);
  assert.equal(k.codInTransit.value, formatGel(250));
  assert.equal(k.codInTransit.caption, HOME_LABELS.kpi.codInTransit.caption(1, 2));
  assert.equal(k.newChats.raw, 4, "test chats left out; the raw 30 days");
  assert.equal(k.newChats.caption, HOME_LABELS.kpi.newChats.caption(6));
  assert.equal(k.chatToOrder.value, formatPct(2 / 3), "cohort since tracking: t_a and t_b ordered, t_d not yet");
  assert.equal(k.chatToOrder.caption, HOME_LABELS.kpi.chatToOrder.caption(2, 3));
  assert.equal(k.profit.badge, HOME_LABELS.common.estimateBadge);
  assert.equal(k.revenue.href, "#profit");
  assert.equal(k.revenue.sparkline?.length, period.chart.buckets.length);
  assert.equal(k.revenue.sparkline?.[0], null, "days before tracking are gaps, not zeros");
  assert.ok(notes.includes(HOME_LABELS.notes.priorHidden));
  assert.deepEqual(JSON.parse(JSON.stringify(tiles)), tiles);
});

test("today: order deltas compare with yesterday up to the same hour; day-family deltas are hidden", () => {
  const period = resolvePeriod("today", NOW, TRACKING);
  const orders = [
    order({ createdAt: new Date("2026-10-30T09:00:00Z") }),
    order({ createdAt: new Date("2026-10-29T08:00:00Z") }), // yesterday 12:00, before 14:00
    order({ createdAt: new Date("2026-10-29T11:00:00Z") }), // yesterday 15:00, after the same hour
  ];
  const k = byKey(buildKpis(kpiInput({ period, orders })).tiles);
  assert.equal(k.orders.raw, 1);
  assert.equal(k.orders.delta?.direction, "flat");
  assert.equal(k.adSpend.delta, null);
  assert.equal(k.costPerSale.delta, null);
  assert.equal(k.profit.delta, null);
});

test("without Westore data or a Page id the tiles say so instead of showing 0", () => {
  const period = resolvePeriod("7d", NOW, TRACKING);
  const k = byKey(
    buildKpis(
      kpiInput({
        period,
        orders: [order()],
        courier: { available: false, inTransit: { parcels: 0, gel: 0, oldestDays: null } },
        ads: { fromDay: "2026-05-01", toDayExclusive: "2026-10-31", pageIdMissing: true, rows: [adRow("2026-10-28", 10, 2)] },
      }),
    ).tiles,
  );
  assert.equal(k.codInTransit.emptyState, HOME_LABELS.kpi.codInTransit.unavailable);
  assert.equal(k.codInTransit.raw, null);
  assert.equal(k.adSpend.value, "—");
  assert.equal(k.adSpend.caption, HOME_LABELS.ads.noPageId);
  assert.equal(k.costPerSale.value, "—");
  assert.equal(k.newChats.caption, null);
  assert.equal(k.profit.value, "—");
});

test("no exchange rate: ad spend points to the rate setting and profit can't be computed", () => {
  const period = resolvePeriod("7d", NOW, TRACKING);
  const input = kpiInput({ period, orders: [order()], book: buildFxBook({}, {}) });
  const noRatePnl = computePnl({
    window: period.day.current,
    delivered: [],
    catalog: EMPTY_CATALOG,
    costs: new Map(),
    shipments: new Map(),
    ads: { gel: null, scopeKnown: true },
    codFeeActualGel: null,
    storage: null,
  });
  const k = byKey(buildKpis({ ...input, pnl: { current: noRatePnl, prior: noRatePnl } }).tiles);
  assert.equal(k.adSpend.value, "—");
  assert.equal(k.adSpend.href, "/settings#fx");
  assert.equal(k.adSpend.caption, HOME_LABELS.kpi.adSpend.noRate("$10.00"));
  assert.equal(k.profit.value, "—");
  assert.equal(k.profit.caption, HOME_LABELS.kpi.profit.noRate);
});
