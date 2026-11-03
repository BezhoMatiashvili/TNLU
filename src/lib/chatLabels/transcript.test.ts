import { test } from "node:test";
import assert from "node:assert/strict";
import { estimateJevTokens as analyzeEstimate } from "@/lib/competitors/analyze";
import {
  MAX_MESSAGE_CHARS,
  NAME_MASK,
  TRANSCRIPT_BUDGET_TOKENS,
  attachmentTag,
  buildChatState,
  estimateJevTokens,
  nameMasker,
  nameWords,
  viewMessage,
  type TranscriptMessage,
} from "./transcript";

const msg = (senderType: string, messageText: string | null, rawJson: unknown = {}): TranscriptMessage => ({ senderType, messageText, rawJson });
const customer = (text: string) => msg("customer", text);
const owner = (text: string) => msg("page_human", text);
const bot = (text: string) => msg("page_bot", text);

/** A Messenger webhook event as handleMessengerEvent stores it. */
const webhookEvent = (message: Record<string, unknown>) => ({
  sender: { id: "psid" },
  recipient: { id: "page" },
  timestamp: 1_793_000_000_000,
  message: { mid: "m_1", ...message },
});

test("speakers: customer, bot and owner; empty and unknown rows are not shown", () => {
  assert.deepEqual(viewMessage(customer(" ფასი? ")), { kind: "text", who: "customer", text: "ფასი?" });
  assert.deepEqual(viewMessage(bot("150 ლარი")), { kind: "text", who: "bot", text: "150 ლარი" });
  assert.deepEqual(viewMessage(owner("დიახ")), { kind: "text", who: "owner", text: "დიახ" });
  // Graph's copy of an attachment-only message: no text and no attachment to show.
  assert.equal(viewMessage(msg("customer", "", { id: "m_x", from: { id: "1" }, message: "", created_time: "2026-10-30T04:25:46+0000" })), null);
  assert.equal(viewMessage(msg("customer", null)), null);
  assert.equal(viewMessage(msg("system", "hello")), null);
});

test("a photo, sticker or file shows as a tag when the stored row carries it", () => {
  const photo = msg("customer", "[მომხმარებელმა გამოგზავნა: ფოტო — ბოტი შინაარსს ვერ ხედავს და ვერ ისმენს]", webhookEvent({ attachments: [{ type: "image", payload: { url: "https://x" } }] }));
  assert.deepEqual(viewMessage(photo), { kind: "attachment", who: "customer", text: "[photo]" });
  assert.equal(attachmentTag(webhookEvent({ attachments: [{ type: "image", payload: { sticker_id: 369239263222822 } }] })), "[sticker]");
  assert.equal(attachmentTag(webhookEvent({ attachments: [{ type: "audio", payload: { url: "https://x" } }] })), "[attachment]");
  assert.equal(attachmentTag(webhookEvent({ text: "აი ფოტო", attachments: [{ type: "image" }] })), null, "typed text wins");
  assert.equal(attachmentTag({ message: "", attachments: { data: [{ mime_type: "image/jpeg" }] } }), "[photo]");
  assert.equal(attachmentTag({ message: "", attachments: { data: [{ mime_type: "video/mp4" }] } }), "[attachment]");
  assert.equal(attachmentTag({ sentByBot: true, productImage: { sku: "solar-4g" } }), null);
});

test("the webhook's placeholder text is an attachment even after the sync replaced rawJson", () => {
  const graphCopy = { id: "m_1", from: { id: "1" }, message: "", created_time: "2026-11-01T10:00:00+0000" };
  assert.deepEqual(viewMessage(msg("customer", "[მომხმარებელმა გამოგზავნა: ფოტო — ბოტი შინაარსს ვერ ხედავს და ვერ ისმენს]", graphCopy)), {
    kind: "attachment",
    who: "customer",
    text: "[photo]",
  });
  assert.equal(viewMessage(msg("customer", "[მომხმარებელმა გამოგზავნა: ფოტო, ხმოვანი შეტყობინება — ბოტი …]", graphCopy))?.text, "[attachment]");
  assert.equal(viewMessage(msg("customer", "[მომხმარებელმა გააზიარა ბმული: https://x — ბოტი მას ვერ ხსნის]", graphCopy))?.kind, "attachment");
  // The bot's own photo label is text the bot sent, kept as is.
  assert.deepEqual(viewMessage(bot("[photo] Solar 4G camera (sku=solar-4g)")), { kind: "text", who: "bot", text: "[photo] Solar 4G camera (sku=solar-4g)" });
});

