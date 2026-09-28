import { test } from "node:test";
import assert from "node:assert/strict";
import { OBJECTIONS, USE_CASES } from "./taxonomy";
import { VOICE_QUESTIONS, labelsFromAnswers, lowercaseVocabulary, pickLines, scrubLine, shareRows } from "./customerVoice";
import { OBJECTION_LABEL } from "./labels";

test("one Jev request carries the product choice plus a yes/no per objection and per use case", () => {
  assert.equal(Object.keys(VOICE_QUESTIONS).length, 1 + OBJECTIONS.length + USE_CASES.length);
  const product = VOICE_QUESTIONS.productType!;
  assert.equal(product.type, "choice");
  assert.ok(product.type === "choice" && "unspecified" in product.criteria, "chats that never name a camera must be able to say so");
});

test("labels keep only answers at or above 0.5, and 'unspecified' is stored as no product type", () => {
  const answers: Record<string, unknown> = {
    productType: { type: "choice", choice: "unspecified", confidence: 0.9 },
    objection_price_value: { type: "noul", noul: 0.81 },
    objection_trust_legitimacy: { type: "noul", noul: 0.49 },
    useCase_dacha_country_house: { type: "noul", noul: 0.5 },
  };
  const labels = labelsFromAnswers(answers);
  assert.equal(labels.productType, null);
  assert.deepEqual(labels.objections, ["price_value"]);
  assert.deepEqual(labels.useCases, ["dacha_country_house"]);
  assert.equal(labels.probabilities.objections.trust_legitimacy, 0.49);
  assert.equal(labelsFromAnswers({ ...answers, productType: { type: "choice", choice: "solar_4g" } }).productType, "solar_4g");
});

test("scrubbed lines never carry phone numbers, e-mails, digits or name-like words", () => {
  assert.equal(scrubLine("wants a price of 400 GEL for two cameras")?.text, "wants a price of # GEL for two cameras");
  const phone = scrubLine("asked to call 599 12 34 56 or mail nika.b@gmail.com")!;
  assert.ok(!/\d/.test(phone.text) && !phone.text.includes("@"));
  assert.equal(phone.redacted, true);
  const name = scrubLine("Nika's brother Giorgi wants delivery to Batumi")!;
  assert.ok(!name.text.includes("Nika") && !name.text.includes("Giorgi") && !name.text.includes("Batumi"));
  assert.ok(name.redacted);
  // A name that starts the line or a sentence goes too; an ordinary word seen in lowercase stays.
  const vocab = lowercaseVocabulary(["payment in advance", "wants a discount"]);
  const start = scrubLine("Giorgi wanted a discount. Payment in advance was refused. Nika agreed.", vocab)!;
  assert.equal(start.text, "[…] wanted a discount. Payment in advance was refused. […] agreed.");
  assert.equal(scrubLine("Payment in advance", vocab)?.redacted, false);
  // Known terms stay; lines in Georgian script may quote the customer and are dropped.
  assert.equal(scrubLine("No WiFi at the dacha outside Tbilisi")?.redacted, false);
  assert.equal(scrubLine("ფასი ძვირია"), null);
});

const row = (id: string, outcomeTier: string, objections: string[]) => ({ conversationId: id, outcomeTier, productType: "solar_4g", objections, useCases: [], probabilities: null });

test("shares compare what ordering and non-ordering chats raise, with the order rate among chats raising it", () => {
  const rows = [
    row("a", "confirmed_order", ["payment_cod_prepay"]),
    row("b", "inquiry", ["payment_cod_prepay", "price_value"]),
    row("c", "inquiry", ["price_value"]),
    row("d", "no_interest", []),
    row("e", "probable", ["price_value"]),
  ];
  const shares = shareRows(rows, (r) => r.objections, OBJECTION_LABEL);
  const price = shares.find((s) => s.key === "price_value")!;
  assert.deepEqual([price.chats, price.sharePct, price.ordersSharePct, price.noOrderSharePct, price.orderRatePct], [3, 60, 0, 66.7, 0]);
  const pay = shares.find((s) => s.key === "payment_cod_prepay")!;
  assert.deepEqual([pay.chats, pay.ordersSharePct, pay.orderRatePct], [2, 100, 50]);
  assert.equal(shares[0]!.key, "price_value", "largest first");
});

test("representative lines match their objection, prefer clean lines and never repeat", () => {
  const sources = [
    { conversationId: "1", outcomeTier: "inquiry", objections: ["price_value"], probabilities: { objections: { price_value: 0.9 } }, lines: ["price is too high", "price is too high", "wants Giorgi to call"] },
    { conversationId: "2", outcomeTier: "inquiry", objections: ["price_value"], probabilities: { objections: { price_value: 0.7 } }, lines: ["Asked for a discount from Nika"] },
    { conversationId: "3", outcomeTier: "inquiry", objections: ["no_wifi"], probabilities: { objections: { no_wifi: 0.8 } }, lines: ["no internet at the village house"] },
  ];
  const lines = pickLines(sources, ["price_value", "no_wifi"]);
  assert.deepEqual(
    lines.map((l) => [l.objection, l.text]),
    [
      ["price_value", "price is too high"],
      ["price_value", "[…] for a discount from […]"],
      ["no_wifi", "no internet at the village house"],
    ],
  );
});
