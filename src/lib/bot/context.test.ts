import { after, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { prisma } from "@/lib/db";
import type { PromptLesson } from "@/lib/botLearning/core/format";
import { renderMessage, type MediaView } from "./mediaCore";
import { SILENT_BOOKING_HEADING, buildSystemPrompt, type SystemPromptOptions } from "./context";

// The whole system prompt, built against a database that exists only in this file: the five reads
// buildSystemPrompt makes are answered from the fixtures below, so nothing connects anywhere.
//
// What it proves: a bot with no active lesson, in a chat with no photo or voice note, is sent
// exactly the prompt it was sent before lessons and media existed (the hashes were taken from the
// code as it stood on 6 Nov, with these same fixtures); and that no failure of the lessons read can
// stop a prompt from being built.

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

const settings: Record<string, unknown> = {
  bot_system_prompt: "შენ ხარ ანა, TNLU Security-ის კონსულტანტი. უპასუხე მოკლედ და თბილად.",
  bot_faqs: [
    { q: "მიწოდება რამდენ ხანში ხდება?", a: "თბილისში 1-2 სამუშაო დღე, რეგიონებში 2-3." },
    { q: "გარანტია აქვს?", a: "დიახ, 1 წელი." },
  ],
  bot_skills: [{ id: "s1", name: "objections", description: "How to answer a price objection.", body: "Lead with cash on delivery.", enabled: true }],
};

const row = (over: Record<string, unknown>) => ({
  id: String(over.sku),
  nameKa: null,
  aliases: [],
  category: null,
  description: null,
  stockQty: 0,
  isActive: true,
  kind: "item",
  freeDelivery: false,
  bundleComponents: [],
  ...over,
});
const products = [
  row({ sku: "solar-4g", name: "Solar 4G camera", nameKa: "მზის პანელიანი 4G კამერა", description: "Outdoor. Solar panel and battery. Needs a SIM card.", salePriceGel: 249, stockQty: 4 }),
  row({ sku: "wifi", name: "WiFi camera", nameKa: "WiFi კამერა", description: "Indoor. Plugs into mains power.", salePriceGel: 150, stockQty: 2 }),
  row({ sku: "4g-ups", name: "4G UPS camera", salePriceGel: 130, stockQty: 0, description: "Has a backup battery." }),
  row({ sku: "sd-64gb", name: "64GB card", nameKa: "64GB ბარათი", salePriceGel: 30, stockQty: 6 }),
  row({
    sku: "solar-kit",
    name: "Solar camera + card",
    nameKa: "კამერა + 64GB ბარათი",
    salePriceGel: 250,
    kind: "bundle",
    freeDelivery: true,
    description: "The camera with a memory card.",
    bundleComponents: [
      { quantity: 1, product: { id: "solar-4g", sku: "solar-4g", name: "Solar 4G camera", nameKa: "მზის პანელიანი 4G კამერა", aliases: [], stockQty: 4 } },
      { quantity: 1, product: { id: "sd-64gb", sku: "sd-64gb", name: "64GB card", nameKa: "64GB ბარათი", aliases: [], stockQty: 6 } },
    ],
  }),
];
const OPEN_ORDER = {
  orderNumber: 152,
  totalGel: 250,
  customerName: "ნინო",
  customerPhone: null,
  deliveryAddress: "თბილისი",
  notes: null,
  items: [{ productId: "solar-kit", quantity: 1, bundleContents: null, product: { sku: "solar-kit", name: "Solar camera + card", kind: "bundle" } }],
};

/** What the fake database answers; each test sets what it needs and afterEach puts it back. */
const world: { lessons: PromptLesson[] | Error; openOrder: unknown } = { lessons: [], openOrder: null };

type Delegate = Record<string, unknown>;
const originals: [Delegate, Delegate][] = [];
function stub(delegate: unknown, methods: Delegate) {
  const target = delegate as Delegate;
  originals.push([target, Object.fromEntries(Object.keys(methods).map((name) => [name, target[name]]))]);
  Object.assign(target, methods);
}
stub(prisma.appSetting, {
  findUnique: async (args: { where: { key: string } }) => (args.where.key in settings ? { key: args.where.key, value: settings[args.where.key] } : null),
});
stub(prisma.fbPage, { findUnique: async () => ({ pageId: "p1", name: "TNLU Security", category: "Security cameras", about: "კამერები მთელ საქართველოში" }) });
stub(prisma.product, { findMany: async () => products });
stub(prisma.order, { findFirst: async () => world.openOrder });
stub(prisma.bundleComponent, { findMany: async () => [] });
stub(prisma.botLesson, {
  findMany: async () => {
    if (world.lessons instanceof Error) throw world.lessons;
    return world.lessons;
  },
});

after(() => {
  for (const [target, methods] of originals) Object.assign(target, methods);
});
afterEach(() => {
  world.lessons = [];
  world.openOrder = null;
  delete process.env.BOT_LESSONS;
});

const OPTIONS: Record<string, SystemPromptOptions> = {
  plain: {},
  comment: { catalog: true, singleShot: true, replyLanguage: "ka" },
  messenger: { sales: true, conversationId: "t_1", skusWithPhotos: ["solar-4g", "wifi"], replyLanguage: "ka" },
  english: { sales: true, conversationId: "t_1", replyLanguage: "en" },
  owner: { sales: true, conversationId: "t_1", skusWithPhotos: ["solar-4g"], replyLanguage: "ka", ownerInThread: true },
};

/**
 * SHA-256 of the owner prompt with the sentence of OWNER_CLAUSE in it: the one prompt that changed on purpose. Re-pinned on
 * 7 Nov with BEFORE.owner below, for one reason only: the price paragraph of OWNER MESSAGES says what the order tool really
 * checks (MONEY-1; see NEW_PRICE_PARAGRAPH). The test of that paragraph proves nothing else in the prompt moved.
 */
const AFTER_OWNER_CLAUSE = { owner: "173075aca12eee872954dd77b71eb7e66617129c5fc1bd05e47ee63374a354a4" };

/**
 * SHA-256 of each prompt as the code built it on 6 Nov, before lessons and media were wired in. `owner` is the exception:
 * its price paragraph was reworded on 7 Nov (BEFORE_PRICE_REWORD is the hash it had until then).
 */
const BEFORE: Record<string, string> = {
  plain: "aa816ccbeccf097322e0b2b4b4bde03ebf4a663df2c22b59f1051f2b607915df",
  comment: "6521bebd52a29260bebe5fe37398fcb4b47093373980680ebf7d4a2d2788c256",
  messenger: "7208c5c4ab812701ea777edad1672f3aa0c28e568e18e74d5cf963d03c0e7e05",
  english: "f4aa7f8f794cce5b7aba854d8bb61078825161c37f3d488232b9fbce6a2e11d7",
  owner: "fe96138d93c374811d133f0e1bc532c925c0d765e308e888e89be540b4e14d23",
  withOrder: "2fb881a2afea6b86f2d801d96d7fc5a6cbefb2710442a8af77956ba02e644b41",
};

/**
 * The one sentence that was added to the prompt of a chat with owner lines (catalog.ts: the facts are
 * "the whole truth ... unless the owner told THIS customer otherwise"). Every other chat, and every
 * other word of this one, is as it was: BEFORE.owner is the hash with this clause taken out.
 */
const OWNER_CLAUSE = ", unless the owner told THIS customer otherwise in this chat (see OWNER MESSAGES)";

async function hashes(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [name, options] of Object.entries(OPTIONS)) {
    const prompt = await buildSystemPrompt("p1", options);
    // Taken out of the owner prompt only, and only after the dedicated test below has shown that it is there.
    out[name] = sha(name === "owner" ? prompt.replace(OWNER_CLAUSE, "") : prompt);
  }
  world.openOrder = OPEN_ORDER;
  out.withOrder = sha(await buildSystemPrompt("p1", OPTIONS.messenger));
  world.openOrder = null;
  return out;
}

