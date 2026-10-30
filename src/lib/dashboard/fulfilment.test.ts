import { test } from "node:test";
import assert from "node:assert/strict";
import type { DashShipment, WestoreFinanceView } from "@/lib/westore/feed";
import { makeIsTest } from "./filters";
import {
  buildDeliveryView,
  buildPipeline,
  codFeeOf,
  currentShipments,
  deliveryCostOf,
  deliveryNumbers,
  orderStage,
  percentile,
  shipmentStage,
  westoreMoney,
  westoreStockByProduct,
} from "./fulfilment";
import { HOME_LABELS } from "./labels";
import { toDashOrder, type DashOrder, type OrderRow } from "./orders";
import { resolvePeriod } from "./period";

const NOW = new Date("2026-10-30T10:00:00Z");
const isTest = makeIsTest([], [148]);

function ship(over: Partial<DashShipment> & Pick<DashShipment, "orderId">): DashShipment {
  return {
    orderNumber: 151,
    westoreOrderId: "18224",
    state: "sent",
    stage: null,
    westoreStatusId: null,
    westoreStatus: null,
    codGel: 250,
    tariffGel: null,
    cityId: null,
    sentAt: "2026-10-28T10:00:00.000Z",
    lastStatusAt: null,
    returning: false,
    attention: null,
    ...over,
  };
}

let seq = 0;
function order(over: Partial<OrderRow> = {}): DashOrder {
  seq += 1;
  return toDashOrder(
    {
      id: `o${seq}`,
      orderNumber: 500 + seq,
      conversationId: `t_${seq}`,
      channel: "messenger",
      source: "bot",
      status: "pending",
      customerName: "სახელი",
      customerPhone: "555000000",
      deliveryAddress: "ხულო",
      totalGel: 250,
      createdAt: new Date("2026-10-27T10:00:00Z"),
      updatedAt: new Date("2026-10-27T10:00:00Z"),
      deliveredAt: null,
      cancelledAt: null,
      items: [],
      ...over,
    },
    isTest,
  );
}

test("one shipment per order: live beats delivered beats closed beats failed; newest wins a tie", () => {
  const current = currentShipments([
    ship({ orderId: "a", state: "failed", westoreOrderId: null }), // newest first, as the feed lists them
    ship({ orderId: "a", state: "sent", westoreOrderId: "1" }),
    ship({ orderId: "b", state: "sent", westoreOrderId: "2" }),
    ship({ orderId: "b", state: "failed", westoreOrderId: null }),
    ship({ orderId: "c", state: "failed", westoreOrderId: "new" }),
    ship({ orderId: "c", state: "failed", westoreOrderId: "old" }),
  ]);
  assert.equal(current.get("a")?.westoreOrderId, "1");
  assert.equal(current.get("b")?.westoreOrderId, "2");
  assert.equal(current.get("c")?.westoreOrderId, "new");
});

test("stages: sent with no status yet is registered; closed is returned or cancelled; failed is nothing", () => {
  const s = (over: Partial<DashShipment>) => shipmentStage(ship({ orderId: "x", ...over }));
  assert.equal(s({ state: "sending" }), "sending");
  assert.equal(s({ state: "unknown" }), "unknown");
  assert.equal(s({ state: "sent" }), "registered");
  assert.equal(s({ state: "sent", stage: "in_delivery" }), "in_delivery");
  assert.equal(s({ state: "sent", stage: "registered", returning: true }), "returning");
  assert.equal(s({ state: "delivered", stage: "delivered" }), "delivered");
  assert.equal(s({ state: "closed", stage: "cancelled" }), "cancelled");
  assert.equal(s({ state: "closed", stage: "returned" }), "returned");
  assert.equal(s({ state: "closed" }), "returned");
  assert.equal(s({ state: "failed" }), null);
  assert.equal(s({ state: "something-new" }), "other");
  assert.equal(orderStage({ missing: ["phone"] }, undefined), "needs_details");
  assert.equal(orderStage({ missing: [] }, undefined), "not_sent");
  assert.equal(orderStage({ missing: [] }, ship({ orderId: "x", state: "failed" })), "not_sent");
});

