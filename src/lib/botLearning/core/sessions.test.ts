import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_LINE_CHARS,
  MAX_MASKED_CHARS,
  SESSION_GAP_MS,
  SESSION_MAX_ROWS,
  SESSION_QUIET_MS,
  WINDOW_AFTER,
  WINDOW_BEFORE,
  WINDOW_HEAD,
  buildWindow,
  maskerFor,
  productsNamedIn,
  unseenSessions,
  type ProductNeedles,
} from "./sessions";
import type { ClassifiedRow, RowKind } from "./sources";

const T0 = Date.parse("2026-10-31T08:30:00Z");
const MIN = 60_000;
let seq = 0;
function row(kind: RowKind, messageText: string | null, atMs: number, messageId = `m${++seq}`): ClassifiedRow {
  const senderType = kind === "customer" ? "customer" : kind === "bot" ? "page_bot" : "page_human";
  return { messageId, conversationId: "t_1", senderType, messageText, createdTime: new Date(T0 + atMs), kind };
}
const at = (ms: number) => new Date(T0 + ms);
const NONE: ReadonlySet<string> = new Set();
const plain = (text: string) => text;

const PRODUCTS: ProductNeedles[] = [
  { sku: "solar-4g", family: "solar-4g", accessory: false, names: ["Solar-panel 4G camera", "მზის პანელიანი 4G კამერა", "mzis panelian kamera", "მზის კამერა", "მზე"] },
  { sku: "solar-4g-sd64-kit", family: "solar-4g", accessory: false, names: ["Solar 4G camera + 64GB card", "მზის პანელიანი 4G კამერა + 64GB ბარათი საჩუქრად"] },
  { sku: "wifi-indoor", family: "wifi-indoor", accessory: false, names: ["WiFi camera", "WiFi კამერა (ორლინზიანი, 360°)", "ვაიფაი", "wifi kamera"] },
  { sku: "4g-ups", family: "4g-ups", accessory: false, names: ["4G SIM camera (mains)", "4G სიმბარათიანი კამერა (დენზე)", "4g კამერა", "4G", "სიმბარათიანი"] },
  { sku: "sd-64gb", family: "sd-64gb", accessory: true, names: ["64GB memory card", "64GB მეხსიერების ბარათი"] },
];

test("owner rows more than 20 minutes apart are two sittings; a sitting is ready after 20 quiet minutes", () => {
  assert.equal(SESSION_GAP_MS, 20 * MIN);
  assert.equal(SESSION_QUIET_MS, 20 * MIN);
  const rows = [
    row("customer", "კითხვა", 0),
    row("owner", "არა რატო", 1 * MIN, "o1"),
    row("bot", "ბოტის პასუხი", 2 * MIN),
    row("owner", "მზის პანელზე შეაერთებთ", 21 * MIN, "o2"),
    row("owner", "დიახ გიგზავნით", 41 * MIN + 1, "o3"),
    row("automation", "[photo] x (sku=solar-4g)", 42 * MIN),
    row("owner", "მაქსიმუმ 5-6 წუთი", 45 * MIN, "o4"),
  ];
  const sessions = unseenSessions(rows, NONE, at(64 * MIN));
  assert.deepEqual(
    sessions.map((s) => [s.turnKey, s.ownerMessageIds, s.ready]),
    [["o1", ["o1", "o2"], true], ["o3", ["o3", "o4"], false]],
  );
  assert.equal(unseenSessions(rows, NONE, at(65 * MIN))[1]!.ready, true, "ready exactly 20 minutes after its last line");
  assert.deepEqual([sessions[0]!.firstAt, sessions[0]!.lastAt], [at(1 * MIN), at(21 * MIN)]);
  assert.equal(sessions[0]!.conversationId, "t_1");
});

test("lines a scan already covers are skipped; a late message with an older time is a sitting of its own", () => {
  const rows = [
    row("customer", "რამდენი ხრახნი?", 0),
    row("owner", "დიახ კედელზე მაგრდება", 1 * MIN, "o1"),
    row("owner", "მოყვება ხრახნებიც", 2 * MIN, "late"),
    row("owner", "უმარტივესად მაგრდება", 3 * MIN, "o3"),
  ];
  const sessions = unseenSessions(rows, new Set(["o1", "o3"]), at(60 * MIN));
  assert.deepEqual(sessions.map((s) => [s.turnKey, s.ownerMessageIds]), [["late", ["late"]]]);
  // The lines examined before are its context: shown as the owner's, not to be examined again.
  const window = buildWindow(rows, sessions[0]!, { mask: plain });
  assert.deepEqual(
    window.lines.map((l) => [l.n, l.who, l.target, l.messageId]),
    [[1, "customer", false, rows[0]!.messageId], [2, "owner", false, "o1"], [3, "owner", true, "late"], [4, "owner", false, "o3"]],
  );
  assert.deepEqual(unseenSessions(rows, new Set(["o1", "late", "o3"]), at(60 * MIN)), []);
});