const at = (iso: string) => new Date(iso);
function lesson(id: string, over: Partial<PromptLesson> = {}): PromptLesson {
  return {
    id,
    question: "ინსტრუქცია ქართულ ენაზე მოყვება?",
    answer: "დიახ, ვიდეო ინსტრუქციაა ქართულ ენაზე.",
    sku: null,
    decidedAt: at("2026-11-06T10:00:00Z"),
    createdAt: at("2026-11-05T10:00:00Z"),
    ...over,
  };
}

test("no active lesson and no media: every prompt is byte for byte what it was before", async () => {
  assert.deepEqual(await hashes(), BEFORE);
});

test("a chat with owner lines: the catalog's 'whole truth' sentence makes room for the owner, and nothing else moves", async () => {
  const prompt = await buildSystemPrompt("p1", OPTIONS.owner);
  assert.equal(prompt.split(OWNER_CLAUSE).length - 1, 1, "once");
  assert.ok(
    prompt.includes(`The facts under each product are the whole truth about it${OWNER_CLAUSE}. Never add a feature they do`),
    "inside the sentence that calls the facts the whole truth",
  );
  assert.equal(sha(prompt.replace(OWNER_CLAUSE, "")), BEFORE.owner, "the rest is byte for byte what it was");
  assert.equal(sha(prompt), AFTER_OWNER_CLAUSE.owner);
  // The same sentence in the lessons variant, and the prompts of chats without owner lines never carry it.
  world.lessons = [lesson("p", { sku: "solar-4g", question: "ხრახნები მოყვება?", answer: "დიახ, ხრახნებიც მოყვება." })];
  const withLessons = await buildSystemPrompt("p1", OPTIONS.owner);
  assert.ok(withLessons.includes(`The facts and the owner's answers under each product are the whole truth about it${OWNER_CLAUSE}. Never`));
  for (const name of ["plain", "comment", "messenger", "english"]) {
    assert.ok(!(await buildSystemPrompt("p1", OPTIONS[name])).includes("unless the owner told THIS customer"), name);
  }
  assert.ok(!withLessons.replace(OWNER_CLAUSE, "").includes("unless the owner told THIS customer"));
});