test("delivery cost: the tariff when Westore priced it, else the rate card by city, else by address; walk-ins pay none", () => {
  const regional = order({ deliveryAddress: "ხულო" });
  const tbilisi = order({ deliveryAddress: "თბილისი, ლისი" });
  assert.deepEqual(deliveryCostOf(order({ channel: "walk-in" })), { gel: 0, basis: "actual", rule: "walk_in", fromAddress: false });
  assert.deepEqual(deliveryCostOf(regional, { tariffGel: 7.2, cityId: "9" }), { gel: 7.2, basis: "actual", rule: "tariff", fromAddress: false });
  assert.equal(deliveryCostOf(regional, { tariffGel: null, cityId: "25" }).gel, 5.5, "the Westore city beats the address");
  assert.equal(deliveryCostOf(tbilisi, { tariffGel: null, cityId: "9" }).gel, 8.5);
  assert.deepEqual(deliveryCostOf(tbilisi), { gel: 5.5, basis: "estimate", rule: "tbilisi", fromAddress: true });
  assert.equal(deliveryCostOf(regional).gel, 8.5);
  assert.equal(deliveryCostOf(order({ deliveryAddress: null })).gel, 8.5, "an unknown place is never free");
  assert.equal(codFeeOf(regional), 7.5);
  assert.equal(codFeeOf(regional, { codGel: 220 }), 6.6, "the cash Westore was told to collect");
  assert.equal(codFeeOf(order({ channel: "walk-in" })), 0);
});

test("pipeline: pending orders by stage with cash and age; money with the courier is registered + on the way", () => {
  const needs = order({ customerPhone: null });
  const waiting = order();
  const registered = order({ createdAt: new Date("2026-10-26T10:00:00Z") });
  const moving = order({ totalGel: 150 });
  const westoreDelivered = order();
  const delivered = order({ status: "delivered", deliveredAt: NOW });
  const testOrder = order({ orderNumber: 148 });
  const shipments = currentShipments([
    ship({ orderId: registered.id, sentAt: "2026-10-28T09:00:00.000Z" }),
    ship({ orderId: moving.id, stage: "in_delivery", codGel: 150, sentAt: "2026-10-29T12:00:00.000Z" }),
    ship({ orderId: westoreDelivered.id, state: "delivered", stage: "delivered" }),
    ship({ orderId: testOrder.id }),
  ]);
  const p = buildPipeline([needs, waiting, registered, moving, westoreDelivered, delivered, testOrder], shipments, NOW, true);
  const byKey = Object.fromEntries(p.stages.map((s) => [s.key, s]));
  assert.deepEqual(
    p.stages.map((s) => s.key),
    ["needs_details", "not_sent", "sending", "unknown", "registered", "in_delivery", "returning", "delivered"],
  );
  assert.equal(byKey.needs_details.count, 1);
  assert.equal(byKey.not_sent.count, 1);
  assert.equal(byKey.registered.gel, 250);
  assert.equal(byKey.sending.count, 0);
  assert.equal("amountText" in byKey.sending, false, "an empty stage carries no amount, not undefined");
  assert.deepEqual(p.inTransit, { parcels: 2, gel: 400, oldestDays: 2 });
  assert.equal(p.pending, 5, "the test order is not the business's");
  assert.deepEqual(JSON.parse(JSON.stringify(p)), p);

  const blind = buildPipeline([needs, waiting, registered], new Map(), NOW, false);
  assert.deepEqual(
    blind.stages.map((s) => [s.key, s.count]),
    [
      ["needs_details", 1],
      ["pending", 2],
    ],
  );
  assert.equal(blind.stages[1].label, HOME_LABELS.outcomes.pending);
});

