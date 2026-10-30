import { test } from "node:test";
import assert from "node:assert/strict";
import { makeIsTest } from "./filters";
import { formatGel, formatShortDate } from "./format";
import { HOME_LABELS } from "./labels";
import {
  bookedIn,
  buildSalesView,
  cashIn,
  deliveryZoneOf,
  lostIn,
  missingDetailsOf,
  ordersByConversation,
  ordersHorizon,
  salesTrendPoints,
  sumGel,
  toDashOrder,
  type DashOrder,
  type OrderRow,
} from "./orders";
import { resolvePeriod } from "./period";

const NOW = new Date("2026-10-30T10:00:00Z"); // 14:00 in Tbilisi
const TRACKING = new Date("2026-10-24T09:00:00Z"); // floored to 2026-10-23T20:00Z
const isTest = makeIsTest(["t_owner"], [148]);

let seq = 0;
function row(over: Partial<OrderRow> = {}): OrderRow {
  seq += 1;
  return {
    id: `o${seq}`,
    orderNumber: 1000 + seq,
    conversationId: `t_${seq}`,
    channel: "messenger",
    source: "bot",
    status: "pending",
    customerName: "სახელი",
    customerPhone: "555000000",
    deliveryAddress: "თბილისი, ვაკე",
    totalGel: "250.00",
    createdAt: new Date("2026-10-27T08:00:00Z"),
    updatedAt: new Date("2026-10-27T08:00:00Z"),
    deliveredAt: null,
    cancelledAt: null,
    items: [{ productId: "solar", quantity: 1, unitPriceGel: "250.00", bundleContents: null }],
    ...over,
  };
}
const dash = (over: Partial<OrderRow> = {}): DashOrder => toDashOrder(row(over), isTest);

test("a row is classified once, with details as flags and money as numbers", () => {
  const o = dash({ customerPhone: " ", deliveryAddress: null, totalGel: { toString: () => "249.50" } as unknown });
  assert.equal(o.outcome, "pending");
  assert.equal(o.totalGel, 249.5);
  assert.deepEqual(o.missing, ["phone", "address"]);
  assert.equal(o.zone, "unknown");
  assert.equal(o.lines[0].unitPriceGel, 250);
  assert.equal(dash({ source: "analysis-backfill", status: "delivered" }).reason, "backfill");
  assert.equal(dash({ orderNumber: 148 }).reason, "test");
  assert.equal(dash({ conversationId: "t_owner" }).reason, "test");
  assert.equal(dash({ conversationId: null, channel: "walk-in" }).outcome, "pending", "no chat is not a test");
  assert.deepEqual(missingDetailsOf({ customerName: "a", customerPhone: "5", deliveryAddress: "b" }), []);
});

test("delivery zone: Tbilisi by name or district, a street named after a city is not that city", () => {
  assert.equal(deliveryZoneOf("თბილისი, სანზონა, გლინკას 37"), "tbilisi");
  assert.equal(deliveryZoneOf("ლისზე, კორპუსი 4"), "tbilisi");
  assert.equal(deliveryZoneOf("tbilisi, vake"), "tbilisi");
  assert.equal(deliveryZoneOf("ხულო, ცენტრი"), "region");
  assert.equal(deliveryZoneOf("თბილისის ქ. 5, ბათუმი"), "region");
  assert.equal(deliveryZoneOf("  "), "unknown");
});

test("the order horizon reaches six Tbilisi months or 181 days back, whichever is earlier", () => {
  // 1 May 00:00 Tbilisi is earlier than now − 181 days (2 May 10:00Z).
  assert.equal(ordersHorizon(NOW).toISOString(), "2026-04-30T20:00:00.000Z");
});

test("slices: booked by creation, cash by delivery date, lost by creation", () => {
  const window = { gte: new Date("2026-10-23T20:00:00Z"), lt: NOW };
  const orders = [
    dash({ status: "pending" }),
    dash({ status: "delivered", deliveredAt: new Date("2026-10-28T12:00:00Z"), createdAt: new Date("2026-10-20T08:00:00Z") }),
    dash({ status: "delivered", deliveredAt: null, updatedAt: new Date("2026-10-29T08:00:00Z") }),
    dash({ status: "lost", source: "bot-safety-net-lost", totalGel: "130" }),
    dash({ status: "cancelled", source: "bot-safety-net-lost", totalGel: "150" }),
    dash({ status: "cancelled" }),
    dash({ status: "cancelled", source: "bot-safety-net-booked" }),
    dash({ status: "delivered", source: "analysis-backfill", deliveredAt: new Date("2026-10-28T12:00:00Z") }),
  ];
  assert.equal(bookedIn(orders, window).length, 2, "the delivered order created on 20 Oct is outside");
  assert.deepEqual(
    cashIn(orders, window).map((o) => o.orderNumber),
    [orders[1].orderNumber, orders[2].orderNumber],
    "cash is dated by deliveredAt (else updatedAt), backfill never counts",
  );
  assert.equal(sumGel(lostIn(orders, window)), 280, "open and dismissed lost sales are both lost demand");
  assert.equal(sumGel([{ totalGel: 83.33 }, { totalGel: 83.33 }, { totalGel: 83.34 }]), 250);
  const byConv = ordersByConversation(orders);
  assert.equal(byConv.has(orders[6].conversationId!), false, "recovered rows are superseded duplicates");
  assert.equal(byConv.has(orders[7].conversationId!), false, "excluded rows never convert a chat");
});