test("BOT_LESSONS=0 takes every lesson out again, to the byte", async () => {
  world.lessons = [lesson("g"), lesson("p", { sku: "solar-4g", question: "ხრახნები მოყვება?", answer: "დიახ, ხრახნებიც მოყვება." })];
  assert.notEqual(sha(await buildSystemPrompt("p1", OPTIONS.messenger)), BEFORE.messenger, "the lessons are in the prompt");
  process.env.BOT_LESSONS = "0";
  assert.deepEqual(await hashes(), BEFORE);
});

test("a lessons read that throws still yields the prompt, without lessons", async () => {
  world.lessons = new Error('relation "bot_lesson" does not exist');
  const logged: unknown[][] = [];
  const realError = console.error;
  console.error = (...args: unknown[]) => void logged.push(args);
  try {
    assert.deepEqual(await hashes(), BEFORE);
  } finally {
    console.error = realError;
  }
  assert.ok(logged.length <= 1, "logged once for the process, not once per reply");
});

test("a lesson no formatter expected (a row with a hole in it) costs the lessons, never the prompt", async () => {
  world.lessons = [{ ...lesson("broken"), question: null as unknown as string }];
  const realError = console.error;
  console.error = () => undefined;
  try {
    assert.equal(sha(await buildSystemPrompt("p1", OPTIONS.messenger)), BEFORE.messenger);
  } finally {
    console.error = realError;
  }
});

test("whole-shop lessons sit right after the FAQs; product lessons sit under their product", async () => {
  world.lessons = [
    lesson("late", { question: "განვადება გაქვთ?", answer: "სამწუხაროდ, განვადება არ გვაქვს.", decidedAt: at("2026-11-06T12:00:00Z") }),
    lesson("early"),
    lesson("solar", { sku: "solar-4g", question: "დამტენზე დავტოვო?", answer: "დიახ, შეგიძლიათ დატოვოთ." }),
    lesson("sold-out", { sku: "4g-ups", question: "ბატარეა რამდენ ხანს ძლებს?", answer: "რამდენიმე საათს ძლებს." }),
    lesson("priced", { answer: "დაახლოებით 30-50 ლარი დაგიჯდებათ." }),
  ];
  const prompt = await buildSystemPrompt("p1", OPTIONS.messenger);
  const general = [
    "Answers the owner gave customers himself. They are true for the whole shop and they add to the FAQs above, never override them: where one of them disagrees with an FAQ, the FAQ is current and wins, and the answer is out of date.",
    "Q: ინსტრუქცია ქართულ ენაზე მოყვება?\nA: დიახ, ვიდეო ინსტრუქციაა ქართულ ენაზე.",
    "Q: განვადება გაქვთ?\nA: სამწუხაროდ, განვადება არ გვაქვს.",
  ].join("\n\n");
  assert.ok(prompt.includes(`A: დიახ, 1 წელი.\n\n${general}\n\nSKILLS:`), "after the FAQs, before the skills, oldest approval first");
  assert.ok(
    prompt.includes(
      "  facts: Outdoor. Solar panel and battery. Needs a SIM card.\n  the owner's answers about it:\n    Q: დამტენზე დავტოვო? A: დიახ, შეგიძლიათ დატოვოთ.\n- WiFi კამერა",
    ),
  );
  assert.ok(prompt.includes("The facts and the owner's answers under each product are the whole truth about it."));
  assert.ok(!prompt.includes("რამდენიმე საათს"), "a lesson about a product that is out of stock leaves with it");
  assert.ok(!prompt.includes("30-50"), "a lesson that fails the lint is not rendered");

  // Take the lessons out by hand and the old prompt is what remains.
  const stripped = prompt
    .replace(`${general}\n\n`, "")
    .replace("\n  the owner's answers about it:\n    Q: დამტენზე დავტოვო? A: დიახ, შეგიძლიათ დატოვოთ.", "");
  const wholeTruth = (text: string, opening: string) => text.slice(text.indexOf(opening), text.indexOf("\n\n", text.indexOf(opening)));
  world.lessons = [];
  const plain = await buildSystemPrompt("p1", OPTIONS.messenger);
  assert.equal(stripped.replace(wholeTruth(stripped, "The facts and the owner's answers under"), wholeTruth(plain, "The facts under each product are the whole truth")), plain);
});

