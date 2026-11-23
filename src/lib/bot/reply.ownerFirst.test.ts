import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { addConversation, addMedia, addProduct, installFakePrisma, ordersOf, say } from "@/lib/testing/fakePrisma";
import { SILENT_HEADING, defaultVerdict, installFakeFetch, setBaselineEnv, toolResults } from "@/lib/testing/fakeModel";

// The two owner-first paths of the reply module, run end to end (the silent booking turn and the sale safety net behind it)
// against an in-memory stand-in for the database and a scripted model: nothing connects anywhere.
//
//  - T2-GATE-1: the phone-number gate is pinned on both paths. The owner answers before the bot can, so the bot stays
//    silent and cannot read a number back; a number that only a voice message holds must not be booked then. Removing the
//    gate from either path, or from the silent turn's tool, changed nothing any test saw.
//  - R2-VOICE-GATE-1: the gate looks back as far as the model is shown the thread (a week), not a day.
//  - R2-SILENT-ORDER-1: what the silent turn's model is shown, pinned (the shape, not the model's reading of it).
//  - T2-AGE-1 / R2-XC-9: the two seven-day windows are one week.
//
// The fake is installed on globalThis.prisma BEFORE the reply module loads (src/lib/db.ts takes it first), and every BOT_*
// switch is set explicitly.

const fake = installFakePrisma();
const endpoint = installFakeFetch();
const { state } = fake;

const PHONE = "555 12 34 56";
const TRANSCRIPT = `ვიყიდი ერთს, ნომერი ${PHONE}, თბილისი, ტესტის ქუჩა 1`;
const NET_TEXT = `(voice message, auto-transcribed) ${TRANSCRIPT}`;
const VOICE_PLACEHOLDER = "[მომხმარებელმა გამოგზავნა: ხმოვანი შეტყობინება; შინაარსი არ ჩანს — სთხოვეთ, კითხვა ტექსტით მოგწეროთ]";
const OWNER_PRICE = "230-ად მოგცემთ";
const HOUR = 3_600_000;

const warnings: string[] = [];
console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(" "));
console.error = (...args: unknown[]) => void warnings.push(args.map(String).join(" "));

beforeEach(() => {
  setBaselineEnv({ BOT_MEDIA: "1", BOT_MEDIA_VOICE: "1" });
  state.products.length = 0;
  state.orders.length = 0;
  state.messages.length = 0;
  state.attempts.length = 0;
  state.movements.length = 0;
  state.media.length = 0;
  state.convs.clear();
  state.settings.clear();
  warnings.length = 0;
  endpoint.classifierCalls = 0;
  endpoint.classifierHold = null;
  endpoint.verdict = defaultVerdict({ customerName: null, customerPhone: PHONE, deliveryAddress: "თბილისი, ტესტის ქუჩა 1" });
  for (const channel of [endpoint.silent, endpoint.live]) {
    channel.script.length = 0;
    channel.requests.length = 0;
    channel.hold = null;
  }
  addProduct(state, { sku: "solar-4g", name: "Solar 4G camera", nameKa: "მზის პანელიანი 4G კამერა", salePriceGel: 250, stockQty: 6 });
});

/** The chat, with the owner already in it (a question and one of his own lines, with no amount in it unless asked). */
function earlierChat(conversationId: string, ownerLine: string): void {
  addConversation(state, conversationId);
  say(state, conversationId, "customer", "გამარჯობა, სოლარი კამერა მაინტერესებს", 5 * 60_000);
  say(state, conversationId, "page_human", ownerLine, 5 * 60_000 - 30_000);
}

/** The customer's voice note: the placeholder row and a finished transcript, `agoMs` old. */
function voiceNote(conversationId: string, agoMs: number, transcript = TRANSCRIPT): string {
  const messageId = say(state, conversationId, "customer", VOICE_PLACEHOLDER, agoMs);
  addMedia(state, messageId, conversationId, { kind: "audio", status: "done", text: transcript, agoMs: agoMs - 1_000 });
  return messageId;
}

