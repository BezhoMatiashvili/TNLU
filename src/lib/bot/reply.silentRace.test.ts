import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { addConversation, addMedia, addProduct, describeOrder, installFakePrisma, linesOf, ordersOf, say, type Row } from "@/lib/testing/fakePrisma";
import { defaultVerdict, installFakeFetch, makeLatch, setBaselineEnv, toolResults, until, type Latch } from "@/lib/testing/fakeModel";
import type { OwnerLine } from "@/lib/sales/ownerTerms";

// R2-SILENT-RACE-1 and R2-XC-1, run end to end offline: the real catchSaleLeftToOwner (the entry the queue starts detached
// once a burst is left to the owner, and the in-turn path awaits with the same arguments), the silent booking turn with its real
// tool loop, record_order, recordOrder, the safety net and its classifier, against an in-memory database and a scripted model.
//
// The race: the silent turn's prompt is built when it starts and its model call can take as long as the provider likes. Nothing
// holds the customer's next message back (the owner decided: no hold, no extra waiting), so a live turn answers it and books from
// the whole thread while the silent turn is still on its first model call, and the silent turn then writes from its older reading:
// it cut a card off a basket the customer was told, put an old phone over a corrected one, booked an order for a customer who had
// withdrawn. The rule these tests pin: a detached writer acts only while the owner's answer is still the customer's last word, and
// never over an order that moved under it.
//
// The live turn's own booking is the real record_order tool, called the way the model's tool call would call it. The in-turn call
// of catchSaleLeftToOwner (reply.ts awaits it after leaveBurstToOwner, with the same arguments) is this same function; the database
// script's silentLatch scenario (scripts/verify-owner-messages.ts, 17b) runs the real replyToMessage as well.

const fake = installFakePrisma();
const endpoint = installFakeFetch();
const { state } = fake;

const OWNER_PRICE = "220-ად მოგცემთ";
const C1_TEXT = "ვიყიდი, ნინო, 555000777, თბილისი, ტესტის 7";
const warnings: string[] = [];
console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(" "));
console.error = (...args: unknown[]) => void warnings.push(args.map(String).join(" "));

const stock = (sku: string) => Number(state.products.find((product) => product.sku === sku)?.stockQty);

beforeEach(() => {
  setBaselineEnv();
  state.products.length = 0;
  state.orders.length = 0;
  state.messages.length = 0;
  state.attempts.length = 0;
  state.movements.length = 0;
  state.media.length = 0;
  state.convs.clear();
  state.settings.clear();
  state.westoreLocked.clear();
  warnings.length = 0;
  endpoint.classifierCalls = 0;
  endpoint.classifierHold = null;
  endpoint.verdict = defaultVerdict({ sku: "solar-4g" });
  for (const channel of [endpoint.silent, endpoint.live]) {
    channel.script.length = 0;
    channel.requests.length = 0;
    channel.hold = null;
  }
  addProduct(state, { sku: "solar-4g", name: "Solar 4G camera", nameKa: "მზის პანელიანი 4G კამერა", salePriceGel: 250, stockQty: 6 });
  addProduct(state, { sku: "sd-64gb", name: "64GB card", nameKa: "64GB ბარათი", salePriceGel: 30, stockQty: 6 });
});

/** The chat at the moment the owner's acknowledgement is seen: his 220, the customer's commitment, "მიღებულია". Returns the ids. */
function seed(name: string): { conv: string; c1: string; o1: string } {
  const conv = `conv-${name}`;
  addConversation(state, conv);
  say(state, conv, "customer", "რა ღირს სოლარი?", 150_000);
  say(state, conv, "page_human", OWNER_PRICE, 120_000);
  const c1 = say(state, conv, "customer", C1_TEXT, 40_000);
  const o1 = say(state, conv, "page_human", "მიღებულია", 33_000);
  return { conv, c1, o1 };
}

const ownerLinesAt = (): OwnerLine[] => [
  { text: OWNER_PRICE, at: new Date(Date.now() - 120_000) },
  { text: "მიღებულია", at: new Date(Date.now() - 33_000) },
];

/** What the silent turn's model asks record_order for: its own reading, C1 alone. */
const SILENT_ARGS = {
  items: [{ sku: "solar-4g", quantity: 1, unitPriceGel: 220 }],
  ownerTerms: OWNER_PRICE,
  customerName: "ნინო",
  customerPhone: "555000777",
  deliveryAddress: "თბილისი, ტესტის 7",
  customerQuote: "ვიყიდი",
};
const silentBooks = (args: Record<string, unknown> = SILENT_ARGS) => endpoint.silent.script.push({ toolCalls: [{ name: "record_order", args }] }, { text: "DONE" });