test("a channel with no catalog still gets the whole-shop lessons, and nothing about products", async () => {
  world.lessons = [lesson("g"), lesson("p", { sku: "solar-4g", question: "ხრახნები მოყვება?", answer: "დიახ, ხრახნებიც მოყვება." })];
  const prompt = await buildSystemPrompt("p1", OPTIONS.plain);
  assert.ok(prompt.includes("Answers the owner gave customers himself."));
  assert.ok(!prompt.includes("ხრახნები"));
});

/**
 * The price paragraph of OWNER MESSAGES as it stood on 6 Nov, and as it reads since it says what the order tool really
 * checks (MONEY-1): the tool looks for the number in something the owner typed and cannot tell a promise from a refusal.
 */
const OLD_PRICE_PARAGRAPH = [
  "A price, a discount or a gift the owner promised this customer is real: quote that price, not",
  "the catalog's. When you record the order, pass the owner's words as ownerTerms and that price",
  "as unitPriceGel on the item it applies to (0 for a gift). The tool checks every price against",
  "the owner's own messages, and its result says what was really booked — tell the customer only",
  "that total.",
].join("\n");
const NEW_PRICE_PARAGRAPH = [
  "A price, a discount or a gift the owner promised this customer is real: quote that price, not",
  "the catalog's. When you record the order, pass the owner's words as ownerTerms and that price",
  "as unitPriceGel on the item it applies to (0 for a gift). Read the owner's words yourself first:",
  "the tool only checks that the number appears in something the owner typed, so it cannot tell a",
  "promise from a refusal, an offer that has ended, another product's price or a deposit. Pass a",
  "price only when the owner's latest word on it is a yes for this very product; when the owner's",
  "latest word on the price is a no, book the catalog price and pass no price. The tool's result",
  "says what was really booked — tell the customer only that total.",
].join("\n");
/** SHA-256 of the owner prompt (the OWNER_CLAUSE taken out) with the OLD price paragraph: BEFORE.owner until 7 Nov. */
const BEFORE_PRICE_REWORD = "eb775a685ffda2e677260555d24568f9c6d3b6931a7415a4ab88280f15134d39";

test("the price paragraph of OWNER MESSAGES says what the order tool really checks, and nothing else in that prompt moved", async () => {
  const prompt = await buildSystemPrompt("p1", OPTIONS.owner);
  assert.equal(prompt.split(NEW_PRICE_PARAGRAPH).length - 1, 1, "once");
  assert.equal(sha(prompt.replace(NEW_PRICE_PARAGRAPH, OLD_PRICE_PARAGRAPH).replace(OWNER_CLAUSE, "")), BEFORE_PRICE_REWORD, "put the old paragraph back and it is the old prompt, to the byte");
  for (const phrase of ["cannot tell a", "from a refusal", "an offer that has ended", "another product's price", "or a deposit", "book the catalog price and pass no price"]) {
    assert.ok(NEW_PRICE_PARAGRAPH.replace(/\n/g, " ").includes(phrase), phrase);
  }
  // The time limit is the model's to apply (the code has no notion of it): its words are pinned (TIME-8).
  assert.ok(prompt.includes('An offer the owner limited in time ("only today", "until Sunday") is over once that time has\npassed; then the catalog applies again.'));
});

test("a chat with owner lines and an open order is told to reprice an order its lines do not carry; no other prompt moves", async () => {
  const sentence =
    "If an <owner> block gives this customer a price, a discount or a gift that this order's lines do not carry (compare it with the total above), " +
    "call record_order again now with ownerTerms and unitPriceGel on that item, before you state any total.";
  world.openOrder = OPEN_ORDER;
  const both = await buildSystemPrompt("p1", OPTIONS.owner);
  assert.equal(both.split(sentence).length - 1, 1, "once");
  assert.ok(both.includes(`Never tell the customer a detail is saved unless record_order saved it. ${sentence}`), "inside the open-order paragraph");
  // No owner block in the chat: the open-order paragraph is the one it always was.
  assert.equal(sha(await buildSystemPrompt("p1", OPTIONS.messenger)), BEFORE.withOrder);
  // No open order: nothing to reprice, nothing said.
  world.openOrder = null;
  assert.ok(!(await buildSystemPrompt("p1", OPTIONS.owner)).includes("this order's lines do not carry"));
});