test("nothing before `since` is a sitting; kinds other than owner never are", () => {
  const rows = [
    row("owner", "ძველი პასუხი", -60 * MIN, "old"),
    row("broadcast", "220 ₾ მხოლოდ დღეს", 0),
    row("attachment", null, 1 * MIN),
    row("notice", "X replied to an ad.", 2 * MIN),
    row("owner", "ახალი პასუხი", 3 * MIN, "new"),
  ];
  assert.deepEqual(unseenSessions(rows, NONE, at(60 * MIN), { since: at(0) }).map((s) => s.ownerMessageIds), [["new"]]);
});

test("a sitting is cut after 15 lines", () => {
  assert.equal(SESSION_MAX_ROWS, 15);
  const rows = Array.from({ length: 17 }, (_, i) => row("owner", `ხაზი ${i}`, i * 1_000, `o${i}`));
  const sessions = unseenSessions(rows, NONE, at(60 * MIN));
  assert.deepEqual(sessions.map((s) => s.ownerMessageIds.length), [15, 2]);
  assert.equal(sessions[1]!.turnKey, "o15");
});

test("the excerpt: the chat's first 3 lines, 14 before the sitting and 6 after, numbered from 1", () => {
  assert.deepEqual([WINDOW_HEAD, WINDOW_BEFORE, WINDOW_AFTER], [3, 14, 6]);
  const rows: ClassifiedRow[] = [];
  for (let i = 0; i < 30; i++) rows.push(row(i % 2 === 0 ? "customer" : "bot", `ხაზი ${i}`, i * MIN, `r${i}`));
  rows.push(row("owner", "პასუხი ერთი", 30 * MIN, "o1"), row("customer", "შუაში", 31 * MIN, "mid"), row("owner", "პასუხი ორი", 32 * MIN, "o2"));
  for (let i = 0; i < 10; i++) rows.push(row("customer", `შემდეგ ${i}`, (33 + i) * MIN, `a${i}`));
  const [session] = unseenSessions(rows, NONE, at(120 * MIN));
  const window = buildWindow(rows, session!, { mask: plain });
  const ids = window.lines.map((l) => l.messageId);
  assert.deepEqual(ids.slice(0, 4), ["r0", "r1", "r2", null]);
  assert.equal(window.lines[3]!.text, "[13 earlier messages left out]");
  assert.equal(window.lines[3]!.who, "note");
  assert.deepEqual(ids.slice(4, 18), Array.from({ length: 14 }, (_, i) => `r${16 + i}`));
  assert.deepEqual(ids.slice(18), ["o1", "mid", "o2", "a0", "a1", "a2", "a3", "a4", "a5"]);
  assert.deepEqual(window.lines.map((l) => l.n), window.lines.map((_, i) => i + 1));
  assert.deepEqual(window.lines.filter((l) => l.target).map((l) => l.messageId), ["o1", "o2"]);
  // A short chat is shown whole, with no "left out" note.
  const short = rows.slice(28);
  const [again] = unseenSessions(short, NONE, at(120 * MIN));
  assert.equal(buildWindow(short, again!, { mask: plain }).lines.some((l) => l.messageId === null), false);
});

