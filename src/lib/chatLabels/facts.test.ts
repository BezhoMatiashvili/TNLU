import { test } from "node:test";
import assert from "node:assert/strict";
import { makeIsTest } from "@/lib/dashboard/filters";
import { factsHashOf } from "@/lib/chatLabels/taxonomy";
import {
  EPISODE_GAP_MS,
  ORDER_LEAD_MS,
  chatFactsOf,
  chatOrdersOf,
  episodeStartOf,
  inEpisode,
  loadChatFacts,
  messageFactsOf,
  orderFactsByChat,
  storedEpisodeStart,
  storedOrderFactsOf,
  prismaFactsDbFor,
  type FactsClient,
  type FactsDb,
  type FactsMessageRow,
  type FactsOrderRow,
} from "./facts";

const T0 = Date.parse("2026-10-30T10:00:00Z");
const at = (minutes: number) => new Date(T0 + minutes * 60_000);
const DAY_MIN = 24 * 60;

const row = (conversationId: string, senderType: string, messageText: string | null, minutes: number, rawJson: unknown = {}): FactsMessageRow => ({
  conversationId,
  senderType,
  messageText,
  rawJson,
  createdTime: at(minutes),
});

const order = (orderNumber: number, status: string, over: Partial<FactsOrderRow> = {}): FactsOrderRow => ({
  id: `order-${orderNumber}`,
  orderNumber,
  conversationId: "t_1",
  status,
  source: "bot",
  totalGel: "250.00",
  createdAt: at(0),
  customerName: null,
  items: [{ quantity: 1, product: { name: "Solar 4G camera" } }],
  ...over,
});

const noTests = makeIsTest([], []);

test("customerMessageCount counts what the customer typed: not photos, not notices, not the shop", () => {
  const facts = messageFactsOf([
    row("t_1", "page_human", "Giorgi Beridze replied to an ad.", 0),
    row("t_1", "customer", "ფასი?", 1),
    row("t_1", "customer", "", 2, { id: "m", from: { id: "1" }, message: "", created_time: "x" }),
    row("t_1", "customer", "[მომხმარებელმა გამოგზავნა: ფოტო — ბოტი შინაარსს ვერ ხედავს და ვერ ისმენს]", 3),
    row("t_1", "customer", "You missed a call from Giorgi.", 4),
    row("t_1", "page_bot", "150 ლარი", 5),
    row("t_1", "customer", "კარგი, ავიღებ", 6),
  ]);
  assert.equal(facts.customerMessageCount, 2);
  assert.equal(facts.messageCount, 7);
});

test("leftPhone reads the customer's raw text; a number the shop wrote doesn't count", () => {
  assert.equal(messageFactsOf([row("t_1", "customer", "ნომერი: 599 21 38 15", 0)]).leftPhone, true);
  assert.equal(messageFactsOf([row("t_1", "page_human", "დაგვირეკეთ 592 22 16 82", 0), row("t_1", "customer", "კარგი", 1)]).leftPhone, false);
  assert.equal(messageFactsOf([row("t_1", "customer", "250 ლარი, 2 ცალი", 0)]).leftPhone, false);
});

test("lastMessageAt is the newest row of any kind, an empty one included", () => {
  const facts = messageFactsOf([row("t_1", "customer", "ფასი?", 0), row("t_1", "page_human", "", 90), row("t_1", "page_bot", "150 ლარი", 30)]);
  assert.deepEqual(facts.lastMessageAt, at(90));
  assert.equal(messageFactsOf([]).lastMessageAt, null);
});

test("test orders are left out like Home leaves them out: by number, by id, by chat", () => {
  const isTest = makeIsTest(["t_owner_test"], [148, "order-uuid-x"]);
  const orders = chatOrdersOf(
    [
      order(152, "pending", { totalGel: "249.50", items: [{ quantity: 2, product: { name: "WiFi camera" } }] }),
      order(148, "delivered"),
      order(150, "cancelled", { id: "order-uuid-x" }),
      order(149, "delivered"),
    ],
    isTest,
  );
  assert.deepEqual(orders, [
    { orderNumber: 149, status: "delivered", totalGel: 250, items: ["Solar 4G camera"], createdAt: at(0) },
    { orderNumber: 152, status: "pending", totalGel: 249.5, items: ["WiFi camera × 2"], createdAt: at(0) },
  ]);
  const byChat = orderFactsByChat([order(160, "pending", { conversationId: "t_owner_test" }), order(161, "delivered", { conversationId: "t_2" }), order(162, "pending", { conversationId: null })], isTest);
  assert.deepEqual([...byChat.keys()], ["t_2"]);
  assert.deepEqual(byChat.get("t_2"), [{ orderNumber: 161, status: "delivered", totalGel: 250, createdAt: at(0) }]);
  // analysis-backfill orders are the owner's record of earlier sales: kept.
  assert.equal(chatOrdersOf([order(40, "delivered", { source: "analysis-backfill" })], noTests).length, 1);
});

