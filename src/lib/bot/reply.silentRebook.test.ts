import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { addConversation, addOrder, addProduct, describeOrder, installFakePrisma, linesOf, ordersOf, say, type Row } from "@/lib/testing/fakePrisma";
import { defaultVerdict, installFakeFetch, setBaselineEnv } from "@/lib/testing/fakeModel";

// R2-SILENT-REBOOK-1: when does the silent booking turn run, and when must it not.
//
// The safety net behind it has guards against re-booking a commitment that was already acted on (a 24-hour horizon, and only the
// latest exchange after a cancellation). The silent turn reads a WEEK of the thread, and in a chat where the owner named a price
// that week still holds the customer's old "ვიყიდი" with its name, phone and address: for a buyer who comes back to say thanks, a
// model that treated the old commitment as current would book a phantom second order at the old owner price, and nothing in code
// stopped it. So the turn is skipped when the chat has no open order and has a closed one from the last week, and when the open
// order is with Westore (all it could write there is an attention row). The net runs as before: at the catalog price, with CHECK
// PRICE. It is NOT skipped for an open order that is not at Westore: it reprices one the owner priced later.
// A decision for the owner, reported: a repeat buyer who was given a price then gets the catalog price and a flag, not his price.

const fake = installFakePrisma();
const endpoint = installFakeFetch();
const { state } = fake;

const OWNER_PRICE = "220-ად მოგცემთ, ხვალ მოგიტანთ";
const THANKS = "მადლობა, კამერა კარგად მუშაობს";
const DAY = 86_400_000;
const warnings: string[] = [];
console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(" "));
console.error = (...args: unknown[]) => void warnings.push(args.map(String).join(" "));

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
  endpoint.verdict = defaultVerdict({ committed: false, sku: null });
  for (const channel of [endpoint.silent, endpoint.live]) {
    channel.script.length = 0;
    channel.requests.length = 0;
    channel.hold = null;
  }
  addProduct(state, { sku: "solar-4g", name: "Solar 4G camera", nameKa: "მზის პანელიანი 4G კამერა", salePriceGel: 250, stockQty: 6 });
});

/** A buyer from three days ago, whose deal was at the owner's 220; today they write "thanks" and the owner answers before the claim. */
function returningBuyer(name: string): { conv: string; c1: string; o1: string } {
  const conv = `conv-${name}`;
  addConversation(state, conv);
  say(state, conv, "customer", "რა ღირს სოლარი?", 3 * DAY + 120_000);
  say(state, conv, "customer", "ვიყიდი, ნინო, 555000777, თბილისი, ტესტის 7", 3 * DAY + 60_000);
  say(state, conv, "page_human", OWNER_PRICE, 3 * DAY + 30_000);
  const c1 = say(state, conv, "customer", THANKS, 40_000);
  const o1 = say(state, conv, "page_human", "გაიხარეთ", 33_000);
  return { conv, c1, o1 };
}

/** What a model that treated the old commitment as current would do: book at the owner's price with the old details. */
function silentWouldBook(): void {
  endpoint.silent.script.push(
    {
      toolCalls: [
        {
          name: "record_order",
          args: {
            items: [{ sku: "solar-4g", quantity: 1, unitPriceGel: 220 }],
            ownerTerms: "220-ად მოგცემთ, ხვალ მოგიტანთ",
            customerName: "ნინო",
            customerPhone: "555000777",
            deliveryAddress: "თბილისი, ტესტის 7",
            customerQuote: "ვიყიდი",
          },
        },
      ],
    },
    { text: "DONE" },
  );
}

async function run(ids: { conv: string; c1: string; o1: string }, text = THANKS): Promise<void> {
  const { catchSaleLeftToOwner } = await import("./reply");
  await catchSaleLeftToOwner({ conversationId: ids.conv, messageIds: [ids.c1], customerText: text, ownerMessageId: ids.o1, ownerText: "გაიხარეთ" });
}

const pending = (conv: string): Row[] => ordersOf(state, conv).filter((order) => order.status === "pending");

// --- no silent turn for a chat whose order is closed -------------------------------------------------------------

test("a buyer whose order was delivered two days ago: no silent turn, no second order; the net runs as before", async () => {
  const ids = returningBuyer("delivered");
  addOrder(state, ids.conv, { status: "delivered", createdAt: new Date(Date.now() - 3 * DAY), deliveredAt: new Date(Date.now() - 2 * DAY) });
  silentWouldBook();
  await run(ids);
  assert.equal(endpoint.silent.requests.length, 0, "the silent turn did not run");
  assert.equal(pending(ids.conv).length, 0, "no phantom second order at the old price");
  assert.equal(stock(), 6, "and no unit left the shelf");
  assert.equal(endpoint.classifierCalls, 1, "the net read the exchange, as it always did");
});

test("a buyer whose order was cancelled two hours ago: the same", async () => {
  const ids = returningBuyer("cancelled");
  addOrder(state, ids.conv, { status: "cancelled", createdAt: new Date(Date.now() - 3 * DAY), cancelledAt: new Date(Date.now() - 2 * 3_600_000) });
  silentWouldBook();
  await run(ids);
  assert.equal(endpoint.silent.requests.length, 0);
  assert.equal(pending(ids.conv).length, 0);
});