async function startSilent(ids: { conv: string; c1: string; o1: string }, text = C1_TEXT, ownerText = "მიღებულია"): Promise<void> {
  const { catchSaleLeftToOwner } = await import("./reply");
  await catchSaleLeftToOwner({ conversationId: ids.conv, messageIds: [ids.c1], customerText: text, ownerMessageId: ids.o1, ownerText });
}

/** Starts the silent turn detached (as leaveToOwner does) with its first model call held, and waits until that call is in flight. */
async function startHeldSilent(ids: { conv: string; c1: string; o1: string }): Promise<{ done: Promise<void>; latch: Latch }> {
  silentBooks();
  const latch = makeLatch();
  endpoint.silent.hold = latch;
  const done = startSilent(ids);
  assert.ok(await until(() => endpoint.silent.requests.length === 1), "the silent turn reached its model call");
  return { done, latch };
}

/** The live turn's booking, as the model's tool call would run it (every owner line in view). */
async function liveBooks(conv: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { salesTools } = await import("./tools");
  const tool = salesTools({ conversationId: conv, channel: "messenger", ownerLines: ownerLinesAt() }).find((candidate) => candidate.name === "record_order")!;
  return (await tool.execute(args)).content as Record<string, unknown>;
}

const openOrder = (conv: string): Row | undefined => ordersOf(state, conv).find((order) => order.status === "pending");
const silentToolResults = () => endpoint.silent.requests.flatMap((request) => toolResults(request));

// --- the race ----------------------------------------------------------------------------------------------

test("the customer adds a card while the silent turn is held: the late write is refused, the live basket stands (R2-SILENT-RACE-1)", async () => {
  const ids = seed("card");
  const { done, latch } = await startHeldSilent(ids);
  say(state, ids.conv, "customer", "და ბარათიც", 8_000);
  const live = await liveBooks(ids.conv, {
    items: [{ sku: "solar-4g", quantity: 1, unitPriceGel: 220 }, { sku: "sd-64gb", quantity: 1 }],
    ownerTerms: OWNER_PRICE,
    customerName: "ნინო",
    customerPhone: "555000777",
    deliveryAddress: "თბილისი, ტესტის 7",
    customerQuote: "და ბარათიც",
  });
  assert.equal(live.ok, true);
  assert.deepEqual(linesOf(state, openOrder(ids.conv)), ["sd-64gb x1 @30", "solar-4g x1 @220"], "the live turn booked camera and card");
  latch.release();
  await done;
  const order = openOrder(ids.conv);
  assert.deepEqual(linesOf(state, order), ["sd-64gb x1 @30", "solar-4g x1 @220"], `the card is still on the order: ${describeOrder(state, order)}`);
  assert.equal(Number(order?.totalGel), 250);
  assert.equal(stock("sd-64gb"), 5, "and the card is still off the shelf");
  assert.equal(silentToolResults()[0]?.ok, false);
  assert.equal(silentToolResults()[0]?.customerWroteAgain, true, "the model was told why, and that the live turn books");
  assert.ok(warnings.some((line) => line.includes("the customer wrote again")), warnings.join(" | "));
  // The refused silent turn fell through to the net, which found an order with phone and address and had nothing to add (no model call).
  assert.equal(endpoint.classifierCalls, 0);
  assert.ok(!String(order?.notes).includes("Booked by the safety net"), String(order?.notes));
});

test("the customer changes the quantity while the silent turn is held: two cameras stay two cameras", async () => {
  const ids = seed("quantity");
  const { done, latch } = await startHeldSilent(ids);
  say(state, ids.conv, "customer", "მაშინ 2 მინდა", 8_000);
  await liveBooks(ids.conv, { ...SILENT_ARGS, items: [{ sku: "solar-4g", quantity: 2, unitPriceGel: 220 }], customerQuote: "მაშინ 2 მინდა" });
  assert.equal(Number(openOrder(ids.conv)?.totalGel), 440);
  latch.release();
  await done;
  assert.deepEqual(linesOf(state, openOrder(ids.conv)), ["solar-4g x2 @220"]);
  assert.equal(Number(openOrder(ids.conv)?.totalGel), 440);
  assert.equal(stock("solar-4g"), 4, "the second camera was not handed back to the shelf");
});