test("chatFactsOf hashes the facts a label depends on", () => {
  const chat = chatFactsOf("t_1", [row("t_1", "customer", "ფასი? 555 52 54 46", 0)], [order(151, "pending")], noTests);
  assert.deepEqual(chat.facts, { orders: [{ orderNumber: 151, status: "pending", totalGel: 250 }], customerMessageCount: 1, leftPhone: true });
  assert.equal(chat.factsHash, factsHashOf(chat.facts));
  assert.equal(chat.orders[0]!.items[0], "Solar 4G camera");
});

test("loadChatFacts: one entry per chat, messages in time order, Home's exclusions by default", async () => {
  const calls: string[][] = [];
  const db: FactsDb = {
    exclusions: async () => ({ conversationIds: [], orderRefs: [148] }),
    messagesFor: async (ids) => {
      calls.push(ids);
      return [row("t_1", "page_bot", "150 ლარი", 5), row("t_1", "customer", "ფასი?", 1), row("t_2", "customer", "გამარჯობა", 0)];
    },
    ordersFor: async () => [order(148, "delivered", { customerName: "ტესტი" }), order(151, "pending", { customerName: "ნინო კაპანაძე" })],
    participantNames: async () => [
      { conversationId: "t_1", participantName: "Nino Kapanadze" },
      { conversationId: "t_2", participantName: null },
    ],
  };
  const loaded = await loadChatFacts(["t_1", "t_2", "t_1", "t_3"], { db });
  assert.deepEqual(calls, [["t_1", "t_2", "t_3"]]);
  assert.deepEqual([...loaded.keys()], ["t_1", "t_2", "t_3"]);
  assert.deepEqual(loaded.get("t_1")!.messages.map((m) => m.messageText), ["ფასი?", "150 ლარი"]);
  assert.deepEqual(loaded.get("t_1")!.episode.map((m) => m.messageText), ["ფასი?", "150 ლარი"]);
  assert.deepEqual(loaded.get("t_1")!.facts.facts.orders.map((o) => o.orderNumber), [151], "#148 is a test order");
  // Every name the chat's orders were booked under is masked, a test order's too.
  assert.deepEqual(loaded.get("t_1")!.names, ["Nino Kapanadze", "ტესტი", "ნინო კაპანაძე"]);
  assert.deepEqual(loaded.get("t_2")!.names, []);
  assert.equal(loaded.get("t_3")!.facts.lastMessageAt, null);
  assert.equal(loaded.get("t_3")!.facts.episodeStart, null);
  assert.equal((await loadChatFacts([], { db })).size, 0);
});

test("the latest episode starts after the last silence of 14 days, whoever wrote; any row order", () => {
  assert.equal(EPISODE_GAP_MS, 14 * DAY_MIN * 60_000);
  assert.equal(episodeStartOf([]), null);
  assert.deepEqual(episodeStartOf([{ createdTime: at(5) }, { createdTime: at(0) }]), at(0), "no gap: the first message");
  const gaps = [0, 10 * DAY_MIN, 24 * DAY_MIN + 1, 30 * DAY_MIN, 44 * DAY_MIN + 1, 45 * DAY_MIN];
  // 10 → 24 days is exactly 14 days (+1 min): a new episode; so is 30 → 44 (+1 min). Shuffled on purpose.
  assert.deepEqual(episodeStartOf([3, 0, 5, 1, 4, 2].map((i) => ({ createdTime: at(gaps[i]!) }))), at(44 * DAY_MIN + 1));
  assert.deepEqual(episodeStartOf([{ createdTime: at(0) }, { createdTime: at(14 * DAY_MIN - 1) }]), at(0), "just under 14 days is the same one");
  assert.deepEqual(episodeStartOf([{ createdTime: at(0) }, { createdTime: at(14 * DAY_MIN) }]), at(14 * DAY_MIN));
});

