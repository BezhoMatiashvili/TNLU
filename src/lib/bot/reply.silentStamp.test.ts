// The silent booking turn's and the net's "the customer wrote again" guard reads stamps the way the claim does (R3-FC2-STAMP-4,
// R3-XC-STAMP-1). A webhook stamps a message in milliseconds; a thread read or the sync stamps it with the start of its second, and
// that stamp is never corrected. The claim judges a customer row by the latest instant it can have arrived (pageRows.customerLatestMs),
// so a whole-second row in the owner's second is the live turn's to answer. The guard compared raw stamps, saw nothing after the owner,
// and let the detached writers book an order for a customer whose last word withdrew it.
//
// Production-faithful entry: the real webhook handlers (handleMessengerEvent, handlePageEcho), the real claim (scheduleBurstReply ->
// claimReadyBurst -> leaveToOwner -> catchSaleLeftToOwner) and the real thread read (refreshThread with the real
// prismaConversationStore, so the whole-second stamp is made by the repo's own code), against the in-memory fakePrisma / fakeModel.
// The owner's echo schedules its own claim the moment it is stored, so the booking pass starts BEFORE the customer's next message exists
// (outcome `none`): the guards that matter are the write-time re-check inside the silent turn and the net's stillCurrent.
import { beforeEach, test, after } from "node:test";
import assert from "node:assert/strict";
import { addConversation, addProduct, installFakePrisma, ordersOf, say, describeOrder } from "@/lib/testing/fakePrisma";
import { defaultVerdict, installFakeFetch, makeLatch, setBaselineEnv, until } from "@/lib/testing/fakeModel";
import type { EchoDeps } from "@/lib/bot/webhookInbox";
import type { ThreadRefreshDeps } from "@/lib/bot/threadRefresh";

const fake = installFakePrisma();
const endpoint = installFakeFetch();
const { state } = fake;
// The repo's modules capture globalThis.prisma when they load, so they are imported after the stand-in is installed (as the repo's own tests do).
let loaded: null | {
  handleMessengerEvent: typeof import("@/lib/bot/webhookInbox").handleMessengerEvent;
  handlePageEcho: typeof import("@/lib/bot/webhookInbox").handlePageEcho;
  refreshThread: typeof import("@/lib/bot/threadRefresh").refreshThread;
  resetThreadRefreshState: typeof import("@/lib/bot/threadRefresh").resetThreadRefreshState;
  prismaConversationStore: typeof import("@/lib/sync/conversationsSync").prismaConversationStore;
  scheduleBurstReply: typeof import("@/lib/bot/replyQueue").scheduleBurstReply;
  salesTools: typeof import("@/lib/bot/tools").salesTools;
} = null;
async function mods() {
  if (loaded) return loaded;
  const [inbox, refresh, sync, queue, tools] = await Promise.all([
    import("@/lib/bot/webhookInbox"),
    import("@/lib/bot/threadRefresh"),
    import("@/lib/sync/conversationsSync"),
    import("@/lib/bot/replyQueue"),
    import("@/lib/bot/tools"),
  ]);
  loaded = {
    handleMessengerEvent: inbox.handleMessengerEvent,
    handlePageEcho: inbox.handlePageEcho,
    refreshThread: refresh.refreshThread,
    resetThreadRefreshState: refresh.resetThreadRefreshState,
    prismaConversationStore: sync.prismaConversationStore,
    scheduleBurstReply: queue.scheduleBurstReply,
    salesTools: tools.salesTools,
  };
  return loaded;
}
const warnings: string[] = [];
console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(" "));
console.error = (...args: unknown[]) => void warnings.push(args.map(String).join(" "));

const PAGE = "page_1";
const OWNER_PRICE = "220-ად მოგცემთ";
const OWNER_GREETING = "გამარჯობა, მოგესალმებით";
const C1_TEXT = "ვიყიდი, ნინო, 555000777, თბილისი, ტესტის 7";
const C2_TEXT = "გავაუქმებ, გადავიფიქრე";
const SILENT_ARGS = { items: [{ sku: "solar-4g", quantity: 1, unitPriceGel: 220 }], ownerTerms: OWNER_PRICE, customerName: "ნინო", customerPhone: "555000777", deliveryAddress: "თბილისი, ტესტის 7", customerQuote: "ვიყიდი" };