test("the customer corrects the phone while the silent turn is held: the corrected number is not overwritten", async () => {
  const ids = seed("phone");
  const { done, latch } = await startHeldSilent(ids);
  say(state, ids.conv, "customer", "ნომერი შეგეშალათ, 555000888", 8_000);
  await liveBooks(ids.conv, { ...SILENT_ARGS, customerPhone: "555000888", customerQuote: "ნომერი შეგეშალათ" });
  latch.release();
  await done;
  assert.equal(openOrder(ids.conv)?.customerPhone, "555000888");
});

test("the customer withdraws while the silent turn is held: no order is booked for them", async () => {
  const ids = seed("withdrawal");
  const { done, latch } = await startHeldSilent(ids);
  say(state, ids.conv, "customer", "გავაუქმებ, გადავიფიქრე", 8_000);
  // The live turn that answers it has nothing to cancel (the silent turn has not written yet) and says so; then the late write comes.
  const { salesTools } = await import("./tools");
  const cancel = salesTools({ conversationId: ids.conv, channel: "messenger" }).find((candidate) => candidate.name === "cancel_order")!;
  assert.ok((await cancel.execute({ reason: "გადავიფიქრე" })).content, "cancel_order answered");
  latch.release();
  await done;
  assert.equal(ordersOf(state, ids.conv).length, 0, "no pending order for a customer who withdrew");
  assert.equal(stock("solar-4g"), 6);
  // The net behind it re-asked too: its classifier ran on the stale transcript, and its write was stopped.
  assert.equal(endpoint.classifierCalls, 1);
});

test("an order that already exists is not repriced from an old reading when the customer wrote again (the AFTER-4 shape)", async () => {
  const conv = "conv-existing";
  addConversation(state, conv);
  const { recordOrder } = await import("@/lib/sales/orders");
  const booked = await recordOrder({ items: [{ sku: "solar-4g", quantity: 1 }], conversationId: conv, channel: "messenger", source: "bot", actor: "bot", customerName: "ნინო", customerPhone: "555000777", deliveryAddress: "თბილისი, ტესტის 7" });
  (state.orders.find((order) => order.id === booked.orderId) as Row).createdAt = new Date(Date.now() - 600_000);
  say(state, conv, "customer", "ცოტა ძვირია", 420_000);
  say(state, conv, "page_human", OWNER_PRICE, 360_000);
  const c1 = say(state, conv, "customer", "კარგი, რა ჯამი გამოვა?", 60_000);
  const o1 = say(state, conv, "page_human", "მიღებულია", 40_000);
  const ids = { conv, c1, o1 };
  silentBooks({ items: [{ sku: "solar-4g", quantity: 1, unitPriceGel: 220 }], ownerTerms: OWNER_PRICE, customerQuote: "კარგი" });
  const latch = makeLatch();
  endpoint.silent.hold = latch;
  const done = startSilent(ids, "კარგი, რა ჯამი გამოვა?");
  assert.ok(await until(() => endpoint.silent.requests.length === 1));
  say(state, conv, "customer", "მაშინ 2 მინდა", 8_000);
  await liveBooks(conv, { items: [{ sku: "solar-4g", quantity: 2, unitPriceGel: 220 }], ownerTerms: OWNER_PRICE, customerQuote: "მაშინ 2 მინდა" });
  latch.release();
  await done;
  assert.deepEqual(linesOf(state, openOrder(conv)), ["solar-4g x2 @220"]);
  assert.equal(stock("solar-4g"), 4);
});

test("two silent turns in an owner-led chat: the older one, written last, does not put its reading over the newer one's", async () => {
  const ids = seed("twosilent");
  // Request order: turn 1 (held) is first, turn 2's two requests next, turn 1's second request when it is released.
  endpoint.silent.script.push(
    { toolCalls: [{ name: "record_order", args: SILENT_ARGS }] },
    { toolCalls: [{ name: "record_order", args: { ...SILENT_ARGS, items: [{ sku: "solar-4g", quantity: 2, unitPriceGel: 220 }], customerQuote: "მაშინ 2 მინდა" } }] },
    { text: "DONE" },
    { text: "DONE" },
  );
  const latch = makeLatch();
  endpoint.silent.hold = latch;
  const first = startSilent(ids);
  assert.ok(await until(() => endpoint.silent.requests.length === 1));
  // The customer writes again and the owner answers that too: a second burst left to the owner, a second silent turn.
  const c2 = say(state, ids.conv, "customer", "მაშინ 2 მინდა", 6_000);
  const o2 = say(state, ids.conv, "page_human", "კარგი, 2 ცალი", 0);
  await startSilent({ conv: ids.conv, c1: c2, o1: o2 }, "მაშინ 2 მინდა", "კარგი, 2 ცალი");
  assert.deepEqual(linesOf(state, openOrder(ids.conv)), ["solar-4g x2 @220"], "the newer turn booked what the customer then asked for");
  latch.release();
  await first;
  assert.deepEqual(linesOf(state, openOrder(ids.conv)), ["solar-4g x2 @220"], `the older turn's write is refused: ${describeOrder(state, openOrder(ids.conv))}`);
  assert.equal(stock("solar-4g"), 4);
});