test("what is not typed words becomes a note, and Meta's bookkeeping is left out", () => {
  const rows = [
    row("notice", "Lali Beridze replied to an ad.", 0),
    row("notice", "Lali Beridze assigned this conversation to TNLU", 1_000),
    row("notice", "Lali Beridze bir gönderiye yanıt verdi.", 2_000),
    row("automation", "გამარჯობა Lali! 👋 250 ლარში მიიღებთ მზის პანელიან 4G კამერას", 3_000),
    row("customer", null, 4_000),
    row("customer", "[მომხმარებელმა გამოგზავნა: ფოტო — https://cdn.example/x.jpg]", 5_000),
    row("bot", "", 6_000),
    row("automation", "[photo] მზის პანელიანი 4G კამერა (sku=solar-4g)", 7_000),
    row("broadcast", "მხოლოდ დღეს 220 ₾", 8_000),
    row("attachment", null, 9_000),
    row("owner", "ეს კამერაა", 10_000, "o1"),
  ];
  const [session] = unseenSessions(rows, NONE, at(60 * MIN));
  const window = buildWindow(rows, session!, { mask: plain, products: PRODUCTS });
  assert.deepEqual(
    window.lines.map((l) => `${l.who}: ${l.text}`),
    [
      "note: [the customer replied to an ad]",
      "note: [a notice written by Meta]",
      "note: [automatic message] გამარჯობა Lali! 👋 250 ლარში მიიღებთ მზის პანელიან 4G კამერას",
      "note: [the customer sent a photo, a voice message or a file]",
      "note: [the customer sent a photo, a voice message or a file]",
      "note: [the shop sent a photo: მზის პანელიანი 4G კამერა (sku=solar-4g)]",
      "note: [a message the shop sent to many customers] მხოლოდ დღეს 220 ₾",
      "note: [the owner sent a photo or a file]",
      "owner: ეს კამერაა",
    ],
  );
  assert.deepEqual(window.productsNamed, ["solar-4g"]);
});

test("masking: links, bank accounts, cards, phones, e-mails, saved addresses and the customer's names", () => {
  const mask = maskerFor({ names: ["Ramaz Beridze", "რამაზ ბერიძე"], addresses: ["ხულო, სოფელი დიდაჭარა 12", "short"] });
  assert.equal(mask("https://www.facebook.com/share/v/1Cmcju3f1d/ ესაა"), "[link] ესაა");
  assert.equal(mask("ნახეთ tnlusecurity.com/kamera აქ"), "ნახეთ [link] აქ");
  assert.equal(mask("GE29NB0000000101904917 ესაა ანგარიში"), "[bank account] ესაა ანგარიში");
  assert.equal(mask("ანგარიში: GE29 NB00 0000 0101 9049 17"), "ანგარიში: [bank account]");
  assert.equal(mask("ბარათი 4111 1111 1111 1111"), "ბარათი [card number]");
  assert.equal(mask("592 221 684 აქ დაგვირეკეთ"), "[number] აქ დაგვირეკეთ");
  // The address goes whole, domain included: the link rule never sees "example.com".
  assert.equal(mask("მომწერეთ ramaz@example.com მისამართზე"), "მომწერეთ [email] მისამართზე");
  assert.equal(mask("მისამართი: ხულო,   სოფელი დიდაჭარა 12, კარგი?"), "მისამართი: [address], კარგი?");
  assert.equal(mask("არ გვაქვს რამაზ მინი კამერა, Ramaz"), "არ გვაქვს [customer] მინი კამერა, [customer]");
  // What a lesson is about stays readable.
  assert.equal(mask("მაქსიმუმ 5-6 წუთი, 4 ხრახნი, 64GB, 30-50 ლარი"), "მაქსიმუმ 5-6 წუთი, 4 ხრახნი, 64GB, 30-50 ლარი");
  assert.equal(maskerFor({})("უცვლელი ტექსტი"), "უცვლელი ტექსტი");

  const rows = [row("customer", "ჩემი ნომერია 599 12 34 56, რამაზ ბერიძე", 0), row("owner", "კი Ramaz, https://fb.com/x ნახეთ", MIN, "o1")];
  const [session] = unseenSessions(rows, NONE, at(60 * MIN));
  assert.deepEqual(
    buildWindow(rows, session!, { mask }).lines.map((l) => l.text),
    ["ჩემი ნომერია [number], [customer] [customer]", "კი [customer], [link] ნახეთ"],
  );
});

