import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FAST_ANSWER_MS,
  NEAR_THREAD_START_MS,
  OWNER_SILENCE_MS,
  TEMPLATE_MIN_CHARS,
  TEMPLATE_MIN_CHATS,
  classifyConversation,
  findTemplates,
  kindByTextAlone,
  sortRows,
  templateKey,
  type ClassifyContext,
  type SourceRow,
} from "./sources";

const T0 = Date.parse("2026-10-31T08:30:00Z");
let seq = 0;
function row(senderType: string, messageText: string | null, atMs: number, messageId = `m${++seq}`): SourceRow {
  return { messageId, conversationId: "t_1", senderType, messageText, createdTime: new Date(T0 + atMs) };
}
const customer = (text: string | null, atMs: number, id?: string) => row("customer", text, atMs, id);
const page = (text: string | null, atMs: number, id?: string) => row("page_human", text, atMs, id);
const bot = (text: string | null, atMs: number, id?: string) => row("page_bot", text, atMs, id);

const ctx = (over: Partial<ClassifyContext> = {}): ClassifyContext => ({
  participantName: "Lali Beridze",
  botReplyIds: new Set(),
  broadcastIds: new Set(),
  templates: new Set(),
  ...over,
});
const kinds = (rows: SourceRow[], context = ctx()) => classifyConversation(rows, context).map((r) => r.kind);

const MIN = 60_000;
const OWNER_LINE = "მზის პანელზე ან ამ დამტენზე შეაერთებთ და დატოვებთ";

test("Meta's notices and its English auto-greeting are notices, in any language Meta writes them", () => {
  assert.deepEqual(
    kinds([
      page("Lali Beridze replied to an ad.", 0),
      customer("გამარჯობა", 20_000),
      page("Hi Lali! Please let us know how we can help you.", 10 * MIN),
      page("You missed a call from Lali Beridze", 20 * MIN),
      page("Lali Beridze bir gönderiye yanıt verdi.", 30 * MIN),
      page("Lali Beridze assigned this conversation to TNLU Security", 40 * MIN),
    ]),
    ["notice", "customer", "notice", "notice", "notice", "notice"],
  );
});

test("a text sent to 3 chats is a template once it has 20 characters; „დიახ“ in 6 chats stays the owner's", () => {
  const preset = "მარტივად 😊 მოგვწერეთ სახელი, ტელეფონის ნომერი და მისამართი — კამერას უფასოდ მოგიტანთ.";
  const inChats = (text: string, n: number) => Array.from({ length: n }, (_, i) => ({ conversationId: `t_${i}`, messageText: text }));
  assert.equal(TEMPLATE_MIN_CHATS, 3);
  assert.equal(TEMPLATE_MIN_CHARS, 20);
  assert.equal(findTemplates(inChats(preset, 2)).size, 0, "two chats are not enough");
  const templates = findTemplates([...inChats(preset, 3), ...inChats("დიახ", 6), ...inChats("  მარტივად 😊   მოგვწერეთ სახელი ", 1)]);
  assert.deepEqual([...templates], [templateKey(preset)]);
  // The same chat three times is one chat.
  assert.equal(findTemplates([0, 1, 2].map(() => ({ conversationId: "t_1", messageText: preset }))).size, 0);

  // Long after the customer wrote, so only the template rule can explain the result.
  const rows = [customer("როგორ შევუკვეთო?", 0), page(`  ${preset.toUpperCase()}  `, 5 * MIN), page("დიახ", 6 * MIN)];
  assert.deepEqual(kinds(rows, ctx({ templates })), ["customer", "automation", "owner"]);
  assert.deepEqual(kinds(rows), ["customer", "owner", "owner"], "without the count it would be read as typed");
});

test("a greeting that opens with the customer's name is one text once the name is masked", () => {
  const maskLali = (text: string) => text.replace(/Lali/g, "[customer]");
  const maskNino = (text: string) => text.replace(/ნინო/g, "[customer]");
  const greeting = (name: string) => `${name}, მადლობა რომ მოგვწერეთ, რომელი კამერა გაინტერესებთ?`;
  const maskers: Record<string, (text: string) => string> = { a: maskLali, b: maskNino, c: maskLali };
  const templates = findTemplates(
    [
      { conversationId: "a", messageText: greeting("Lali") },
      { conversationId: "b", messageText: greeting("ნინო") },
      { conversationId: "c", messageText: greeting("Lali") },
    ],
    (id) => maskers[id],
  );
  assert.equal(templates.size, 1);
  assert.deepEqual(kinds([customer("გამარჯობა", 0), page(greeting("Lali"), 5 * MIN)], ctx({ templates, maskName: maskLali })), ["customer", "automation"]);
});

test("the ad greeting next to the notice that opens the thread is automatic, either side of it", () => {
  assert.equal(NEAR_THREAD_START_MS, 5_000);
  assert.deepEqual(
    kinds([
      page("კეთილი იყოს თქვენი მობრძანება ჩვენს გვერდზე", -4_000),
      page("Lali Beridze replied to an ad.", 0),
      page("კამერა მზის პანელით მუშაობს", 5_000),
      page("კამერა მზის პანელით მუშაობს", 6_000),
    ]),
    ["automation", "notice", "automation", "owner"],
  );
});