// --- the customer had already written when the owner's answer was seen -------------------------------------------

test("a customer who is already writing again when the answer is seen: no silent turn and no net (the wait outcome's entry)", async () => {
  const ids = seed("waitentry");
  silentBooks();
  say(state, ids.conv, "customer", "და ბარათიც", 5_000);
  await startSilent(ids);
  assert.equal(endpoint.silent.requests.length, 0, "no silent turn: the turn that answers 'და ბარათიც' books");
  assert.equal(endpoint.classifierCalls, 0, "and no safety-net pass either");
  assert.equal(ordersOf(state, ids.conv).length, 0);
  assert.ok(warnings.some((line) => line.includes("no booking pass") && line.includes("the customer wrote again")), `the skip is in the log: ${warnings.join(" | ")}`);
});

// --- what does not count as the customer writing -----------------------------------------------------------------

test("a like or a sticker (a blank row with no media) is not a reason to wait: no turn answers it, so the silent turn books", async () => {
  const ids = seed("sticker");
  const { done, latch } = await startHeldSilent(ids);
  say(state, ids.conv, "customer", "", 5_000);
  latch.release();
  await done;
  assert.deepEqual(linesOf(state, openOrder(ids.conv)), ["solar-4g x1 @220"], "the sale is booked at the owner's price, not lost to a thumbs-up");
});

test("a voice note that is still being transcribed, or a photo, IS the customer writing: a live turn answers it once it is understood", async () => {
  setBaselineEnv({ BOT_MEDIA: "1" });
  for (const [label, kind, status] of [["voice, pending", "audio", "pending"], ["photo, done", "image", "done"]] as const) {
    state.orders.length = 0;
    endpoint.silent.requests.length = 0;
    endpoint.silent.script.length = 0;
    endpoint.classifierCalls = 0;
    const ids = seed(`media-${label.replace(/\W+/g, "-")}`);
    silentBooks();
    const blank = say(state, ids.conv, "customer", "", 5_000);
    addMedia(state, blank, ids.conv, { kind, status, text: status === "done" ? "a camera" : null });
    await startSilent(ids);
    assert.equal(endpoint.silent.requests.length, 0, `${label}: the silent turn does not run`);
    assert.equal(endpoint.classifierCalls, 0, `${label}: nor does the net`);
  }
});

test("a blank row whose media was skipped does not count (nothing will answer it)", async () => {
  setBaselineEnv({ BOT_MEDIA: "1" });
  const ids = seed("media-skipped");
  silentBooks();
  const blank = say(state, ids.conv, "customer", "", 5_000);
  addMedia(state, blank, ids.conv, { kind: "image", status: "skipped" });
  await startSilent(ids);
  assert.ok(endpoint.silent.requests.length >= 1, "the silent turn ran");
  assert.deepEqual(linesOf(state, openOrder(ids.conv)), ["solar-4g x1 @220"]);
});

// --- the controls: nothing it should not touch -----------------------------------------------------------------------

test("control: the silent turn finishes first, then the live turn restates the basket: camera and card, as before", async () => {
  const ids = seed("control");
  silentBooks();
  await startSilent(ids);
  assert.deepEqual(linesOf(state, openOrder(ids.conv)), ["solar-4g x1 @220"], "the silent turn booked the owner's price");
  assert.ok(String(openOrder(ids.conv)?.notes).includes("Owner answered in the chat"), "and the owner's answer is on it");
  say(state, ids.conv, "customer", "და ბარათიც", 3_000);
  await liveBooks(ids.conv, { ...SILENT_ARGS, items: [{ sku: "solar-4g", quantity: 1, unitPriceGel: 220 }, { sku: "sd-64gb", quantity: 1 }], customerQuote: "და ბარათიც" });
  assert.deepEqual(linesOf(state, openOrder(ids.conv)), ["sd-64gb x1 @30", "solar-4g x1 @220"]);
  assert.equal(Number(openOrder(ids.conv)?.totalGel), 250);
});

