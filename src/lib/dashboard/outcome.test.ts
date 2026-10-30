import { test } from "node:test";
import assert from "node:assert/strict";
import { makeIsTest } from "./filters";
import {
  ORDER_OUTCOMES,
  cashDateOf,
  classifyOrder,
  earliestTrackedOrderAt,
  exclusionCounts,
  isBooked,
  isCash,
  type ClassifiableOrder,
} from "./outcome";

const isTest = makeIsTest(["t_owner"], [148]);
let n = 0;
const order = (o: Partial<ClassifiableOrder>): ClassifiableOrder => ({
  id: `order-${++n}`,
  orderNumber: 1000 + n,
  conversationId: "t_customer",
  status: "pending",
  source: "bot",
  ...o,
});
const outcome = (o: Partial<ClassifiableOrder>) => classifyOrder(order(o), isTest);

test("plain statuses map to themselves", () => {
  assert.deepEqual(outcome({ status: "pending" }), { outcome: "pending", reason: null, dismissedLost: false });
  assert.deepEqual(outcome({ status: "delivered" }), { outcome: "delivered", reason: null, dismissedLost: false });
  assert.deepEqual(outcome({ status: "cancelled" }), { outcome: "cancelled", reason: null, dismissedLost: false });
  assert.deepEqual(outcome({ status: "lost", source: "bot-safety-net-lost" }), {
    outcome: "lost",
    reason: null,
    dismissedLost: false,
  });
});

test("backfill is excluded first — even when it is also a test", () => {
  assert.deepEqual(outcome({ source: "analysis-backfill", status: "delivered" }), {
    outcome: "excluded",
    reason: "backfill",
    dismissedLost: false,
  });
  assert.equal(outcome({ source: "analysis-backfill", conversationId: "verify-x" }).reason, "backfill");
});

test("tests are excluded: prefixes, the owner's chats, excluded order numbers", () => {
  assert.equal(outcome({ conversationId: "verify-bundle-1" }).reason, "test");
  assert.equal(outcome({ conversationId: "web:verify-1" }).reason, "test");
  assert.equal(outcome({ conversationId: "t_owner", status: "delivered" }).reason, "test");
  assert.equal(outcome({ orderNumber: 148, conversationId: null, status: "pending" }).reason, "test");
  // Test beats recovered.
  assert.equal(outcome({ conversationId: "verify:race-1", source: "bot-safety-net-booked" }).reason, "test");
});

test("a null conversation (phone / walk-in order) is a real order", () => {
  assert.deepEqual(outcome({ conversationId: null, source: "dashboard", status: "delivered" }), {
    outcome: "delivered",
    reason: null,
    dismissedLost: false,
  });
});

test("recovered rows count as nothing; dismissed lost sales still count as lost demand", () => {
  assert.equal(outcome({ source: "bot-safety-net-booked", status: "cancelled" }).outcome, "recovered");
  assert.equal(outcome({ source: "bot-safety-net-booked", status: "lost" }).outcome, "recovered");
  assert.deepEqual(outcome({ source: "bot-safety-net-lost", status: "cancelled" }), {
    outcome: "lost",
    reason: null,
    dismissedLost: true,
  });
});

test("a revived lost sale is whatever it became: delivered with source -lost is delivered", () => {
  assert.equal(outcome({ source: "bot-safety-net-lost", status: "delivered" }).outcome, "delivered");
  assert.equal(outcome({ source: "bot-safety-net-lost", status: "pending" }).outcome, "pending");
});

test("an unknown status is excluded as a diagnostic, never counted", () => {
  assert.deepEqual(outcome({ status: "shipped" }), { outcome: "excluded", reason: "unknown_status", dismissedLost: false });
});

test("money is an allowlist: booked = pending + delivered, cash = delivered only", () => {
  assert.deepEqual(
    ORDER_OUTCOMES.filter(isBooked),
    ["pending", "delivered"],
  );
  assert.deepEqual(ORDER_OUTCOMES.filter(isCash), ["delivered"]);
});

test("cash is dated by deliveredAt, falling back to updatedAt with a flag", () => {
  const delivered = new Date("2026-10-28T10:00:00Z");
  const updated = new Date("2026-10-29T10:00:00Z");
  assert.deepEqual(cashDateOf({ deliveredAt: delivered, updatedAt: updated }), { at: delivered, fromUpdatedAt: false });
  assert.deepEqual(cashDateOf({ deliveredAt: null, updatedAt: updated }), { at: updated, fromUpdatedAt: true });
});

test("exclusion counts feed the footnotes", () => {
  const classes = [
    outcome({ source: "analysis-backfill" }),
    outcome({ source: "analysis-backfill" }),
    outcome({ conversationId: "verify-1" }),
    outcome({ status: "weird" }),
    outcome({ status: "pending" }),
  ];
  assert.deepEqual(exclusionCounts(classes), { backfill: 2, test: 1, unknown_status: 1 });
});

test("the data-driven tracking start ignores backfill and test orders", () => {
  const at = (s: string) => new Date(s);
  const orders = [
    { ...order({ source: "analysis-backfill" }), createdAt: at("2025-01-01T00:00:00Z") },
    { ...order({ conversationId: "verify-1" }), createdAt: at("2026-09-01T00:00:00Z") },
    { ...order({ orderNumber: 148 }), createdAt: at("2026-10-01T00:00:00Z") },
    { ...order({ status: "cancelled" }), createdAt: at("2026-10-24T09:00:00Z") },
    { ...order({}), createdAt: at("2026-10-26T09:00:00Z") },
  ];
  assert.equal(earliestTrackedOrderAt(orders, isTest)?.toISOString(), "2026-10-24T09:00:00.000Z");
  assert.equal(earliestTrackedOrderAt([], isTest), null);
});
