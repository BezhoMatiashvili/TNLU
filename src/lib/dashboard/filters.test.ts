import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_EXCLUDED_ORDER_REFS,
  excludedOrderRefsFromSetting,
  makeIsTest,
  makeIsTestConversation,
  parseExcludedOrderIds,
} from "./filters";

const UUID = "0d6c9a8e-4b1f-4c7e-9a52-3f0e8b7d6c11";

test("verify-script conversation prefixes are tests; real website and Messenger chats are not", () => {
  const isTest = makeIsTestConversation();
  assert.ok(isTest("verify-bundle-1730000000"));
  assert.ok(isTest("verify-debounce-2"));
  assert.ok(isTest("verify:race-3"));
  assert.ok(isTest("web:verify-4"));
  assert.ok(!isTest("web:6f1c2d"), "real website customers use web:*");
  assert.ok(!isTest("t_8037854479633890"));
  assert.ok(!isTest("averify-1"), "a prefix, not a substring");
});

test("a null (or empty) conversation is NOT a test: phone and walk-in orders have none", () => {
  const isTest = makeIsTestConversation(["t_1"]);
  assert.equal(isTest(null), false);
  assert.equal(isTest(undefined), false);
  assert.equal(isTest(""), false);
  assert.equal(makeIsTest(["t_1"], [])({ id: UUID, orderNumber: 150, conversationId: null }), false);
});

test("the owner's excluded conversations match exactly", () => {
  const isTest = makeIsTestConversation([" t_8037854479633890 ", ""]);
  assert.ok(isTest("t_8037854479633890"));
  assert.ok(!isTest("t_80378544796338901"));
});

test("excluded orders match by number (148, '148', '#148') or by uuid", () => {
  const order = { id: UUID, orderNumber: 148, conversationId: null };
  assert.ok(makeIsTest([], [148])(order));
  assert.ok(makeIsTest([], ["148"])(order));
  assert.ok(makeIsTest([], ["#148"])(order));
  assert.ok(makeIsTest([], [UUID])(order));
  assert.ok(!makeIsTest([], [149])(order));
  // A number entry can't match an order whose number is unknown.
  assert.ok(!makeIsTest([], [148])({ id: UUID, orderNumber: null, conversationId: null }));
  // An order in a test conversation is a test even if not listed.
  assert.ok(makeIsTest([], [])({ id: UUID, orderNumber: 5, conversationId: "verify:lost-1" }));
});

test("the exclude_order_ids setting is parsed tolerantly", () => {
  assert.deepEqual(parseExcludedOrderIds([148, "#149", " 150 ", UUID, "", null, 0, -3, 1.5, 148]), [148, 149, 150, UUID]);
  assert.deepEqual(parseExcludedOrderIds("148, #149 151"), [148, 149, 151]);
  assert.deepEqual(parseExcludedOrderIds({ ids: [148] }), [148]);
  assert.deepEqual(parseExcludedOrderIds({ orderIds: ["#7"] }), [7]);
  assert.deepEqual(parseExcludedOrderIds(148), [148]);
  assert.deepEqual(parseExcludedOrderIds(undefined), []);
  assert.deepEqual(parseExcludedOrderIds({ nonsense: true }), []);
});

test("an unseeded exclude_order_ids still leaves owner test #148 out; a stored list, even empty, wins", () => {
  assert.deepEqual(DEFAULT_EXCLUDED_ORDER_REFS, [148]);
  const absent = excludedOrderRefsFromSetting(undefined);
  assert.deepEqual(absent, [148]);
  assert.ok(makeIsTest([], absent)({ id: UUID, orderNumber: 148, conversationId: null }));
  assert.deepEqual(excludedOrderRefsFromSetting(null), [148]);
  assert.deepEqual(excludedOrderRefsFromSetting({ value: [] }), [], "the owner took #148 back in");
  assert.deepEqual(excludedOrderRefsFromSetting({ value: null }), []);
  assert.deepEqual(excludedOrderRefsFromSetting({ value: [148, "#150"] }), [148, 150]);
  // The default is a copy: a caller can't change what the next request gets.
  absent.push(999);
  assert.deepEqual(excludedOrderRefsFromSetting(undefined), [148]);
});