test("a buyer back 80 days after the purchase: the episode is the return, the old order only context", () => {
  const bought = 0;
  const back = 80 * DAY_MIN;
  const chat = chatFactsOf(
    "t_1",
    [
      row("t_1", "customer", "მზის კამერა მინდა, 599 21 38 15", bought),
      row("t_1", "page_bot", "შეკვეთა გაფორმდა", bought + 5),
      row("t_1", "customer", "მადლობა", bought + 3 * DAY_MIN),
      row("t_1", "customer", "კამერა აღარ იწერს, რა ვქნა?", back),
      row("t_1", "page_human", "", back + 30),
    ],
    [
      order(120, "delivered", { createdAt: at(bought + 5) }),
      // Booked the evening before the customer wrote: still this episode (ORDER_LEAD_MS).
      order(153, "pending", { createdAt: at(back - 20 * 60) }),
      order(140, "cancelled", { createdAt: at(back - 2 * DAY_MIN) }),
    ],
    noTests,
  );
  assert.deepEqual(chat.episodeStart, at(back));
  assert.deepEqual(chat.lastMessageAt, at(back + 30), "the watermark is still the newest row of the thread");
  assert.equal(chat.messageCount, 5, "every row of the thread");
  assert.equal(chat.customerMessageCount, 1, "the episode's");
  assert.equal(chat.leftPhone, false, "the phone was left with the first purchase");
  assert.deepEqual(chat.before, { messages: 3, lastAt: at(bought + 3 * DAY_MIN) });
  assert.deepEqual(chat.facts.orders.map((o) => o.orderNumber), [153]);
  assert.deepEqual(chat.earlierOrders, [
    { orderNumber: 120, status: "delivered", day: "2026-10-30", items: ["Solar 4G camera"] },
    { orderNumber: 140, status: "cancelled", day: "2027-01-16", items: ["Solar 4G camera"] },
  ]);
  assert.equal(chat.factsHash, factsHashOf({ orders: [{ orderNumber: 153, status: "pending", totalGel: 250 }], customerMessageCount: 1, leftPhone: false }));
  assert.deepEqual(storedOrderFactsOf(chat), {
    episodeStart: at(back).toISOString(),
    orders: [{ orderNumber: 153, status: "pending", totalGel: 250 }],
    earlierOrderNumbers: [120, 140],
  });
  // One episode: every order counts, the facts are the whole chat's.
  const one = chatFactsOf("t_1", [row("t_1", "customer", "ფასი? 555 52 54 46", 0)], [order(151, "pending", { createdAt: at(-10 * DAY_MIN) })], noTests);
  assert.deepEqual(one.facts.orders.map((o) => o.orderNumber), [], "an order 10 days before the chat began is not part of it");
  assert.equal(one.before, null);
  assert.ok(inEpisode(at(-ORDER_LEAD_MS / 60_000), at(0)));
  assert.ok(!inEpisode(at(-ORDER_LEAD_MS / 60_000 - 1), at(0)));
  assert.ok(inEpisode(at(-99 * DAY_MIN), null), "no episode known: every order counts");
});

test("the stored episode start is read leniently", () => {
  assert.deepEqual(storedEpisodeStart({ episodeStart: "2026-11-02T08:00:00.000Z", orders: [] }), new Date("2026-11-02T08:00:00.000Z"));
  assert.equal(storedEpisodeStart([{ orderNumber: 1, status: "delivered", totalGel: 250 }]), null, "a label written before episodes");
  assert.equal(storedEpisodeStart({ episodeStart: null }), null);
  assert.equal(storedEpisodeStart({ episodeStart: "yesterday" }), null);
  assert.equal(storedEpisodeStart(null), null);
});

test("a page_bot message counts as the bot's only when the reply log has it; the rest are the owner's", async () => {
  const { asOwnerUnlessBotReply } = await import("@/lib/chatLabels/facts");
  const rows = [
    { senderType: "page_bot", messageId: "m_reply", conversationId: "t_1", messageText: "250 ₾" },
    { senderType: "page_bot", messageId: "m_campaign", conversationId: "t_1", messageText: "მხოლოდ დღეს 220 ₾" },
    { senderType: "page_bot", conversationId: "t_1", messageText: "no id" },
    { senderType: "customer", messageId: "m_c", conversationId: "t_1", messageText: "?" },
    { senderType: "page_bot", messageId: "m_photo", conversationId: "t_1", messageText: "[photo] Solar 4G camera (sku=solar-4g)" },
    { senderType: "page_bot", messageId: "m_web", conversationId: "web:abc", messageText: "250 ₾, მიწოდება უფასოა" },
    { senderType: "page_bot", messageId: "m_empty", conversationId: "t_1", messageText: "" },
  ];
  const out = asOwnerUnlessBotReply(rows, new Set(["m_reply"]));
  assert.deepEqual(out.map((m) => m.senderType), ["page_bot", "page_human", "page_bot", "customer", "page_bot", "page_bot", "page_bot"]);
});