test("products named: by photo label, by name or alias in any case form; a name inside another product's name names neither", () => {
  const named = (...texts: string[]) => productsNamedIn(texts, PRODUCTS);
  assert.deepEqual(named("[the shop sent a photo: მზის პანელიანი 4G კამერა (sku=solar-4g)]"), ["solar-4g"]);
  assert.deepEqual(named("მზის პანელიან კამერას რა ფასი აქვს"), [], "the alias is 'მზის პანელიანი 4G კამერა': without 4G it is not that name");
  assert.deepEqual(named("მზის პანელიანი 4g კამერა მინდა"), ["solar-4g"]);
  assert.deepEqual(named("mzis panelian kamera ra girs"), ["solar-4g"]);
  assert.deepEqual(named("მზის კამერის ფასი"), ["solar-4g"]);
  // The kit counts as the camera it is built around; the card it includes names no camera.
  assert.deepEqual(named("მზის პანელიანი 4G კამერა + 64GB ბარათი საჩუქრად", "64GB მეხსიერების ბარათი მოყვება"), ["solar-4g"]);
  assert.deepEqual(named("WiFi კამერა მაინტერესებს"), ["wifi-indoor"]);
  assert.deepEqual(named("ვაიფაის კამერა"), ["wifi-indoor"]);
  // "4G კამერა" is inside the solar camera's own name, and "4G" / „მზე“ are too short to name anything.
  assert.deepEqual(named("4G კამერა გაქვთ?", "მზეზე მუშაობს?"), []);
  assert.deepEqual(named("4G სიმბარათიანი კამერა დენზე", "სიმბარათიანს ვეძებ"), ["4g-ups"]);
  // Two cameras in one excerpt.
  assert.deepEqual(named("მზის პანელიანი 4G კამერა", "დავაზუსტებ, სიმბარათიანი, მზის პანელის გარეშე ხომ?"), ["4g-ups", "solar-4g"]);
  assert.deepEqual(named("{sku: wifi-indoor}"), ["wifi-indoor"]);
  assert.deepEqual(named("კამერა კარგია"), []);
  assert.deepEqual(productsNamedIn(["მზის პანელიანი 4G კამერა"], []), []);
});

test("a line cut at the length limit never ends in half an emoji: Postgres refuses the half and the sitting would be lost", () => {
  const long = `${"ა".repeat(MAX_LINE_CHARS - 1)}😀${"ბ".repeat(40)}`;
  assert.equal(long.charCodeAt(MAX_LINE_CHARS - 1) >= 0xd800 && long.charCodeAt(MAX_LINE_CHARS - 1) <= 0xdbff, true, "the cut falls between the two halves of the emoji");
  const rows = [row("customer", "კითხვა", 0), row("owner", long, 1 * MIN, "o1")];
  const window = buildWindow(rows, unseenSessions(rows, NONE, at(30 * MIN))[0]!, { mask: plain });
  const text = window.lines.find((line) => line.target)!.text;
  assert.equal(text.isWellFormed(), true);
  assert.ok(text.endsWith("…") && text.length <= MAX_LINE_CHARS + 1, `${text.length}`);
  // A cut that falls on whole characters is as it was.
  const wholeRows = [row("customer", "კითხვა", 0), row("owner", "ა".repeat(MAX_LINE_CHARS + 5), 1 * MIN, "o2")];
  const plainCut = buildWindow(wholeRows, unseenSessions(wholeRows, NONE, at(30 * MIN))[0]!, { mask: plain });
  assert.equal(plainCut.lines.find((line) => line.target)!.text, `${"ა".repeat(MAX_LINE_CHARS)}…`);
});

// ─── T2-MASK-1 of the second review: every kind of row that can repeat a customer's private data is masked ───────────

test("masking reaches the bot's, the automatic and the broadcast lines too, not only the customer's and the owner's", () => {
  const mask = maskerFor({ names: ["Ramaz Beridze", "რამაზ ბერიძე"] });
  const rows = [
    row("customer", "ვიყიდი", 0, "c1"),
    row("bot", "შეკვეთა მიღებულია, ნომერი 599 12 34 56, რამაზ ბერიძე, GE29NB0000000101904917, https://x.example.com/p", 1 * MIN, "b1"),
    row("automation", "გამარჯობა Ramaz! დაგირეკავთ 599 12 34 56", 2 * MIN, "a1"),
    row("broadcast", "ბარათი 599 12 34 56 ნომერზე, ნახეთ tnlusecurity.com/kamera", 3 * MIN, "x1"),
    row("owner", "კარგი", 4 * MIN, "o1"),
  ];
  const [session] = unseenSessions(rows, NONE, at(60 * MIN));
  assert.deepEqual(
    buildWindow(rows, session!, { mask }).lines.map((l) => `${l.who}: ${l.text}`),
    [
      "customer: ვიყიდი",
      "bot: შეკვეთა მიღებულია, ნომერი [number], [customer] [customer], [bank account], [link]",
      "note: [automatic message] გამარჯობა [customer]! დაგირეკავთ [number]",
      "note: [a message the shop sent to many customers] ბარათი [number] ნომერზე, ნახეთ [link]",
      "owner: კარგი",
    ],
  );
});

// ─── R2-LEARN-4: the masks are quadratic on a long run, so the text is bounded first and only picked rows are masked ──