beforeEach(async () => {
  setBaselineEnv();
  (await mods()).resetThreadRefreshState();
  for (const list of [state.products, state.orders, state.messages, state.attempts, state.movements, state.media]) list.length = 0;
  state.convs.clear();
  state.settings.clear();
  state.westoreLocked.clear();
  state.settings.set("bot_enabled_global", true);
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
});
after(() => {
  const timers = (globalThis as unknown as { __tnluReplyTimers?: Map<string, NodeJS.Timeout> }).__tnluReplyTimers;
  for (const timer of timers?.values() ?? []) clearTimeout(timer);
  timers?.clear();
});

// The stand-in database has no findUniqueOrThrow (setOrderStatus, which cancel_order calls, reads with it): the same read, throwing when missing.
const orderDelegate = (fake.db as unknown as { order: Record<string, (...a: unknown[]) => Promise<unknown>> }).order;
orderDelegate.findUniqueOrThrow = async (args: unknown) => {
  const found = await orderDelegate.findUnique(args);
  if (!found) throw new Error("no such order");
  return found;
};

const stock = () => Number(state.products.find((p) => p.sku === "solar-4g")?.stockQty);
const echoDeps: EchoDeps = {
  mode: () => "on",
  ownAppIds: () => ["app_own"],
  findConversationId: async (pageId, psid) => ([...state.convs.values()].find((c) => c.pageId === pageId && c.participantPsid === psid)?.conversationId as string | undefined) ?? null,
  isBotReply: async () => false,
  storeMessage: async (row) => {
    if (state.messages.some((m) => m.messageId === row.messageId)) return false;
    state.messages.push({ id: `msg_${row.messageId}`, messageId: row.messageId, conversationId: row.conversationId, senderId: row.pageId, senderName: null, senderType: "page_human", messageText: row.text, createdTime: row.createdTime, rawJson: {} });
    return true;
  },
  logEcho: async () => undefined,
  schedule: async (conversationId) => (await mods()).scheduleBurstReply(conversationId),
};
const customerEvent = (psid: string, mid: string, text: string, timestamp: number) => ({ sender: { id: psid }, recipient: { id: PAGE }, timestamp, message: { mid, text } });
const echoEvent = (psid: string, mid: string, text: string, timestamp: number) => ({ sender: { id: PAGE }, recipient: { id: psid }, timestamp, message: { mid, text, is_echo: true } });
const graphIso = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "+0000");
const graphDeps = (messages: { id: string; fromId: string; text: string; atMs: number }[]): ThreadRefreshDeps => ({
  pageIdOf: async () => PAGE,
  // Meta's thread read: newest first, created_time to the whole second.
  fetchMessages: async () => messages.map((m) => ({ id: m.id, from: { id: m.fromId }, message: m.text, created_time: graphIso(m.atMs) }) as never),
  store: async () => (await mods()).prismaConversationStore,
  now: () => Date.now(),
});

type Setup = { conv: string; psid: string; S: number };
/** c1 by its webhook (ms), the owner's echo by its webhook (ms): the owner's line lands 156 ms after the fragment, in the same second. */
async function openChat(name: string, ownerLine: string): Promise<Setup> {
  const conv = `conv-${name}`;
  const row = addConversation(state, conv);
  const psid = String(row.participantPsid);
  const S = Math.floor((Date.now() - 1500) / 1000) * 1000;
  say(state, conv, "customer", "რა ღირს სოლარი?", 150_000);
  say(state, conv, "page_human", ownerLine, 120_000);
  await (await mods()).handleMessengerEvent(PAGE, customerEvent(psid, `m_c1_${name}`, C1_TEXT, S + 358) as never);
  return { conv, psid, S };
}

async function ownerEchoAnswers(s: Setup, name: string): Promise<void> {
  // The echo is stored and its own claim runs at once: outcome `none`, ownerAnswered [c1], the detached booking pass starts HERE, before c2 exists.
  await (await mods()).handlePageEcho(PAGE, echoEvent(s.psid, `m_o1_${name}`, "მიღებულია", s.S + 514) as never, echoDeps);
}