// --- photos and voice notes the bot understood -----------------------------------------------------------

const voice = (messageId: string, text: string) => ({ messageId, kind: "audio", status: "done", position: 0, reason: null, text, details: { speech: "clear", language: "ka", uncertain: [], seconds: 3 } });

function dbWithMedia(mediaFor?: FactsDb["mediaFor"]): FactsDb {
  return {
    exclusions: async () => ({ conversationIds: [], orderRefs: [] }),
    messagesFor: async () => [
      { ...row("t_1", "customer", "[მომხმარებელმა გამოგზავნა: ხმოვანი შეტყობინება; შინაარსი არ ჩანს — სთხოვეთ, კითხვა ტექსტით მოგწეროთ]", 0), messageId: "m_voice" },
      { ...row("t_1", "customer", "", 1), messageId: "m_photo" },
      { ...row("t_1", "customer", "გამარჯობა", 2), messageId: "m_text" },
    ],
    ordersFor: async () => [],
    participantNames: async () => [{ conversationId: "t_1", participantName: null }],
    ...(mediaFor ? { mediaFor } : {}),
  };
}

test("loadChatFacts: a voice note counts as something the customer said, with the number in it; a photo is a tag", async () => {
  const asked: string[][] = [];
  const db = dbWithMedia(async (ids) => {
    asked.push(ids);
    return [voice("m_voice", "ნომერია 555 52 54 46"), { messageId: "m_photo", kind: "image", status: "done", position: 0, reason: null, text: "კამერა", details: { category: "product", visibleText: [], brandOrModelRead: null, sensitive: false } }];
  });
  const loaded = (await loadChatFacts(["t_1"], { db })).get("t_1")!;
  assert.deepEqual(asked, [["t_1"]], "one query for the batch");
  assert.equal(loaded.facts.customerMessageCount, 2, "the voice note and the typed hello; the photo is not words");
  assert.equal(loaded.facts.leftPhone, true, "a number said aloud was left");
  assert.deepEqual(loaded.messages.map((m) => m.media?.length ?? 0), [1, 1, 0]);
  const state = (await import("./transcript")).buildChatState(loaded.episode, { orders: [] }).state;
  assert.deepEqual(state.messages.map((m) => m.who), ["customer", "customer", "customer"]);
  assert.ok(state.messages[0]!.text.startsWith("(voice message, auto-transcribed)"));
  assert.equal(state.messages[1]!.text, "[photo]");
});

test("loadChatFacts without a media reader, or with one that fails, reads the chat as before", async () => {
  const plain = (await loadChatFacts(["t_1"], { db: dbWithMedia() })).get("t_1")!;
  assert.equal(plain.facts.customerMessageCount, 1);
  assert.equal(plain.facts.leftPhone, false);
  assert.ok(plain.messages.every((m) => m.media === undefined));

  const realError = console.error;
  console.error = () => undefined;
  try {
    const failing = (await loadChatFacts(["t_1"], { db: dbWithMedia(async () => Promise.reject(new Error('relation "message_media" does not exist'))) })).get("t_1")!;
    assert.deepEqual([failing.facts.customerMessageCount, failing.facts.leftPhone], [1, false]);
  } finally {
    console.error = realError;
  }
});

test("prismaFactsDbFor reads the media only from a client that has the table's delegate", async () => {
  const none = { message: {}, order: {}, conversation: {}, botReplyAttempt: {} } as unknown as FactsClient;
  assert.equal(prismaFactsDbFor(none).mediaFor, undefined);
  const queries: unknown[] = [];
  const withTable = {
    ...none,
    messageMedia: {
      findMany: async (args: unknown) => {
        queries.push(args);
        return [voice("m_1", "გამარჯობა")];
      },
    },
  } as unknown as FactsClient;
  const rows = await prismaFactsDbFor(withTable).mediaFor!(["t_1", "t_2"]);
  assert.equal(rows.length, 1);
  assert.deepEqual((queries[0] as { where: unknown }).where, { conversationId: { in: ["t_1", "t_2"] }, kind: { in: ["image", "audio"] } });
});