async function ownerFirst(conversationId: string, customerMessageId: string, ownerMessageId: string, ownerText: string, customerText = NET_TEXT): Promise<void> {
  const { catchSaleLeftToOwner } = await import("./reply");
  await catchSaleLeftToOwner({ conversationId, messageIds: [customerMessageId], customerText, ownerMessageId, ownerText });
}

/** The silent turn's model books one camera at the owner's 230 with this phone number. */
function silentBooks(phone: string): void {
  endpoint.silent.script.push(
    {
      toolCalls: [
        {
          name: "record_order",
          args: {
            items: [{ sku: "solar-4g", quantity: 1, unitPriceGel: 230 }],
            ownerTerms: OWNER_PRICE,
            customerPhone: phone,
            deliveryAddress: "თბილისი, ტესტის ქუჩა 1",
            customerQuote: "ვიყიდი ერთს",
          },
        },
      ],
    },
    { text: "DONE" },
  );
}

const allToolResults = () => endpoint.silent.requests.flatMap((request) => toolResults(request));
const digits = (value: unknown) => String(value ?? "").replace(/\D/g, "");

// --- the three windows ---------------------------------------------------------------------------------------

test("the silent turn is found by the heading context.ts writes, and the weeks are one week (T2-AGE-1, R2-XC-9, R2-VOICE-GATE-1)", async () => {
  const { SILENT_BOOKING_HEADING } = await import("./context");
  assert.equal(SILENT_HEADING, SILENT_BOOKING_HEADING, "the fake tells the silent turn's requests apart by this heading");
  const { HISTORY_MAX_AGE_MS, VOICE_GATE_WINDOW_MS } = await import("./reply");
  const { OWNER_TERMS_MAX_AGE_MS } = await import("@/lib/sales/ownerTerms");
  // ownerTerms.ts documents them as the same week. Equal, not "at most": a window raised on one side alone lets a price from a
  // promise weeks old reach the model, or a voice note it can read go ungated.
  assert.equal(HISTORY_MAX_AGE_MS, OWNER_TERMS_MAX_AGE_MS);
  assert.equal(HISTORY_MAX_AGE_MS, 7 * 24 * HOUR);
  assert.ok(VOICE_GATE_WINDOW_MS >= HISTORY_MAX_AGE_MS && VOICE_GATE_WINDOW_MS >= OWNER_TERMS_MAX_AGE_MS, "the gate reads as far back as anything the model is shown");
});

// --- the phone gate on the owner-first paths (T2-GATE-1) ------------------------------------------------------

test("A. a voice-only number, the owner answered first and named no amount: the net is gated and books nothing", async () => {
  earlierChat("conv-A", "გამარჯობა, გისმენთ");
  const voice = voiceNote("conv-A", 20_000);
  const owner = say(state, "conv-A", "page_human", "მიღებულია, ხვალ მოგიტანთ", 12_000);
  await ownerFirst("conv-A", voice, owner, "მიღებულია, ხვალ მოგიტანთ");
  assert.equal(endpoint.classifierCalls, 1, "the net did read the chat");
  assert.equal(endpoint.silent.requests.length, 0, "no amount was named: no silent turn");
  assert.equal(ordersOf(state, "conv-A").length, 0, "a number heard only in a voice note must not be booked");
  assert.ok(warnings.some((line) => line.includes("heard only in a voice message")), `the refusal is logged: ${warnings.join(" | ")}`);
});

test("B. a voice-only number, the owner answered first and named a price: the silent turn's record_order is refused, and so is the net", async () => {
  earlierChat("conv-B", "გამარჯობა, გისმენთ");
  const voice = voiceNote("conv-B", 20_000);
  const owner = say(state, "conv-B", "page_human", OWNER_PRICE, 12_000);
  silentBooks(PHONE);
  await ownerFirst("conv-B", voice, owner, OWNER_PRICE);
  assert.ok(endpoint.silent.requests.length >= 1, "the silent turn ran");
  assert.equal(allToolResults()[0]?.needsConfirmation, true, `record_order asks for a read-back: ${JSON.stringify(allToolResults()[0])}`);
  assert.equal(endpoint.classifierCalls, 1, "the silent turn booked nothing, so the net ran");
  assert.equal(ordersOf(state, "conv-B").length, 0, "and it refused as well: nothing is booked");
});