test("Meta's notices lose the customer's name: a short note, or nothing", () => {
  assert.deepEqual(viewMessage(owner("Giorgi Beridze replied to an ad.")), { kind: "notice", who: "note", text: "[the customer replied to an ad]" });
  assert.deepEqual(viewMessage(owner("Hi Giorgi! Please let us know how we can help you.")), { kind: "notice", who: "note", text: "[automatic greeting]" });
  assert.equal(viewMessage(owner("Hi! Please let us know how we can help you!"))?.text, "[automatic greeting]");
  assert.equal(viewMessage(owner("Nino Kapanadze replied to a post. "))?.text, "[the customer replied to a post]");
  assert.equal(viewMessage(owner("You are responding to a user comment to a post on your Page. View comment.(https://facebook.com/1/videos/2)"))?.text, "[the chat started from a comment on a post]");
  assert.equal(viewMessage(customer("You missed a call from Beqa."))?.text, "[missed call]");
  assert.equal(viewMessage(owner("Beji Matiashvili assigned this conversation to Saba Martkoplishvili.")), null);
  assert.equal(viewMessage(owner("Auto-label added: Lead stage set to intake.")), null);
  // A customer's own words that merely mention an ad are text.
  assert.equal(viewMessage(customer("რეკლამაში ვნახე, ფასი?"))?.kind, "text");
});

test("phone numbers and e-mails are masked; the chat goes whole, oldest first, with its orders", () => {
  const built = buildChatState(
    [
      owner("Giorgi Beridze replied to an ad."),
      customer("გამარჯობა, ფასი?"),
      bot("150 ლარი"),
      customer("ჩემი ნომერი 599 21 38 15, მეილი giorgi.b@example.com"),
      msg("customer", ""),
    ],
    { orders: [{ orderNumber: 151, status: "pending", totalGel: 250, items: ["Solar 4G camera"] }] },
  );
  assert.deepEqual(built.state.messages, [
    { who: "note", text: "[the customer replied to an ad]" },
    { who: "customer", text: "გამარჯობა, ფასი?" },
    { who: "bot", text: "150 ლარი" },
    { who: "customer", text: "ჩემი ნომერი [number], მეილი [email]" },
  ]);
  assert.deepEqual(built.state.orders, [{ orderNumber: 151, status: "pending", totalGel: 250, items: ["Solar 4G camera"] }]);
  assert.equal(built.omitted, 0);
  assert.ok(!JSON.stringify(built.state).includes("599"));
  assert.deepEqual(Object.keys(built.state), ["messages", "orders"], "no earlierOrders key for a one-conversation chat");
});