test("trend: per Tbilisi day by outcome, only inside the chart, tracking flagged", () => {
  const period = resolvePeriod("7d", NOW, TRACKING);
  const orders = [
    dash({ createdAt: new Date("2026-10-29T19:59:59Z") }), // 23:59 on the 29th, Tbilisi
    dash({ createdAt: new Date("2026-10-29T20:00:00Z"), status: "delivered", deliveredAt: NOW }), // the 30th
    dash({ createdAt: new Date("2026-10-30T09:00:00Z"), status: "lost", source: "bot-safety-net-lost", totalGel: "130" }),
    dash({ createdAt: new Date("2026-10-30T09:30:00Z"), status: "cancelled", source: "bot-safety-net-booked" }),
    dash({ createdAt: new Date("2026-10-30T11:00:00Z") }), // after "now": not drawn
    dash({ createdAt: new Date("2026-10-10T09:00:00Z") }), // before the 14-day chart
  ];
  const points = salesTrendPoints(orders, period.chart);
  assert.equal(points.length, 14);
  const byKey = new Map(points.map((p) => [p.key, p]));
  assert.equal(byKey.get("2026-10-29")!.pending, 1);
  assert.equal(byKey.get("2026-10-30")!.delivered, 1);
  assert.equal(byKey.get("2026-10-30")!.lost, 1);
  assert.equal(byKey.get("2026-10-30")!.lostGel, 130);
  assert.equal(byKey.get("2026-10-30")!.cancelled, 0, "a recovered row is not a cancellation");
  assert.equal(byKey.get("2026-10-30")!.pending, 0);
  assert.equal(byKey.get("2026-10-30")!.partial, true);
  assert.equal(byKey.get("2026-10-23")!.tracked, false, "the day before tracking has no orders by definition");
  assert.equal(byKey.get("2026-10-24")!.tracked, true);
  assert.equal(byKey.get("2026-10-23")!.inPeriod, false);
  const total = points.reduce((s, p) => s + p.delivered + p.pending + p.cancelled + p.lost, 0);
  assert.equal(total, 3);
});

test("sales view: clipped to tracking, prior hidden, mix labelled, notes and JSON-safe", () => {
  const period = resolvePeriod("30d", NOW, TRACKING);
  const orders = [
    dash({ totalGel: "250", source: "bot" }),
    dash({ totalGel: "150", source: "dashboard", channel: "phone", status: "delivered", deliveredAt: NOW }),
    dash({ totalGel: "250", source: "unknown-writer", createdAt: new Date("2026-10-10T08:00:00Z") }), // before tracking
    dash({ source: "analysis-backfill", status: "delivered", createdAt: new Date("2026-10-12T08:00:00Z") }),
    dash({ orderNumber: 148, createdAt: new Date("2026-10-28T08:00:00Z") }),
  ];
  const vm = buildSalesView(orders, period);
  assert.equal(vm.totals.booked, 2, "the 10 Oct order is before tracking started");
  assert.equal(vm.totals.bookedGel, 400);
  assert.equal(vm.aov.gel, 200);
  assert.equal(vm.aov.delta, null, "the prior window reaches before tracking: no comparison");
  assert.deepEqual(
    vm.mix.bySource.map((r) => [r.label, r.valueText]),
    [
      [HOME_LABELS.sales.source.bot, `1 · ${formatGel(250)}`],
      [HOME_LABELS.sales.source.dashboard, `1 · ${formatGel(150)}`],
    ],
  );
  assert.equal(vm.mix.byChannel.find((r) => r.key === "phone")?.label, "ტელეფონი");
  assert.ok(vm.notes.includes(HOME_LABELS.notes.trackingSince(formatShortDate("2026-10-24"))));
  assert.ok(vm.notes.includes(HOME_LABELS.notes.backfillExcluded(1)));
  assert.ok(vm.notes.includes(HOME_LABELS.notes.testExcluded(1)));
  assert.equal(vm.unit, "day");
  assert.equal(vm.empty, false);
  assert.ok(vm.table.rows.every((r) => r.cells.length === vm.table.columns.length));
  assert.deepEqual(JSON.parse(JSON.stringify(vm)), vm, "the view model crosses into client props unchanged");
});

test("90 days roll up into ISO weeks", () => {
  const period = resolvePeriod("90d", NOW, TRACKING);
  const vm = buildSalesView([dash({ createdAt: new Date("2026-10-27T08:00:00Z") })], period);
  assert.equal(vm.unit, "week");
  assert.equal(vm.title, HOME_LABELS.sales.chartTitleWeekly);
  const week = vm.points.find((p) => p.key === "2026-10-26");
  assert.equal(week?.pending, 1);
  assert.equal(week?.title, HOME_LABELS.sales.weekOf(week!.label));
});