/** How c2 reaches the database: "graph" = a thread read stores it first (whole second), then its webhook arrives (create-only stamp);  "webhook" = its webhook first (ms). */
async function customerWithdraws(s: Setup, name: string, how: "graph" | "webhook"): Promise<number> {
  const mid = `m_c2_${name}`;
  if (how === "graph") {
    await (await mods()).refreshThread(s.conv, {}, graphDeps([
      { id: mid, fromId: s.psid, text: C2_TEXT, atMs: s.S + 700 },
      { id: `m_o1_${name}`, fromId: PAGE, text: "მიღებულია", atMs: s.S + 514 },
      { id: `m_c1_${name}`, fromId: s.psid, text: C1_TEXT, atMs: s.S + 358 },
    ]));
  }
  await (await mods()).handleMessengerEvent(PAGE, customerEvent(s.psid, mid, C2_TEXT, s.S + 700) as never);
  return state.messages.find((m) => m.messageId === mid)!.createdTime instanceof Date ? (state.messages.find((m) => m.messageId === mid)!.createdTime as Date).getTime() - s.S : -1;
}

async function silentRun(name: string, how: "graph" | "webhook", release: "before-cancel" | "after-cancel") {
  endpoint.silent.script.push({ toolCalls: [{ name: "record_order", args: SILENT_ARGS }] }, { text: "DONE" });
  const latch = makeLatch();
  endpoint.silent.hold = latch;
  const s = await openChat(name, OWNER_PRICE);
  await ownerEchoAnswers(s, name);
  assert.ok(await until(() => endpoint.silent.requests.length === 1, 3_000), "the silent turn started from the echo's own claim and reached its model call");
  const c2StampOffset = await customerWithdraws(s, name, how);
  const cancel = (await mods()).salesTools({ conversationId: s.conv, channel: "messenger" }).find((t) => t.name === "cancel_order")!;
  const doCancel = async () => (await cancel.execute({ reason: "გადავიფიქრე" })).content as Record<string, unknown>;
  let cancelResult: Record<string, unknown> | undefined;
  if (release === "after-cancel") cancelResult = await doCancel(); // the live turn that answers the withdrawal ran first: nothing to cancel
  latch.release();
  await until(() => endpoint.silent.requests.length >= 2, 3_000);
  await new Promise((r) => setTimeout(r, 150));
  if (release === "before-cancel") cancelResult = await doCancel(); // the live turn runs after the silent write and sees the order
  const orders = ordersOf(state, s.conv);
  return { c2StampOffset, orders: orders.map((o) => `${String(o.status)}`), described: orders.map((o) => describeOrder(state, o)), stock: stock(), cancelResult, refusedWroteAgain: warnings.some((w) => w.includes("the customer wrote again")), warnings: warnings.filter((w) => w.includes("[sales]")).map((w) => w.slice(0, 160)) };
}

test("ROUTE: the echo's own claim starts the booking pass before c2 exists (outcome none); the start guard cannot see c2 in control or mixed", async () => {
  endpoint.silent.script.push({ toolCalls: [{ name: "record_order", args: SILENT_ARGS }] }, { text: "DONE" });
  const latch = makeLatch();
  endpoint.silent.hold = latch;
  const s = await openChat("route", OWNER_PRICE);
  await ownerEchoAnswers(s, "route");
  assert.ok(await until(() => endpoint.silent.requests.length === 1, 3_000), "the booking pass started from the echo's own claim and is on its model call");
  // The only "no booking pass" line is the one for the owner's older price line answering the opening question (c0), started by c1's own claim.
  const early = warnings.filter((w) => w.includes("no booking pass"));
  const attempts = state.attempts.map((a) => `${String(a.replyingToMessageId)}:${String(a.status)}`);
  console.log("ROUTE early returns:", early.length, "| attempts after the echo's claim:", JSON.stringify(attempts), "| c2 stored yet:", state.messages.some((m) => String(m.messageId).includes("c2")));
  assert.ok(!state.messages.some((m) => String(m.messageId).includes("c2")), "c2 does not exist when the booking pass starts");
  latch.release();
  await new Promise((r) => setTimeout(r, 300));
});