test("delivery numbers: days from send to Westore's completion, return rate, cash and costs", () => {
  const window = { gte: new Date("2026-10-23T20:00:00Z"), lt: NOW };
  const a = order({ status: "delivered", deliveredAt: NOW });
  const b = order({ status: "delivered", deliveredAt: NOW, totalGel: 150 });
  const c = order({ status: "cancelled" });
  const old = order({ status: "delivered", deliveredAt: new Date("2026-10-01T10:00:00Z") });
  const shipments = currentShipments([
    ship({ orderId: a.id, state: "delivered", stage: "delivered", sentAt: "2026-10-25T10:00:00.000Z", lastStatusAt: "2026-10-27T10:00:00.000Z", tariffGel: 8.5 }),
    ship({ orderId: b.id, state: "delivered", stage: "delivered", codGel: 150, sentAt: "2026-10-26T10:00:00.000Z", lastStatusAt: "2026-10-27T10:00:00.000Z", cityId: "25" }),
    ship({ orderId: c.id, state: "closed", stage: "returned", lastStatusAt: "2026-10-28T10:00:00.000Z" }),
    ship({ orderId: old.id, state: "delivered", stage: "delivered", lastStatusAt: "2026-10-02T10:00:00.000Z" }),
  ]);
  const n = deliveryNumbers(shipments, new Map([a, b, c, old].map((o) => [o.id, o])), window);
  assert.equal(n.delivered, 2);
  assert.equal(n.medianDays, 1.5);
  assert.equal(n.p90Days, 1.9);
  assert.equal(n.returned, 1);
  assert.equal(n.returnRate, 1 / 3);
  assert.equal(n.codCollectedGel, 400);
  assert.equal(n.westoreCostsGel, 8.5 + 7.5 + 5.5 + 4.5, "tariff + 3% for one, Tbilisi rate + 3% for the other");
  assert.equal(percentile([], 0.5), null);
  assert.equal(percentile([4], 0.9), 4);
});

test("Westore money and stock come from the snapshot, read defensively", () => {
  const finance: WestoreFinanceView = {
    capturedAt: "2026-10-29T06:00:00.000Z",
    header: { warehouseDebtGel: 11.89, transportDebtGel: null, monthCodGel: 500, monthNetGel: 485 },
    months: {
      "2026-10": {
        codGel: 500,
        commissionPct: 3,
        commissionGel: 15,
        payoutGel: 485,
        deliveryCostGel: 17,
        completedOrders: 2,
        totalOrders: 3,
      },
    },
    stock: [
      { number: "2026102411543800", name: "Solar", qty: 8 },
      { number: "999", name: "Other", qty: 2 },
    ],
  };
  const money = westoreMoney(finance, NOW)!;
  assert.equal(money.month, "2026-10");
  assert.equal(money.stale, true, "older than a day");
  assert.deepEqual(
    money.rows.map((r) => [r.key, r.value]),
    [
      ["monthCod", 500],
      ["commission", 15],
      ["payout", 485],
      ["deliveryCost", 17],
      ["warehouseDebt", 11.89],
      ["transportDebt", null],
      ["monthNet", 485],
    ],
  );
  assert.equal(westoreMoney(null, NOW), null);
  assert.equal(westoreMoney({ ...finance, header: null, months: {} } as WestoreFinanceView, NOW)!.rows[0].value, null);

  const stock = westoreStockByProduct(finance, {
    solar: { mode: "product", number: "2026102411543800", weightKg: 0.8 },
    card: { mode: "inside", hostProductId: "solar" },
    wifi: { mode: "product", number: "404", weightKg: null },
  });
  assert.deepEqual([...stock], [["solar", 8]]);
});

test("delivery view without the Westore feed says so instead of calling every order unsent", () => {
  const period = resolvePeriod("30d", NOW, new Date("2026-10-24T09:00:00Z"));
  const vm = buildDeliveryView({
    period,
    orders: [order(), order({ status: "delivered", deliveredAt: NOW })],
    feed: { available: false, error: "relation does not exist", shipments: [], finance: null, lastSyncAt: null },
  });
  assert.equal(vm.feedAvailable, false);
  assert.ok(vm.notes.includes(HOME_LABELS.delivery.noFeed));
  assert.equal(vm.pipeline.stages.some((s) => s.key === "not_sent"), false);
  assert.equal(vm.numbers.length, 1, "only what the orders alone can say");
  assert.deepEqual(JSON.parse(JSON.stringify(vm)), vm);
});
