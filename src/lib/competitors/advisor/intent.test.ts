import { test } from "node:test";
import assert from "node:assert/strict";
import { mapIntent, type IntentAnswer } from "./intent";

const answer = (choice: IntentAnswer["choice"], p: Partial<Record<IntentAnswer["choice"], number>>): IntentAnswer => ({ type: "choice", choice, probabilities: p });

test("a confident 'make an ad' question about a known product gets a playbook", () => {
  assert.deepEqual(mapIntent(answer("make_ad", { make_ad: 0.86, question: 0.1, critique: 0.04 }), "solar-4g"), { intent: "make_ad", playbook: true, needsProduct: false });
});

test("'make an ad' without a product asks for one instead of guessing", () => {
  assert.deepEqual(mapIntent(answer("make_ad", { make_ad: 0.8 }), null), { intent: "make_ad", playbook: false, needsProduct: true });
});

test("an ambiguous reading is answered in writing", () => {
  assert.equal(mapIntent(answer("make_ad", { make_ad: 0.41, question: 0.39, critique: 0.2 }), "solar-4g").playbook, false);
});

test("market questions and critiques never produce a playbook", () => {
  assert.deepEqual(mapIntent(answer("question", { question: 0.9 }), "solar-4g"), { intent: "question", playbook: false, needsProduct: false });
  assert.deepEqual(mapIntent(answer("critique", { critique: 0.7 }), "solar-4g"), { intent: "critique", playbook: false, needsProduct: false });
});

test("a Jev outage falls back to a written answer", () => {
  assert.deepEqual(mapIntent(null, "solar-4g"), { intent: "question", playbook: false, needsProduct: false });
});

test("answers without probabilities use the confidence, then the choice itself", () => {
  assert.equal(mapIntent({ type: "choice", choice: "make_ad", confidence: 0.7 }, "wifi-indoor").playbook, true);
  assert.equal(mapIntent({ type: "choice", choice: "make_ad" }, "wifi-indoor").playbook, true);
});
