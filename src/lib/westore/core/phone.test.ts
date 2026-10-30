import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeGeorgianMobile, samePhone } from "./phone";

// Synthetic numbers only (555 is the fixtures' fake range).

test("every common way of typing a Georgian mobile reduces to the 9 bare digits", () => {
  for (const raw of [
    "555123456",
    "555 12 34 56",
    "555-12-34-56",
    "(555) 123 456",
    "+995 555 12 34 56",
    "+995555123456",
    "995555123456",
    "00995 555 123 456",
    "ტელ: 555 123 456",
  ]) {
    assert.equal(normalizeGeorgianMobile(raw), "555123456", raw);
  }
});

test("anything that isn't a Georgian mobile is null, never a guess", () => {
  for (const raw of [
    null,
    undefined,
    "",
    "   ",
    "455123456", // not a mobile prefix
    "55512345", // 8 digits
    "5551234567", // 10 digits
    "995455123456", // +995 but a landline
    "+1 555 123 4567",
    "555***456", // the masked form some lists show
    "032 2 12 34 56", // Tbilisi landline
    "555123456 / 599123456", // two numbers in one field
  ]) {
    assert.equal(normalizeGeorgianMobile(raw), null, String(raw));
  }
});

test("samePhone compares the normalized numbers", () => {
  assert.equal(samePhone("+995 555 12 34 56", "555123456"), true);
  assert.equal(samePhone("555-12-34-56", "00995555123456"), true);
  assert.equal(samePhone("555123456", "555123457"), false);
});

test("samePhone never matches two unknowns: empty, null or masked numbers are not evidence", () => {
  assert.equal(samePhone(null, null), false);
  assert.equal(samePhone("", ""), false);
  assert.equal(samePhone("555***456", "555***456"), false);
  assert.equal(samePhone("555123456", null), false);
  assert.equal(samePhone(undefined, "555123456"), false);
});
