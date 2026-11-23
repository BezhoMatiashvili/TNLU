import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { addConversation, addProduct, describeOrder, installFakePrisma, ordersOf, say } from "@/lib/testing/fakePrisma";
import { defaultVerdict, installFakeFetch, setBaselineEnv, until } from "@/lib/testing/fakeModel";

// R3-XC-DEFER-1. When the customer writes again after the owner's answer, the silent booking turn and the net stand down and leave the
// booking to the turn that answers that next message (reply.silentRace.test.ts, reply.silentStamp.test.ts). If THAT turn fails
// (the provider is down, every retry of the reply validator was spent) the customer gets the apology, and until now nothing booked
// the commitment the owner had just agreed to: the net ran only after a delivered reply. These tests drive the real queue
// (scheduleBurstReply -> claimReadyBurst -> settle -> leaveToOwner -> catchSaleLeftToOwner, then the timer -> claim -> replyToMessage)
// against the in-memory database, a scripted model and a stub of the Send API, so nothing leaves the process.

// The queue reads its quiet window when it is imported: set before anything is.
process.env.BOT_QUIET_WINDOW_MS = "400";

const fake = installFakePrisma();
const endpoint = installFakeFetch();
const { state } = fake;
{
  // The photo-intent step reads products with an images filter, which the stand-in does not model: these chats have no photos.
  const db = fake.db as unknown as { product: { findMany: (args?: { where?: Record<string, unknown> }) => Promise<unknown> } };
  const original = db.product.findMany.bind(db.product);
  db.product.findMany = async (args) => (args?.where && "images" in args.where ? [] : original(args));
}

const sent: string[] = [];
const modelFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (url.hostname === "graph.facebook.com") {
    if (url.pathname.endsWith("/me/messages")) {
      sent.push(String(JSON.parse(new URLSearchParams(String(init?.body ?? "")).get("message") ?? "{}").text ?? ""));
      return new Response(JSON.stringify({ message_id: `m_bot_${sent.length}` }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ access_token: "page-token", id: "page_1", data: [] }), { status: 200, headers: { "content-type": "application/json" } });
  }
  return modelFetch(input, init);
}) as typeof fetch;

const logs: string[] = [];
console.warn = (...args: unknown[]) => void logs.push(args.map(String).join(" "));
console.error = (...args: unknown[]) => void logs.push(args.map(String).join(" "));

const BOOK_ARGS = {
  items: [{ sku: "solar-4g", quantity: 1, unitPriceGel: 220 }],
  ownerTerms: "220-ად მოგცემთ",
  customerName: "ნინო",
  customerPhone: "555000777",
  deliveryAddress: "თბილისი, ტესტის 7",
  customerQuote: "ვიყიდი",
};
const C1_TEXT = "ვიყიდი, ნინო, 555000777, თბილისი, ტესტის 7";

beforeEach(() => {
  // No Graph thread read: the rows are in the database, and the queue must not wait on a stub for them.
  setBaselineEnv({ BOT_THREAD_REFRESH: "0", BOT_QUIET_WINDOW_MS: "400" });
  process.env.META_SYSTEM_USER_TOKEN = "tok";
  process.env.META_GRAPH_API_VERSION = "v21.0";
  for (const list of [state.products, state.orders, state.messages, state.attempts, state.movements, state.media]) list.length = 0;
  state.convs.clear();
  state.settings.clear();
  state.westoreLocked.clear();
  state.settings.set("bot_enabled_global", true);
  sent.length = 0;
  logs.length = 0;
  endpoint.classifierCalls = 0;
  endpoint.classifierHold = null;
  endpoint.verdict = defaultVerdict({ sku: "solar-4g" });
  for (const channel of [endpoint.silent, endpoint.live]) {
    channel.script.length = 0;
    channel.requests.length = 0;
    channel.hold = null;
  }
  addProduct(state, { sku: "solar-4g", name: "Solar 4G camera", nameKa: "მზის პანელიანი 4G კამერა", salePriceGel: 250, stockQty: 6 });
});
after(() => {
  const timers = (globalThis as unknown as { __tnluReplyTimers?: Map<string, NodeJS.Timeout> }).__tnluReplyTimers;
  for (const timer of timers?.values() ?? []) clearTimeout(timer);
  timers?.clear();
});

