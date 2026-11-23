import { test } from "node:test";
import assert from "node:assert/strict";
import { VOICE_QUOTE_MARK, salesTools, voiceGateOf } from "./tools";

// The gate on a phone number that came by voice. A transcription can get a digit wrong; a number that
// is one digit off sends a courier to nobody. These are the rules, checked without a database or a
// model: the order tool refuses before it touches anything when there is no conversation to look in.

const TRANSCRIPT = "მინდა ორი კამერა, ჩემი ნომერია 599 12 34 56, თბილისი, ვაჟა-ფშაველას 45";

test("no voice message in play: no gate at all, so a chat without one is exactly as it was", () => {
  assert.equal(voiceGateOf({ voiceTexts: [], writtenText: "599123456" }), undefined);
});

test("a number only a voice message holds is not seen in writing; a typed one, or one the Page wrote back, is", () => {
  const voiceOnly = voiceGateOf({ voiceTexts: [TRANSCRIPT], writtenText: "" })!;
  assert.equal(voiceOnly.needsReadBack("599123456"), true);
  assert.equal(voiceOnly.needsReadBack("+995 599 12 34 56"), true, "however it is spelled");

  const readBack = voiceGateOf({ voiceTexts: [TRANSCRIPT], writtenText: "ნომერი 599-12-34-56 სწორია?\nკი" })!;
  assert.equal(readBack.needsReadBack("599123456"), false, "the Page wrote it before this turn, the customer answered");
  assert.equal(readBack.needsReadBack("995599123456"), false);

  const typed = voiceGateOf({ voiceTexts: [TRANSCRIPT], writtenText: "599 12 34 56" })!;
  assert.equal(typed.needsReadBack("599123456"), false);
});

test("a number heard wrong is not confirmed by the one that was heard right", () => {
  const gate = voiceGateOf({ voiceTexts: [TRANSCRIPT], writtenText: "ნომერი 599 12 34 56 სწორია?" })!;
  assert.equal(gate.needsReadBack("599 12 34 65"), true, "two digits swapped");
  assert.equal(gate.needsReadBack("598 12 34 56"), true, "one digit different");
  assert.equal(gate.needsReadBack("599 12 34 56 7"), true, "a digit more");
});

test("nothing to gate when there is no number", () => {
  const gate = voiceGateOf({ voiceTexts: [TRANSCRIPT], writtenText: "" })!;
  assert.equal(gate.needsReadBack(null), false);
  assert.equal(gate.needsReadBack(undefined), false);
  assert.equal(gate.needsReadBack("  "), false);
});

test("the customer's words are marked when only a voice message says them", () => {
  const gate = voiceGateOf({ voiceTexts: ["კი, ვიყიდი ორს, მომიტანეთ ხვალ"], writtenText: "გამარჯობა\nრა ღირს?" })!;
  assert.equal(gate.tagQuote("ვიყიდი ორს"), `${VOICE_QUOTE_MARK} ვიყიდი ორს`);
  assert.equal(gate.tagQuote("კი, ვიყიდი ორს!"), `${VOICE_QUOTE_MARK} კი, ვიყიდი ორს!`, "case and punctuation do not matter");
  assert.equal(gate.tagQuote("რა ღირს?"), "რა ღირს?", "typed words are typed words");
  assert.equal(gate.tagQuote("ვიყიდი სამს"), "ვიყიდი სამს", "a quote no transcript holds is left alone, not guessed at");
  assert.equal(gate.tagQuote(""), "");

  const alsoTyped = voiceGateOf({ voiceTexts: ["კი, ვიყიდი ორს"], writtenText: "ვიყიდი ორს" })!;
  assert.equal(alsoTyped.tagQuote("ვიყიდი ორს"), "ვიყიდი ორს", "said by voice and typed too: it is in writing");
});

function recordOrderTool(voice: ReturnType<typeof voiceGateOf>) {
  // No conversation: nothing before the gate reads the database.
  const tool = salesTools({ conversationId: null, channel: "messenger", ...(voice ? { voice } : {}) }).find((candidate) => candidate.name === "record_order");
  assert.ok(tool);
  return tool;
}

test("record_order refuses a voice-only phone, saves nothing, and tells the model what to do", async () => {
  const tool = recordOrderTool(voiceGateOf({ voiceTexts: [TRANSCRIPT], writtenText: "" }));
  const result = await tool.execute({
    items: [{ sku: "wifi", quantity: 1 }],
    customerName: "გიორგი",
    customerPhone: "599 12 34 56",
    customerQuote: "მინდა ორი კამერა",
  });
  const content = result.content as { ok?: boolean; needsConfirmation?: boolean; instruction?: string; orderNumber?: unknown };
  assert.equal(content.ok, false, "the reply path reads ok:true as an order that really changed");
  assert.equal(content.needsConfirmation, true);
  assert.equal(content.orderNumber, undefined);
  assert.ok(content.instruction?.includes("599 12 34 56") && content.instruction.includes("write the number back"), content.instruction);
  assert.ok(!/\[ხმოვანი|\[ფოტო|«/.test(content.instruction ?? ""), "the instruction is not shaped like one of the notes a reply must never repeat");
});