test("the customer's name is masked in every message and in the orders: Latin, Georgian, any case", () => {
  const built = buildChatState(
    [
      customer("გამარჯობა, მე ვარ GIORGI beridze"),
      bot("მადლობა გიორგი! შეკვეთა გაფორმდა: გიორგი ბერიძე, ქუთაისი, ჭავჭავაძის 12"),
      owner("ნინოს ვუთხარი, ნინომ დაგირეკოს. Nino Kapanadze-ს ნომერი 555 52 54 46"),
      customer("ბერიძის სახელზე იყოს, ლევანს გადასცემს"),
    ],
    {
      orders: [{ orderNumber: 151, status: "pending", totalGel: 250, items: ["Solar 4G camera for Giorgi"] }],
      earlierOrders: [{ orderNumber: 120, status: "delivered", day: "2026-08-14", items: ["WiFi camera"] }],
      // participantName in Latin; orders booked under Georgian and Latin names.
      names: ["Giorgi Beridze", "ნინო კაპანაძე", "Nino Kapanadze", null, "ლევანი"],
    },
  );
  const text = JSON.stringify(built.state);
  for (const leaked of ["Giorgi", "GIORGI", "beridze", "გიორგი", "ბერიძე", "ბერიძის", "ნინო", "ნინოს", "ნინომ", "Nino", "Kapanadze", "ლევანს"]) {
    assert.ok(!text.includes(leaked), `${leaked} reached Jev`);
  }
  assert.equal(built.state.messages[0]!.text, `გამარჯობა, მე ვარ ${NAME_MASK} ${NAME_MASK}`);
  assert.equal(built.state.messages[1]!.text, `მადლობა ${NAME_MASK}! შეკვეთა გაფორმდა: ${NAME_MASK} ${NAME_MASK}, ქუთაისი, ჭავჭავაძის 12`, "the address stays");
  assert.equal(built.state.messages[2]!.text, `${NAME_MASK} ვუთხარი, ${NAME_MASK} დაგირეკოს. ${NAME_MASK} ${NAME_MASK}-ს ნომერი [number]`);
  assert.equal(built.state.orders[0]!.items[0], `Solar 4G camera for ${NAME_MASK}`);
});

test("a name is masked as a whole word only; initials and Meta's 'Facebook user' are no name", () => {
  const mask = nameMasker(["Gia Ana", "Facebook user", "Lo Ok"]);
  assert.equal(mask("gia, ana: magia, Giant, ანალოგი, გია და ანა"), `${NAME_MASK}, ${NAME_MASK}: magia, Giant, ანალოგი, ${NAME_MASK} და ${NAME_MASK}`);
  assert.equal(mask("I saw it on Facebook, user manual please"), "I saw it on Facebook, user manual please");
  assert.equal(mask("lo ok"), "lo ok", "words under 3 letters are not masked");
  assert.deepEqual(nameWords(["Giorgi  Beridze-Kapanadze", "giorgi", "ნინო", "Facebook user", "A.B."]), ["giorgi", "beridze", "kapanadze", "ნინო"]);
  assert.equal(nameMasker([])("Giorgi"), "Giorgi");
  // An e-mail goes as [email] first, whatever name is in it.
  assert.equal(buildChatState([customer("giorgi.b@example.com")], { orders: [], names: ["Giorgi"] }).state.messages[0]!.text, "[email]");
});

test("before the latest conversation: one note, and earlier orders as context only", () => {
  const filler = (i: number) => `შეტყობინება ${i} `.padEnd(220, "ა");
  const messages = [customer("FIRST: კამერა აღარ იწერს"), ...Array.from({ length: 300 }, (_, i) => bot(filler(i))), customer("LAST")];
  const built = buildChatState(messages, {
    orders: [],
    earlierOrders: [
      { orderNumber: 125, status: "cancelled", day: "2026-09-02", items: ["WiFi camera"] },
      { orderNumber: 120, status: "delivered", day: "2026-08-14", items: ["Solar 4G camera"] },
    ],
    earlier: { messages: 23, lastDay: "2026-08-20" },
  });
  const lines = built.state.messages;
  assert.deepEqual(lines[0], { who: "note", text: "[23 messages from an earlier conversation, until 2026-08-20, not shown]" });
  assert.equal(lines[1]!.text, "FIRST: კამერა აღარ იწერს");
  assert.match(lines[2]!.text, /^\[\d+ earlier messages left out\]$/);
  assert.equal(lines.at(-1)!.text, "LAST");
  assert.equal(Number(/\d+/.exec(lines[2]!.text)![0]), built.omitted, "the earlier conversation is not counted as clipped");
  assert.deepEqual(built.state.earlierOrders!.map((o) => o.orderNumber), [120, 125]);
  assert.ok(built.tokens <= TRANSCRIPT_BUDGET_TOKENS, `${built.tokens} tokens`);
  assert.equal(built.shown, 302);
  // No earlier messages: no note.
  assert.equal(buildChatState([customer("ფასი?")], { orders: [], earlier: null }).state.messages.length, 1);
});