/** The owner named 220 earlier, the customer committed with details, the owner acknowledged; then the customer writes again inside the quiet window. */
function seed(conv: string, opts: { committed: boolean }): void {
  addConversation(state, conv);
  const first = say(state, conv, "customer", opts.committed ? "რა ღირს სოლარი?" : "გამარჯობა", 150_000);
  say(state, conv, "page_human", "220-ად მოგცემთ", 120_000);
  state.attempts.push({ id: "att-first", channel: "messenger", conversationId: conv, replyingToMessageId: first, status: "owner_answered", sentMessageId: null, errorMessage: null, commentId: null, createdAt: new Date(Date.now() - 119_000) });
  say(state, conv, "customer", opts.committed ? C1_TEXT : "მადლობა", 12_000);
  say(state, conv, "page_human", "მიღებულია", 8_000);
  say(state, conv, "customer", "კარგი", 100);
}

async function runQueue(conv: string): Promise<void> {
  const { scheduleBurstReply } = await import("@/lib/bot/replyQueue");
  await scheduleBurstReply(conv);
  // The first claim hands over what the owner answered (wait outcome) and arms the timer for the newer message; the live turn runs
  // when the quiet window is over, and either sends a reply or the apology.
  await until(() => sent.length > 0, 8_000);
  await new Promise((resolve) => setTimeout(resolve, 900));
}

test("the live turn that answers the next message fails: the apology goes out and the net books the commitment, at the catalog price, flagged", async () => {
  const conv = "conv-failed-live";
  seed(conv, { committed: true });
  endpoint.live.script.push({ status: 500 });
  await runQueue(conv);
  const { FALLBACK_REPLY_TEXT } = await import("@/lib/bot/fallbackText");
  assert.deepEqual(sent, [FALLBACK_REPLY_TEXT], "the customer got the apology and nothing else");
  const orders = ordersOf(state, conv);
  assert.equal(orders.length, 1, JSON.stringify(logs.slice(-4)));
  const order = orders[0];
  assert.match(describeOrder(state, order), /solar-4g x1 @250; total 250/, "the net cannot apply the owner's price: the catalog price");
  assert.equal(endpoint.live.requests.length, 1, "the live turn really ran, and failed at the provider");
  assert.match(String(order.notes), /CHECK PRICE/, "the owner is told to look at the price");
  assert.equal(order.customerPhone, "555000777");
  assert.ok(endpoint.classifierCalls >= 1, "the net's classifier ran after the apology");
});

test("the same failure with nothing committed: the apology goes out and nothing is booked", async () => {
  const conv = "conv-failed-live-no-commitment";
  seed(conv, { committed: false });
  endpoint.verdict = defaultVerdict({ committed: false, sku: null, quantity: null, customerPhone: null, deliveryAddress: null, evidenceQuote: null });
  endpoint.live.script.push({ status: 500 });
  await runQueue(conv);
  assert.equal(ordersOf(state, conv).length, 0);
  assert.equal(sent.length, 1, "only the apology");
});

test("a live turn that books before it fails is not booked twice by the net", async () => {
  const conv = "conv-booked-then-failed";
  seed(conv, { committed: true });
  // The model books at the owner's price, then its next call fails: the apology goes out, and the net must see the order that exists.
  endpoint.live.script.push({ toolCalls: [{ name: "record_order", args: BOOK_ARGS }] }, { status: 500 });
  await runQueue(conv);
  const orders = ordersOf(state, conv);
  assert.equal(orders.length, 1, "one order, not two");
  assert.match(describeOrder(state, orders[0]), /solar-4g x1 @220; total 220/, "the owner's price the live turn booked is untouched");
});