/** A mask that remembers how much text it was handed, and does the real masking. */
function spyMask() {
  const real = maskerFor({ names: ["Nino Beridze"] });
  const seen: number[] = [];
  return { seen, mask: (text: string) => (seen.push(text.length), real(text)) };
}

test("no text longer than the bound goes into the mask, and a 20,000-character message is a line of at most 601", () => {
  assert.equal(MAX_MASKED_CHARS, 2_000);
  for (const hostile of ["a".repeat(20_000), "a-".repeat(10_000), "1".repeat(20_000), "www.".repeat(5_000)]) {
    const spy = spyMask();
    const rows = [row("customer", hostile, 0, "c1"), row("owner", "კარგი", 1 * MIN, "o1")];
    const window = buildWindow(rows, unseenSessions(rows, NONE, at(60 * MIN))[0]!, { mask: spy.mask });
    assert.ok(Math.max(...spy.seen) <= MAX_MASKED_CHARS, `${hostile.slice(0, 4)}: the mask was handed ${Math.max(...spy.seen)} characters`);
    const line = window.lines.find((l) => l.who === "customer")!;
    assert.ok(line.text.length > 0 && line.text.length <= MAX_LINE_CHARS + 1 && line.text.endsWith("…"), `${hostile.slice(0, 4)}: ${line.text.length}`);
  }
  // A message that fits is masked as it always was, with no mark.
  assert.equal(buildWindow([row("customer", "ჩემი ნომერია 599 12 34 56", 0, "c1"), row("owner", "კარგი", MIN, "o1")], unseenSessions([row("owner", "კარგი", MIN, "o1")], NONE, at(60 * MIN))[0]!, { mask: maskerFor({}) }).lines[0]!.text, "ჩემი ნომერია [number]");
});

test("only the rows picked for the window are masked, however long the chat: its cost no longer depends on the chat's length", () => {
  const rows: ClassifiedRow[] = [];
  for (let i = 0; i < 400; i++) rows.push(row(i % 2 === 0 ? "customer" : "bot", `შეტყობინება ${i}`, i * 1_000, `m${i}`));
  rows.push(row("owner", "მზის პანელზე შეაერთებთ", 500 * 1_000, "o1"));
  for (let i = 0; i < 20; i++) rows.push(row("customer", `შემდეგი ${i}`, (501 + i) * 1_000, `n${i}`));
  const [session] = unseenSessions(rows, NONE, at(24 * 60 * MIN));
  const spy = spyMask();
  const window = buildWindow(rows, session!, { mask: spy.mask });
  assert.equal(window.lines.length, WINDOW_HEAD + 1 + WINDOW_BEFORE + 1 + WINDOW_AFTER, "the chat's head, a note, the 14 before, the owner's line, the 6 after");
  // One mask call per typed line shown: never one per row of the chat (there are 421 of them).
  assert.ok(spy.seen.length <= window.lines.length, `${spy.seen.length} calls for ${window.lines.length} lines of a ${rows.length}-row chat`);
  // And what is shown is what it always was.
  const plainWindow = buildWindow(rows, session!, { mask: plain });
  assert.deepEqual(window.lines.map((l) => [l.n, l.who, l.messageId, l.target]), plainWindow.lines.map((l) => [l.n, l.who, l.messageId, l.target]));
});

test("a phone number or an address cut by the bound is not left half in a line that the clip to 600 lets through", () => {
  // 60 long links shrink to "[link]", so the first 2,000 typed characters are about 440 once masked: the text at the bound IS in the line.
  const links = "https://example.com/aaaaaaaaaaaa ".repeat(60);
  const lead = `${links}${"ა".repeat(MAX_MASKED_CHARS - 4 - links.length - 1)} `;
  assert.equal(lead.length, MAX_MASKED_CHARS - 4);
  const mask = maskerFor({});
  for (const secret of ["599 12 34 56", "john.smith@example.com", "GE29NB0000000101904917"]) {
    const rows = [row("customer", `${lead}${secret} მადლობა`, 0, "c1"), row("owner", "კარგი", MIN, "o1")];
    const text = buildWindow(rows, unseenSessions(rows, NONE, at(60 * MIN))[0]!, { mask }).lines[0]!.text;
    assert.ok(text.includes("[link]") && text.endsWith("…"), text.slice(-40));
    assert.ok(!/\d|@|GE29|john/.test(text), `${secret}: ${text.slice(-40)}`);
    assert.ok(text.length < MAX_LINE_CHARS, `the cut text is all of the line (${text.length}), so a half-secret would be in it`);
  }
});