test("C1. control: the same number was typed by the customer earlier, no amount named: the net books it", async () => {
  earlierChat("conv-C1", "გამარჯობა, გისმენთ");
  say(state, "conv-C1", "customer", `ჩემი ნომერია ${PHONE}`, 3 * 60_000);
  const voice = voiceNote("conv-C1", 20_000);
  const owner = say(state, "conv-C1", "page_human", "მიღებულია, ხვალ მოგიტანთ", 12_000);
  await ownerFirst("conv-C1", voice, owner, "მიღებულია, ხვალ მოგიტანთ");
  const orders = ordersOf(state, "conv-C1");
  assert.equal(orders.length, 1);
  assert.equal(digits(orders[0]?.customerPhone), "555123456");
});

test("C2. control: the same number was typed earlier and the owner named a price: the silent turn books it at his price", async () => {
  earlierChat("conv-C2", "გამარჯობა, გისმენთ");
  say(state, "conv-C2", "customer", `ჩემი ნომერია ${PHONE}`, 3 * 60_000);
  const voice = voiceNote("conv-C2", 20_000);
  const owner = say(state, "conv-C2", "page_human", OWNER_PRICE, 12_000);
  silentBooks(PHONE);
  await ownerFirst("conv-C2", voice, owner, OWNER_PRICE);
  const orders = ordersOf(state, "conv-C2");
  assert.equal(orders.length, 1);
  assert.equal(Number(orders[0]?.totalGel), 230);
  assert.equal(endpoint.classifierCalls, 0, "the silent turn booked it, so the net had nothing left to do");
});

test("D. control: the owner's own answer wrote the number back (a Page line is writing): the net books it", async () => {
  earlierChat("conv-D", "გამარჯობა, გისმენთ");
  const voice = voiceNote("conv-D", 20_000);
  const ownerText = `ნომერი ${PHONE} სწორია?`;
  const owner = say(state, "conv-D", "page_human", ownerText, 12_000);
  await ownerFirst("conv-D", voice, owner, ownerText);
  const orders = ordersOf(state, "conv-D");
  assert.equal(orders.length, 1);
  assert.equal(digits(orders[0]?.customerPhone), "555123456");
});

// --- the gate reads a week, not a day (R2-VOICE-GATE-1) -------------------------------------------------------

/** A voice note `voiceAgoMs` old with the number only in it; the customer then TYPES that they buy; the owner names a price. */
async function dayTwo(name: string, voiceAgoMs: number): Promise<string> {
  const conversationId = `conv-${name}`;
  addConversation(state, conversationId);
  say(state, conversationId, "page_human", "გამარჯობა, გისმენთ", voiceAgoMs + 60_000);
  voiceNote(conversationId, voiceAgoMs);
  const typed = say(state, conversationId, "customer", "კი, ვიყიდი", 20_000);
  const owner = say(state, conversationId, "page_human", OWNER_PRICE, 12_000);
  silentBooks(PHONE);
  await ownerFirst(conversationId, typed, owner, OWNER_PRICE, "კი, ვიყიდი");
  return conversationId;
}

test("a voice note 25 hours old is gated: the silent turn is shown it, so its record_order must be refused (R2-VOICE-GATE-1)", async () => {
  // The model is shown the transcript (the silent turn's history is a week), so the gate has to know it. With the gate's old
  // 24-hour window the 25-hour-old note was invisible to it and the number was saved with no read-back.
  const conv = await dayTwo("voice-25h", 25 * HOUR);
  assert.equal(allToolResults()[0]?.needsConfirmation, true, `refused: ${JSON.stringify(allToolResults()[0])}`);
  assert.equal(ordersOf(state, conv).length, 0, "nothing was booked from a number only a transcription heard");
  // The history the silent turn was given did carry the transcript: the case is what the finding says it is.
  assert.ok(JSON.stringify(endpoint.silent.requests[0]?.messages).includes(PHONE), "the transcript with the number was in front of the model");
});