test("a long chat keeps the first customer message and the ending, and says what was left out", () => {
  const filler = (i: number) => `შეტყობინება ${i} `.padEnd(220, "ა");
  const messages = [
    owner("Nino Kapanadze replied to an ad."),
    customer("FIRST: მზის კამერა მაინტერესებს"),
    ...Array.from({ length: 400 }, (_, i) => (i % 2 ? owner(filler(i)) : customer(filler(i)))),
    customer("LAST: შეკვეთა მინდა"),
  ];
  const built = buildChatState(messages, { orders: [] });
  const lines = built.state.messages;
  assert.ok(built.tokens <= TRANSCRIPT_BUDGET_TOKENS, `${built.tokens} tokens`);
  assert.deepEqual(lines[0], { who: "note", text: "[the customer replied to an ad]" });
  assert.equal(lines[1]!.text, "FIRST: მზის კამერა მაინტერესებს");
  assert.match(lines[2]!.text, /^\[\d+ earlier messages left out\]$/);
  assert.equal(lines[2]!.who, "note");
  assert.equal(lines.at(-1)!.text, "LAST: შეკვეთა მინდა");
  const leftOut = Number(/\d+/.exec(lines[2]!.text)![0]);
  assert.equal(leftOut, built.omitted);
  assert.equal(lines.length - 3 + leftOut, 400 + 1, "every message is either shown or counted");
});

test("a long page-side lead-in before the first customer message is left out too", () => {
  const long = (i: number) => `ინფორმაცია ${i} `.padEnd(400, "ბ");
  const messages = [...Array.from({ length: 60 }, (_, i) => owner(long(i))), customer("FIRST"), ...Array.from({ length: 60 }, (_, i) => bot(long(i))), customer("LAST")];
  const { state, tokens, omitted } = buildChatState(messages, { orders: [] });
  assert.ok(tokens <= TRANSCRIPT_BUDGET_TOKENS);
  assert.deepEqual(state.messages[0], { who: "note", text: "[60 earlier messages left out]" });
  assert.equal(state.messages[1]!.text, "FIRST");
  assert.equal(state.messages.at(-1)!.text, "LAST");
  assert.ok(omitted > 60);
});

test("a short opening before the first customer message is kept whole", () => {
  const filler = (i: number) => `შეტყობინება ${i} `.padEnd(220, "ა");
  const messages = [
    owner("სიახლე: მზის კამერა 250 ლარად"),
    owner("Nino Kapanadze replied to an ad."),
    customer("FIRST"),
    ...Array.from({ length: 300 }, (_, i) => bot(filler(i))),
    customer("LAST"),
  ];
  const { state, omitted } = buildChatState(messages, { orders: [] });
  assert.deepEqual(
    state.messages.slice(0, 3).map((l) => l.text),
    ["სიახლე: მზის კამერა 250 ლარად", "[the customer replied to an ad]", "FIRST"],
  );
  assert.equal(state.messages[3]!.text, `[${omitted} earlier messages left out]`);
  assert.equal(state.messages.at(-1)!.text, "LAST");
});

test("one huge message keeps its start", () => {
  const { state } = buildChatState([customer("ა".repeat(MAX_MESSAGE_CHARS * 3))], { orders: [] });
  assert.equal(state.messages[0]!.text.length, MAX_MESSAGE_CHARS + 1);
  assert.ok(state.messages[0]!.text.endsWith("…"));
});

test("the copied token estimate agrees with analyze.ts", () => {
  for (const value of [{ a: "გამარჯობა, ფასი?" }, ["hello", 42, null], "მზის 4G კამერა + 64GB", { messages: [], orders: [] }]) {
    assert.equal(estimateJevTokens(value), analyzeEstimate(value));
  }
});