test("the week is counted from when the order was created OR closed: one created ten days ago and delivered three days ago still counts", async () => {
  const ids = returningBuyer("delivered-late");
  addOrder(state, ids.conv, { status: "delivered", createdAt: new Date(Date.now() - 10 * DAY), deliveredAt: new Date(Date.now() - 3 * DAY) });
  silentWouldBook();
  await run(ids);
  assert.equal(endpoint.silent.requests.length, 0, "a filter on the creation day alone would have missed it");
});

test("an order that is closed AND older than the week does not stop the silent turn", async () => {
  const ids = returningBuyer("old-delivered");
  addOrder(state, ids.conv, { status: "delivered", createdAt: new Date(Date.now() - 12 * DAY), deliveredAt: new Date(Date.now() - 10 * DAY) });
  silentWouldBook();
  await run(ids);
  assert.ok(endpoint.silent.requests.length >= 1, "the silent turn ran");
});

test("the safety net's own cancelled rows (a lost sale superseded or dismissed) are not a closed deal", async () => {
  for (const source of ["bot-safety-net-booked", "bot-safety-net-lost"]) {
    state.orders.length = 0;
    endpoint.silent.requests.length = 0;
    endpoint.silent.script.length = 0;
    const ids = returningBuyer(`net-${source}`);
    addOrder(state, ids.conv, { status: "cancelled", source, createdAt: new Date(Date.now() - 2 * DAY), cancelledAt: new Date(Date.now() - DAY) });
    silentWouldBook();
    await run(ids);
    assert.ok(endpoint.silent.requests.length >= 1, `${source}: the silent turn ran`);
  }
});

test("a lost sale (a demand row) is not a closed order either", async () => {
  const ids = returningBuyer("lost");
  addOrder(state, ids.conv, { status: "lost", createdAt: new Date(Date.now() - DAY) });
  silentWouldBook();
  await run(ids);
  assert.ok(endpoint.silent.requests.length >= 1);
});

// --- a Westore order and a complete open order --------------------------------------------------------------------

test("an open order that is with Westore: no silent turn (a record_order could only write an attention row)", async () => {
  const ids = returningBuyer("westore");
  const order = addOrder(state, ids.conv, { status: "pending", createdAt: new Date(Date.now() - 600_000) });
  state.westoreLocked.add(String(order.id));
  silentWouldBook();
  await run(ids, "როდის მოვა?");
  assert.equal(endpoint.silent.requests.length, 0);
});

test("a complete open order that is NOT with Westore is still repriced by the silent turn (the owner priced it after the booking)", async () => {
  const conv = "conv-complete-open";
  addConversation(state, conv);
  const { recordOrder } = await import("@/lib/sales/orders");
  const booked = await recordOrder({ items: [{ sku: "solar-4g", quantity: 1 }], conversationId: conv, channel: "messenger", source: "bot", actor: "bot", customerName: "ნინო", customerPhone: "555000777", deliveryAddress: "თბილისი, ტესტის 7" });
  (state.orders.find((order) => order.id === booked.orderId) as Row).createdAt = new Date(Date.now() - 600_000);
  say(state, conv, "customer", "ცოტა ძვირია", 420_000);
  say(state, conv, "page_human", "220-ად მოგცემთ", 360_000);
  const c1 = say(state, conv, "customer", "კარგი, რა ჯამი გამოვა?", 60_000);
  const o1 = say(state, conv, "page_human", "მიღებულია", 40_000);
  endpoint.silent.script.push({ toolCalls: [{ name: "record_order", args: { items: [{ sku: "solar-4g", quantity: 1, unitPriceGel: 220 }], ownerTerms: "220-ად მოგცემთ", customerQuote: "კარგი" } }] }, { text: "DONE" });
  const { catchSaleLeftToOwner } = await import("./reply");
  await catchSaleLeftToOwner({ conversationId: conv, messageIds: [c1], customerText: "კარგი, რა ჯამი გამოვა?", ownerMessageId: o1, ownerText: "მიღებულია" });
  assert.deepEqual(linesOf(state, pending(conv)[0]), ["solar-4g x1 @220"], describeOrder(state, pending(conv)[0]));
});

// --- failing open --------------------------------------------------------------------------------------------------

test("a failed read of the chat's other orders runs the silent turn, as before this check existed, and says so once", async () => {
  const ids = returningBuyer("read-fails");
  const db = fake.db as { order: { findFirst: (args: { where?: Row }) => Promise<unknown> } };
  const original = db.order.findFirst;
  db.order.findFirst = async (args) => {
    if (args.where?.AND) throw new Error("the orders table is down");
    return original(args);
  };
  try {
    silentWouldBook();
    await run(ids);
  } finally {
    db.order.findFirst = original;
  }
  assert.ok(endpoint.silent.requests.length >= 1, "the silent turn ran");
  assert.equal(warnings.filter((line) => line.includes("could not check the chat's other orders")).length, 1, warnings.join(" | "));
});

function stock(): number {
  return Number(state.products.find((product) => product.sku === "solar-4g")?.stockQty);
}