test("a long line within 4 s of the customer's message is an ad's automatic answer, unless the owner was in the chat", () => {
  assert.equal(FAST_ANSWER_MS, 4_000);
  assert.equal(OWNER_SILENCE_MS, 10 * MIN);
  // Nobody was in the chat: the tap got Meta's preset answer.
  assert.deepEqual(kinds([customer("როგორ მუშაობს?", 0), page(OWNER_LINE, 4_000)]), ["customer", "automation"]);
  assert.deepEqual(kinds([customer("როგორ მუშაობს?", 0), page(OWNER_LINE, 4_001)]), ["customer", "owner"], "a second later it is a typed answer");
  // A short line is what a person types that fast („დიახ“ 4 s after „…150 ხომ?“ in the export).
  assert.deepEqual(kinds([customer("150 ხომ?", 0), page("დიახ", 4_000)]), ["customer", "owner"]);
  // The owner typed 2 minutes ago: he is in the chat and answers while the customer is still writing.
  assert.deepEqual(
    kinds([customer("ადგილზე უნდა ვიცხოვრო?", 0), page("არა რატო", 60_000), customer("აა", 3 * MIN), page(OWNER_LINE, 3 * MIN + 2_000)]),
    ["customer", "owner", "customer", "owner"],
  );
  // ...but not when his last line is older than 10 minutes.
  assert.deepEqual(
    kinds([customer("კითხვა", 0), page("არა რატო", 60_000), customer("აა", 12 * MIN), page(OWNER_LINE, 12 * MIN + 2_000)]),
    ["customer", "owner", "customer", "automation"],
  );
  // An automatic line does not make the owner present.
  assert.deepEqual(
    kinds([customer("ფასი?", 0), page(OWNER_LINE, 2_000), customer("როგორ მუშაობს?", 30_000), page(`${OWNER_LINE} დიახ`, 32_000)]),
    ["customer", "automation", "customer", "automation"],
  );
});

test("the bot's answers come from the reply log; what went out without one is a broadcast, never the bot's or the owner's word", () => {
  const offer = "გამარჯობა 😊 მხოლოდ დღეს გვაქვს ფასდაკლება: მზის პანელიანი 4G კამერა — სულ რაღაც 220 ₾";
  const rows = [
    customer("ფასი?", 0),
    bot("250 ლარი ღირს", 9_000, "m_bot"),
    bot(offer, 2 * 60 * MIN, "m_old_broadcast"),
    page(offer, 3 * 60 * MIN, "m_mcp"),
    page(offer, 4 * 60 * MIN, "m_mcp_other_id"),
    page("პასუხი რომელიც ბოტმა გაგზავნა", 5 * 60 * MIN, "m_misfiled"),
    page("220 ლარად მოგცემთ", 6 * 60 * MIN, "m_owner"),
  ];
  const context = ctx({
    botReplyIds: new Set(["m_bot", "m_misfiled"]),
    broadcastIds: new Set(["m_mcp"]),
    broadcastTexts: new Set([templateKey(offer)]),
  });
  assert.deepEqual(kinds(rows, context), ["customer", "bot", "broadcast", "broadcast", "broadcast", "bot", "owner"]);
  // Nothing here read rawJson: the rows carry none.
  assert.ok(rows.every((r) => !("rawJson" in r)));
});

test("photo and video labels, the ad's known texts and the bot's apology are never the owner's", () => {
  const rows = [
    customer("ფოტო გამომიგზავნეთ", 0),
    bot("[photo] მზის პანელიანი 4G კამერა (sku=solar-4g)", 10 * MIN),
    page("[photo] WiFi კამერა (sku=wifi-indoor)", 11 * MIN),
    bot("[video] კამერის დაყენების ვიდეო ინსტრუქცია", 12 * MIN),
    page("გამარჯობა Lali! 👋 250 ლარში მიიღებთ მზის პანელიან 4G კამერას", 13 * MIN),
    page("ბოდიში, ტექნიკური სირთულის გამო პასუხის გაცემა ვერ მოხერხდა. ჩვენი გუნდი მალე პირადად დაგიკავშირდებათ.", 14 * MIN),
    bot(null, 15 * MIN),
  ];
  assert.deepEqual(kinds(rows), ["customer", "automation", "automation", "automation", "automation", "bot", "bot"]);
});

test("an owner message without text is an attachment; in one instant the customer comes first", () => {
  const rows = [page("დიახ", 60_000, "p1"), customer("გაქვთ?", 60_000, "z9"), page("   ", 2 * MIN), page(null, 3 * MIN), row("system", "x", 4 * MIN)];
  const out = classifyConversation(rows, ctx());
  assert.deepEqual(
    out.map((r) => [r.kind, r.messageId]),
    [["customer", "z9"], ["owner", "p1"], ["attachment", out[2]!.messageId], ["attachment", out[3]!.messageId]],
  );
  assert.deepEqual(sortRows([page("b", 0, "b"), page("a", 0, "a")]).map((r) => r.messageId), ["a", "b"]);
});

test("kindByTextAlone decides what needs no thread, and leaves the rest open", () => {
  const context = ctx({ templates: new Set([templateKey(OWNER_LINE)]) });
  assert.equal(kindByTextAlone(page("Lali Beridze replied to an ad.", 0), context), "notice");
  assert.equal(kindByTextAlone(page(OWNER_LINE, 0), context), "automation");
  assert.equal(kindByTextAlone(page("", 0), context), "attachment");
  assert.equal(kindByTextAlone(page("ნაცრის ფერიც გვაქვს", 0), context), null);
});
