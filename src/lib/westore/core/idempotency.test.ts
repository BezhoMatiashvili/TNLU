import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { IDEMPOTENCY_KEY_PATTERN, idempotencyKeyFor } from "./idempotency";

const ORDER_ID = "3f2b8c1e-9a4d-4e6f-8b2a-1c0d5e7f9a3b";

test("the key fits Westore's rule: at most 32 chars of [A-Za-z0-9_-]", () => {
  const key = idempotencyKeyFor(ORDER_ID, 1);
  assert.equal(key.length, 32);
  assert.match(key, IDEMPOTENCY_KEY_PATTERN);
});

test("the key is sha256(orderId:generation) hex, first 32 chars", () => {
  const expected = createHash("sha256").update(`${ORDER_ID}:1`).digest("hex").slice(0, 32);
  assert.equal(idempotencyKeyFor(ORDER_ID, 1), expected);
});

test("a retry of the same generation repeats the key; a new generation or order changes it", () => {
  assert.equal(idempotencyKeyFor(ORDER_ID, 1), idempotencyKeyFor(ORDER_ID, 1));
  assert.notEqual(idempotencyKeyFor(ORDER_ID, 1), idempotencyKeyFor(ORDER_ID, 2));
  assert.notEqual(idempotencyKeyFor(ORDER_ID, 1), idempotencyKeyFor("another-order-id", 1));
});

test("a generation that isn't a whole number from 1, or a missing order id, is refused", () => {
  for (const generation of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => idempotencyKeyFor(ORDER_ID, generation), /generation/, String(generation));
  }
  assert.throws(() => idempotencyKeyFor("", 1), /order's id/);
});