test("the silent booking turn adds one section, last, and not a byte when it is not asked for", async () => {
  const base = await buildSystemPrompt("p1", OPTIONS.owner);
  const silent = await buildSystemPrompt("p1", { ...OPTIONS.owner, silentOwnerBooking: true });
  assert.ok(silent.startsWith(base), "everything before it is untouched");
  const section = silent.slice(base.length);
  assert.ok(section.startsWith(`\n\n${SILENT_BOOKING_HEADING}\n`), section.slice(0, 60));
  assert.equal(SILENT_BOOKING_HEADING, "SILENT BOOKING TURN:");
  const words = section.replace(/\n/g, " ");
  for (const phrase of [
    "has already answered this customer",
    "Nothing you write in this turn is sent to anyone",
    "do not write a reply",
    "If, and only if, the customer has clearly committed to buying",
    "call record_order now for the COMPLETE basket",
    "ownerTerms and unitPriceGel",
    "Otherwise do nothing",
    "answer with the single word DONE",
  ]) {
    assert.ok(words.includes(phrase), phrase);
  }
  const withMedia = await buildSystemPrompt("p1", { ...OPTIONS.owner, media: true, silentOwnerBooking: true });
  assert.ok(withMedia.endsWith(section), "after OWNER MESSAGES, which stays the last of the others");
  for (const name of ["plain", "comment", "messenger", "english", "owner"]) {
    assert.ok(!(await buildSystemPrompt("p1", OPTIONS[name])).includes(SILENT_BOOKING_HEADING), name);
  }
});

test("the photo and voice section is added only when asked for, before OWNER MESSAGES", async () => {
  const withMedia = await buildSystemPrompt("p1", { ...OPTIONS.messenger, media: true });
  const plain = await buildSystemPrompt("p1", OPTIONS.messenger);
  assert.equal(sha(plain), BEFORE.messenger);
  assert.ok(withMedia.startsWith(plain), "everything before it is untouched");
  const section = withMedia.slice(plain.length);
  assert.ok(section.startsWith("\n\nPHOTOS AND VOICE MESSAGES:\n"));
  assert.ok(!section.includes("<owner>"), "a chat with no owner lines is told nothing about owner blocks");

  const both = await buildSystemPrompt("p1", { ...OPTIONS.owner, media: true });
  const ownerOnly = await buildSystemPrompt("p1", OPTIONS.owner);
  assert.equal(sha(ownerOnly.replace(OWNER_CLAUSE, "")), BEFORE.owner);
  assert.ok(both.indexOf("PHOTOS AND VOICE MESSAGES:") < both.indexOf("OWNER MESSAGES:"), "OWNER MESSAGES stays the last section");
  assert.ok(both.endsWith(ownerOnly.slice(ownerOnly.indexOf("OWNER MESSAGES:"))));
  assert.ok(both.includes("Inside an <owner> block such a transcription is what the owner said"));
});

test("the notes the section quotes are the notes the renderer writes", async () => {
  const section = (await buildSystemPrompt("p1", { ...OPTIONS.messenger, media: true })).replace(/\n/g, " ");
  const media = (over: Partial<MediaView>): MediaView => ({
    id: "m",
    messageId: "mid",
    position: 0,
    kind: "audio",
    senderType: "customer",
    status: "done",
    reason: null,
    text: "ტექსტი",
    details: null,
    attempts: 1,
    startedAt: null,
    createdAt: new Date(),
    ...over,
  });
  const message = { senderType: "customer", messageText: "", createdTime: new Date() };
  const label = (rows: MediaView[]) => renderMessage(message, rows, "burst").text.split("]")[0] + "]";
  assert.ok(section.includes(`"${label([media({})])}: «…»"`), label([media({})]));
  assert.ok(section.includes(`"${label([media({ kind: "image" })])}: «…»"`), label([media({ kind: "image" })]));
  for (const unread of ["შინაარსი არ ჩანს", "შინაარსი უცნობია", "საუბარი არ ისმის"]) assert.ok(section.includes(unread));
  assert.ok(renderMessage(message, [media({ kind: "image", status: "failed", reason: "model_failed", text: null })], "burst").text.includes("შინაარსი არ ჩანს"));
  assert.ok(renderMessage(message, [media({ status: "failed", reason: "no_speech", text: null })], "history").text.includes("საუბარი არ ისმის"));
});