test("PREMISE: a thread read that stores c2 first leaves a whole-second stamp that c2's own webhook never corrects", async () => {
  const s = await openChat("premise", OWNER_PRICE);
  const offset = await customerWithdraws(s, "premise", "graph");
  console.log("PREMISE c2 stamp offset within the second after the webhook arrived (0 = whole second kept):", offset);
  assert.equal(offset, 0);
});

test("A  faithful none route, c2 via thread read (.000), silent write AFTER the live turn's cancel (slow silent call): order for the withdrawn customer?", async () => {
  const r = await silentRun("a", "graph", "after-cancel");
  console.log("A  ", JSON.stringify(r));
  assert.deepEqual(r.orders, [], "no order for a customer who withdrew");
});

test("A-ctl same, c2 by its webhook (.700): the write-time guard refuses", async () => {
  const r = await silentRun("actl", "webhook", "after-cancel");
  console.log("Actl", JSON.stringify(r));
  assert.deepEqual(r.orders, []);
});

test("B  faithful none route, c2 via thread read (.000), silent write BEFORE the live turn's cancel (the ordinary order): does the live turn's cancel correct it?", async () => {
  const r = await silentRun("b", "graph", "before-cancel");
  console.log("B  ", JSON.stringify(r));
  // Unpatched: the silent write lands (c2's whole-second stamp hides it), then the live turn's cancel_order takes it back. With the fix the
  // write is refused and nothing is booked. Either way no pending order is left once the withdrawal has been answered.
  assert.ok(r.orders.every((status) => status === "cancelled"), `no pending order is left: ${JSON.stringify(r.orders)}`);
  assert.equal(r.stock, 6, "stock back on the shelf");
});

// --- the net path: a chat where the owner never named money, so the silent turn is skipped and the net runs on every owner-left burst ---
async function netRun(name: string, how: "graph" | "webhook") {
  const latch = makeLatch();
  endpoint.classifierHold = latch;
  const s = await openChat(name, OWNER_GREETING);
  await ownerEchoAnswers(s, name);
  assert.ok(await until(() => endpoint.classifierCalls >= 1 || warnings.some((w) => w.includes("no booking pass")), 3_000), "the net reached its classifier call");
  await customerWithdraws(s, name, how);
  latch.release();
  await new Promise((r) => setTimeout(r, 400));
  const orders = ordersOf(state, s.conv);
  return { classifierCalls: endpoint.classifierCalls, silentRequests: endpoint.silent.requests.length, orders: orders.map((o) => String(o.status)), described: orders.map((o) => describeOrder(state, o)), stock: stock(), netYielded: warnings.some((w) => w.includes("the customer wrote again while it was reading")) };
}

test("N  net path (no owner money line): c2 via thread read (.000) while the classifier is held: does the net book?", async () => {
  const r = await netRun("n", "graph");
  console.log("N  ", JSON.stringify(r));
  assert.deepEqual(r.orders, [], "no order for a customer who withdrew");
});

test("N-ctl net path, c2 by its webhook (.700): the net yields", async () => {
  const r = await netRun("nctl", "webhook");
  console.log("Nctl", JSON.stringify(r));
  assert.deepEqual(r.orders, []);
});

// --- regression pins for the fix: it must not refuse a booking nobody wrote after, and it must leave the ordinary order alone -----------
async function direct(name: string, rows: { who: "customer" | "page_human"; id: string; text: string; atMs: number }[], answeredIds: string[], ownerId: string) {
  const conv = `conv-${name}`;
  addConversation(state, conv);
  say(state, conv, "customer", "რა ღირს სოლარი?", 150_000);
  say(state, conv, "page_human", OWNER_PRICE, 120_000);
  for (const row of rows) {
    state.messages.push({ id: `msg_${row.id}`, messageId: row.id, conversationId: conv, senderId: row.who === "customer" ? "psid" : PAGE, senderName: null, senderType: row.who, messageText: row.text, createdTime: new Date(row.atMs), rawJson: {} });
  }
  endpoint.silent.script.push({ toolCalls: [{ name: "record_order", args: SILENT_ARGS }] }, { text: "DONE" });
  const { catchSaleLeftToOwner } = await import("@/lib/bot/reply");
  await catchSaleLeftToOwner({ conversationId: conv, messageIds: answeredIds, customerText: C1_TEXT, ownerMessageId: ownerId, ownerText: "მიღებულია" });
  return { silentRequests: endpoint.silent.requests.length, orders: ordersOf(state, conv).map((o) => String(o.status)), stock: stock() };
}

