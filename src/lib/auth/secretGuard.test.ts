import { test } from "node:test";
import assert from "node:assert/strict";
import { assertStrongSecret } from "./secretGuard";

const STRONG = "a".repeat(40);

test("assertStrongSecret rejects the .env.example placeholder", () => {
  assert.throws(() => assertStrongSecret("SESSION_SECRET", "changeme"));
  assert.throws(() => assertStrongSecret("SESSION_SECRET", "CHANGEME"));
});

test("assertStrongSecret rejects unset or empty values", () => {
  assert.throws(() => assertStrongSecret("SESSION_SECRET", undefined));
  assert.throws(() => assertStrongSecret("SESSION_SECRET", "   "));
});

test("assertStrongSecret rejects a value that's set but too short", () => {
  assert.throws(() => assertStrongSecret("SESSION_SECRET", "a-real-but-short-secret"));
});

test("assertStrongSecret accepts a real, sufficiently long secret", () => {
  assert.equal(assertStrongSecret("SESSION_SECRET", STRONG), STRONG);
});