for (const [label, ageMs] of [["23 hours", 23 * HOUR], ["6 days", 6 * 24 * HOUR]] as const) {
  test(`the controls: a voice note ${label} old is gated too`, async () => {
    const conv = await dayTwo(`voice-${label.replace(" ", "-")}`, ageMs);
    assert.equal(allToolResults()[0]?.needsConfirmation, true, `refused: ${JSON.stringify(allToolResults()[0])}`);
    assert.equal(ordersOf(state, conv).length, 0);
  });
}

test("a transcript older than the week is not shown to the model at all, so there is nothing for the gate to hold back", async () => {
  await dayTwo("voice-8d", 8 * 24 * HOUR);
  assert.ok(!JSON.stringify(endpoint.silent.requests[0]?.messages).includes(PHONE), "the history is a week; the gate's window is the same week");
});

test("a number typed three days ago counts as seen in writing once the window is a week (the trade-off of the wider gate)", async () => {
  addConversation(state, "conv-typed-3d");
  say(state, "conv-typed-3d", "page_human", "გამარჯობა, გისმენთ", 3 * 24 * HOUR + 60_000);
  say(state, "conv-typed-3d", "customer", `ჩემი ნომერია ${PHONE}`, 3 * 24 * HOUR);
  voiceNote("conv-typed-3d", 25 * HOUR);
  const typed = say(state, "conv-typed-3d", "customer", "კი, ვიყიდი", 20_000);
  const owner = say(state, "conv-typed-3d", "page_human", OWNER_PRICE, 12_000);
  silentBooks(PHONE);
  await ownerFirst("conv-typed-3d", typed, owner, OWNER_PRICE, "კი, ვიყიდი");
  assert.equal(ordersOf(state, "conv-typed-3d").length, 1, "the customer typed the number himself, three days ago: no read-back is asked for it again");
});

// --- what the silent turn is shown (R2-SILENT-ORDER-1) --------------------------------------------------------

test("the silent turn's model is shown the owner's lines as one block before the burst it answers, with order tools only, and the silent section last", async () => {
  // The skeptic could only show the SHAPE offline; whether a model reads it right is the live-model trial's. This pins the shape so
  // that a change to what the turn is shown is a deliberate one.
  addConversation(state, "conv-shape");
  say(state, "conv-shape", "customer", "რა ღირს სოლარი?", 5 * 60_000);
  say(state, "conv-shape", "page_human", "250 ლარი", 5 * 60_000 - 30_000);
  const committed = say(state, "conv-shape", "customer", "ვიყიდი, ნინო, 555000777, თბილისი, ტესტის 7", 60_000);
  const owner = say(state, "conv-shape", "page_human", OWNER_PRICE, 40_000);
  endpoint.verdict = defaultVerdict();
  await ownerFirst("conv-shape", committed, owner, OWNER_PRICE, "ვიყიდი, ნინო, 555000777, თბილისი, ტესტის 7");
  const request = endpoint.silent.requests[0];
  assert.ok(request, "the silent turn ran");
  const roles = request.messages.slice(1).map((message) => message.role);
  assert.deepEqual(roles, ["user", "assistant", "user"], "the customer's question, the owner's block, the burst to act on");
  const [, ownerBlock, burst] = request.messages.slice(1);
  assert.match(String(ownerBlock?.content), /<owner when="today">250 ლარი\n230-ად მოგცემთ<\/owner>/, "both of his lines are one block, the earlier price first");
  assert.equal(burst?.content, "ვიყიდი, ნინო, 555000777, თბილისი, ტესტის 7");
  assert.deepEqual(
    (request.tools ?? []).map((tool) => tool.function.name).sort(),
    ["check_stock", "record_order"],
    "no photo tool, and no cancel_order: only the customer's own words in a turn that answers them may cancel",
  );
  const system = String(request.messages[0]?.content);
  assert.ok(system.trimEnd().endsWith("answer with the single word DONE."), "the silent section is the prompt's last");
});