test("P1 pin: two answered messages of one burst in one second (ms stamps): the booking pass books", async () => {
  const S = Math.floor((Date.now() - 40_000) / 1000) * 1000;
  const r = await direct("p1", [
    { who: "customer", id: "p1_c1a", text: "ვიყიდი", atMs: S + 100 },
    { who: "customer", id: "p1_c1", text: C1_TEXT, atMs: S + 358 },
    { who: "page_human", id: "p1_o1", text: "მიღებულია", atMs: S + 514 },
  ], ["p1_c1a", "p1_c1"], "p1_o1");
  console.log("P1 ", JSON.stringify(r));
  assert.deepEqual(r.orders, ["pending"]);
});

test("P2 pin: the answered message was stored by a thread read (whole second), the owner's line is in the next second: the booking pass books", async () => {
  const S = Math.floor((Date.now() - 40_000) / 1000) * 1000;
  const r = await direct("p2", [
    { who: "customer", id: "p2_c1", text: C1_TEXT, atMs: S },
    { who: "page_human", id: "p2_o1", text: "მიღებულია", atMs: S + 1_200 },
  ], ["p2_c1"], "p2_o1");
  console.log("P2 ", JSON.stringify(r));
  assert.deepEqual(r.orders, ["pending"]);
});

test("P3 pin: the ordinary order (the silent turn finishes first, c2 arrives later by a thread read, the live turn cancels): booked, then cancelled", async () => {
  endpoint.silent.script.push({ toolCalls: [{ name: "record_order", args: SILENT_ARGS }] }, { text: "DONE" });
  const s = await openChat("p3", OWNER_PRICE);
  await ownerEchoAnswers(s, "p3");
  assert.ok(await until(() => endpoint.silent.requests.length >= 2, 3_000), "the silent turn ran to its end before c2 existed");
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual(ordersOf(state, s.conv).map((o) => String(o.status)), ["pending"]);
  await customerWithdraws(s, "p3", "graph");
  const cancel = (await mods()).salesTools({ conversationId: s.conv, channel: "messenger" }).find((t) => t.name === "cancel_order")!;
  const result = (await cancel.execute({ reason: "გადავიფიქრე" })).content as Record<string, unknown>;
  console.log("P3 ", JSON.stringify({ orders: ordersOf(state, s.conv).map((o) => String(o.status)), stock: stock(), cancel: result.ok }));
  assert.deepEqual(ordersOf(state, s.conv).map((o) => String(o.status)), ["cancelled"]);
  assert.equal(stock(), 6);
});

test("P4 accepted behaviour change (fails unpatched by design): an ambiguous earlier fragment (Graph second, true arrival BEFORE c1) stored before the echo: the booking pass stands down to the live turn that answers it", async () => {
  const S = Math.floor((Date.now() - 40_000) / 1000) * 1000;
  const r = await direct("p4", [
    { who: "customer", id: "p4_c2", text: "რა ფერია?", atMs: S }, // Graph's whole second; arrived at .100, before c1
    { who: "customer", id: "p4_c1", text: C1_TEXT, atMs: S + 358 },
    { who: "page_human", id: "p4_o1", text: "მიღებულია", atMs: S + 514 },
  ], ["p4_c1"], "p4_o1");
  console.log("P4 ", JSON.stringify(r));
  assert.equal(r.silentRequests, 0, "no silent turn: the fragment may be after c1, and the turn that answers it reads the whole thread and books");
  assert.deepEqual(r.orders, []);
});