test("control: a silent turn's own second call (the address it lacked first) is not refused as 'the order moved'", async () => {
  const ids = seed("selfwrite");
  const { deliveryAddress: _unused, ...noAddress } = SILENT_ARGS;
  void _unused;
  endpoint.silent.script.push({ toolCalls: [{ name: "record_order", args: noAddress }] }, { toolCalls: [{ name: "record_order", args: SILENT_ARGS }] }, { text: "DONE" });
  await startSilent(ids);
  const order = openOrder(ids.conv);
  assert.equal(order?.deliveryAddress, "თბილისი, ტესტის 7", `the second call completed the order: ${describeOrder(state, order)}`);
  assert.deepEqual(linesOf(state, order), ["solar-4g x1 @220"]);
  assert.ok(silentToolResults().every((result) => result.ok === true), JSON.stringify(silentToolResults()));
});

// --- the order moved under the turn (R2-XC-1's belt, with no new customer message) ----------------------------------------

test("a person edits the order while the silent turn is held: the write from the older reading is refused", async () => {
  const ids = seed("edited");
  const { done, latch } = await startHeldSilent(ids);
  // No new customer message: only the order changes (the owner books it by hand on the dashboard, say).
  const { recordOrder } = await import("@/lib/sales/orders");
  await recordOrder({ items: [{ sku: "solar-4g", quantity: 3, unitPriceGel: 200 }], conversationId: ids.conv, channel: "messenger", source: "manual", actor: "dashboard", customerName: "ნინო", customerPhone: "555000999", deliveryAddress: "თბილისი, ვაკე" });
  latch.release();
  await done;
  const order = openOrder(ids.conv);
  assert.deepEqual(linesOf(state, order), ["solar-4g x3 @200"], `the hand-made order is as the person left it: ${describeOrder(state, order)}`);
  assert.equal(order?.customerPhone, "555000999");
  assert.equal(silentToolResults()[0]?.orderChanged, true, JSON.stringify(silentToolResults()[0]));
  assert.ok(warnings.some((line) => line.includes("the chat's order changed")), warnings.join(" | "));
});

// --- the net's own write (the classifier call takes seconds) ----------------------------------------------------------

test("the net, with no silent turn, does not book from a stale transcript when the customer writes while its classifier runs", async () => {
  // The owner named no price, so there is no silent turn and the net books the catalog price: held on its classifier call.
  const conv = "conv-net";
  addConversation(state, conv);
  say(state, conv, "customer", "რა ღირს სოლარი?", 150_000);
  say(state, conv, "page_human", "გამარჯობა, გისმენთ", 120_000);
  const c1 = say(state, conv, "customer", C1_TEXT, 40_000);
  const o1 = say(state, conv, "page_human", "მიღებულია", 33_000);
  const latch = makeLatch();
  endpoint.classifierHold = latch;
  const net = startSilent({ conv, c1, o1 });
  assert.ok(await until(() => endpoint.classifierCalls === 1), "the net is waiting on its classifier");
  say(state, conv, "customer", "გავაუქმებ, გადავიფიქრე", 5_000);
  latch.release();
  await net;
  assert.equal(endpoint.silent.requests.length, 0, "no silent turn: the owner named no price");
  assert.equal(ordersOf(state, conv).length, 0, "the withdrawal is not booked over");
  assert.equal(stock("solar-4g"), 6);
  assert.ok(warnings.some((line) => line.includes("safety net for") && line.includes("the customer wrote again")), `the refusal is in the log: ${warnings.join(" | ")}`);
});

test("control: with nothing written meanwhile the same net books as it always did", async () => {
  const conv = "conv-net-control";
  addConversation(state, conv);
  say(state, conv, "customer", "რა ღირს სოლარი?", 150_000);
  say(state, conv, "page_human", "გამარჯობა, გისმენთ", 120_000);
  const c1 = say(state, conv, "customer", C1_TEXT, 40_000);
  const o1 = say(state, conv, "page_human", "მიღებულია", 33_000);
  await startSilent({ conv, c1, o1 });
  assert.equal(ordersOf(state, conv).length, 1);
  assert.ok(String(openOrder(conv)?.notes).includes("Booked by the safety net"));
});
