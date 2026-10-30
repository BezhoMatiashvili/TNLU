import { test } from "node:test";
import assert from "node:assert/strict";
import { SHIPPING_TYPE_LABELS, allowedShippingTypes, isShippingType } from "./shipping";

test("Tbilisi (25) allows all four delivery types", () => {
  assert.deepEqual(allowedShippingTypes("25"), ["1", "2", "3", "4"]);
});

test("every other city, and no city yet, is Standard only", () => {
  assert.deepEqual(allowedShippingTypes("9"), ["1"]);
  assert.deepEqual(allowedShippingTypes("64"), ["1"]);
  assert.deepEqual(allowedShippingTypes(null), ["1"]);
});

test("the returned list is a copy, so a caller can't widen the rule for everyone", () => {
  allowedShippingTypes("25").pop();
  assert.equal(allowedShippingTypes("25").length, 4);
});

test("labels are the cabinet's Georgian names", () => {
  assert.deepEqual(SHIPPING_TYPE_LABELS, {
    "1": "სტანდარტული",
    "2": "სწრაფი",
    "3": "იმავე დღეს",
    "4": "საწყობიდან გატანა",
  });
});

test("isShippingType accepts only the four ids", () => {
  assert.equal(isShippingType("4"), true);
  assert.equal(isShippingType("0"), false);
  assert.equal(isShippingType(1), false);
  assert.equal(isShippingType(undefined), false);
});
