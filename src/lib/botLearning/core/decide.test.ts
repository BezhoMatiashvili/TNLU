import { test } from "node:test";
import assert from "node:assert/strict";
import { RISK_LABEL } from "../labels";
import { judgeConflicts } from "../store";
import { MIN_CONFIDENCE, MIN_SUPPORT, decide, decideSitting, resolveLesson, type DecideContext, type ExistingLesson } from "./decide";
import { sourceFingerprint } from "./fingerprint";
import { RISKS, SAME_SITTING_WHY, stemOverlap, wordStems } from "./lint";
import { ALSO_NEVER_LEARN, L6_ANSWER, NEVER_LEARN } from "./neverLearn.fixtures";
import { CUSTOMER_ATTACHMENT_NOTE, OWNER_ATTACHMENT_NOTE } from "./notes";
import { CODE_RULES, type KnowledgeSnapshot } from "./prompt";
import { passesGeneralisation, type Extraction, type Generalisation, type LessonCandidate } from "./schema";
import { buildWindow, unseenSessions, type TurnWindow, type WindowLine } from "./sessions";
import type { ClassifiedRow } from "./sources";

const SNAPSHOT: KnowledgeSnapshot = {
  faqs: [
    { n: 1, q: "მაღაზიის მისამართი", a: "ონლაინ მაღაზია ვართ." },
    { n: 2, q: "მიწოდება", a: "მიწოდება უფასოა მთელ საქართველოში, მოგაწვდით 2-3 სამუშაო დღეში." },
  ],
  ownerInstructions: null,
  products: [
    { sku: "solar-4g", name: "Solar-panel 4G camera", nameKa: "მზის პანელიანი 4G კამერა", aliases: [], kind: "item", priceGel: 250, facts: "Outdoor camera, 4 MP.", contents: [], family: "solar-4g", accessory: false },
    { sku: "solar-4g-sd64-kit", name: "Solar kit", nameKa: "მზის პანელიანი 4G კამერა + 64GB ბარათი", aliases: [], kind: "bundle", priceGel: 250, facts: null, contents: ["solar-4g", "sd-64gb"], family: "solar-4g", accessory: false },
    { sku: "wifi-indoor", name: "WiFi camera", nameKa: "WiFi კამერა", aliases: [], kind: "item", priceGel: 150, facts: "Mounts on a wall.", contents: [], family: "wifi-indoor", accessory: false },
  ],
  rules: [...CODE_RULES],
};

// L6 of the dry run (Lali, 31 Oct): the lesson that may go live by itself.
const LINES: WindowLine[] = [
  { n: 1, who: "note", text: "[automatic message] გამარჯობა [customer]! 👋 მზის პანელიანი 4G კამერა", target: false, messageId: "a1" },
  { n: 2, who: "customer", text: "აა გამოდის მაშინ ადფილზე უნდა ცხოვრობდე", target: false, messageId: "c1" },
  { n: 3, who: "bot", text: "Type-C მხოლოდ დამატებითი ვარიანტია.", target: false, messageId: "b1" },
  { n: 4, who: "owner", text: "არა რატო", target: true, messageId: "o1" },
  { n: 5, who: "owner", text: "მზის პანელზე ან ამ დამტენზე შეაერთებთ და დატოვებთ", target: true, messageId: "o2" },
  { n: 6, who: "owner", text: "თუ შუქი არ იქნება კამერა ბატარეაზე იმუშავებს", target: true, messageId: "o3" },
  { n: 7, who: "owner", text: "შუქის შემთხვევაში და დაიმუხტება", target: true, messageId: "o4" },
  { n: 8, who: "owner", text: "ძველი პასუხი რომელიც უკვე განხილულია", target: false, messageId: "o0" },
];
const WINDOW: TurnWindow = { conversationId: "t_lali", lines: LINES, productsNamed: ["solar-4g"] };

const L6: LessonCandidate = {
  question: "კამერა მუდმივად დამტენზე შეიძლება იყოს შეერთებული?",
  answer: "არა. კამერას მზის პანელზე ან დამტენზე შეაერთებთ და დატოვებთ: შუქი თუ არ იქნება, ბატარეაზე იმუშავებს, შუქის შემთხვევაში კი დაიმუხტება.",
  sku: "solar-4g",
  skuEvidenceLine: 1,
  kind: "fact",
  ownerLines: [5, 4, 6, 7],
  customerLine: 2,
  botLine: 3,
  relation: "bot_said_differently",
  ownerAddsContent: true,
  touches: [],
  timeLimited: false,
  customerSpecific: false,
  alreadyKnown: { where: "none", ref: null },
  conflicts: [],
  sameAsLessonId: null,
  confidence: 0.92,
};

const EXISTING: ExistingLesson[] = [
  { id: "aaaaaaaa-1111-4111-8111-111111111111", status: "active", question: "ინსტრუქცია მოყვება?", answer: "დიახ, ვიდეო ინსტრუქციაა ქართულ ენაზე.", sku: "solar-4g" },
  { id: "bbbbbbbb-2222-4222-8222-222222222222", status: "rejected", question: "ფერი?", answer: "ნაცრისფერიც გვაქვს.", sku: "solar-4g" },
  { id: "cccccccc-3333-4333-8333-333333333333", status: "pending", question: "ხრახნები?", answer: "ხრახნებიც მოყვება.", sku: "wifi-indoor" },
];

const ctx = (over: Partial<DecideContext> = {}): DecideContext => ({ window: WINDOW, snapshot: SNAPSHOT, lessons: EXISTING, ...over });
const run = (over: Partial<LessonCandidate> = {}, context = ctx()) => decide({ ...L6, ...over }, context);

test("row 10: nothing risky is a ready card, with the owner's words copied from the rows", () => {
  const decision = run();
  assert.equal(decision.action, "create");
  if (decision.action !== "create") return;
  assert.equal(decision.lane, "ready");
  assert.deepEqual(decision.risks, []);
  assert.deepEqual(decision.lesson, {
    question: L6.question,
    answer: L6.answer,
    sku: "solar-4g",
    kind: "fact",
    conflicts: [],
    conversationId: "t_lali",
    ownerMessageIds: ["o1", "o2", "o3", "o4"],
    ownerQuote: "არა რატო / მზის პანელზე ან ამ დამტენზე შეაერთებთ და დატოვებთ / თუ შუქი არ იქნება კამერა ბატარეაზე იმუშავებს / შუქის შემთხვევაში და დაიმუხტება",
    customerQuote: "აა გამოდის მაშინ ადფილზე უნდა ცხოვრობდე",
    botSaid: "Type-C მხოლოდ დამატებითი ვარიანტია.",
    relation: "bot_said_differently",
    confidence: 0.92,
  });
});

test("row 1: no owner line, a customer's line, an owner line examined before or a line that is not there → no evidence", () => {
  for (const ownerLines of [[], [2], [5, 2], [8], [5, 99], [1]]) {
    assert.deepEqual(run({ ownerLines }), { action: "ignore", reason: "no_owner_evidence", ownerQuote: "", ownerMessageIds: [] });
  }
});

test("row 2: text no customer may be shown is dropped; a GEL amount alone is kept for an edit", () => {
  const dropped = (answer: string, question = L6.question) => {
    const decision = run({ answer, question });
    assert.equal(decision.action, "ignore", answer);
    return decision.action === "ignore" ? [decision.reason, decision.detail] : [];
  };
  assert.deepEqual(dropped("დაგვირეკეთ 592 221 684"), ["unusable_text", "phone"]);
  assert.deepEqual(dropped("ნახეთ https://fb.com/x"), ["unusable_text", "link, latin_word, not_georgian"]);
  assert.deepEqual(dropped("[customer] გიპასუხებთ"), ["unusable_text", "masked_token, latin_word"]);
  assert.deepEqual(dropped("Beeline შედარებით ეკონომიურია, თუ ადგილზე იჭერს."), ["unusable_text", "latin_word"]);
  assert.deepEqual(dropped("It can stay plugged in"), ["unusable_text", "latin_word, not_georgian"]);
  assert.deepEqual(dropped("დ".repeat(281)), ["unusable_text", "answer_too_long"]);
  assert.deepEqual(dropped("დიახ", "ა".repeat(161)), ["unusable_text", "question_too_long"]);
  assert.deepEqual(dropped("   "), ["unusable_text", "empty"]);

  const priced = run({ answer: "მიახლოებით 1 კამერას 1 წელიწადში 30-50 ლარი უჯდება, გააჩნია რომელ ბარათს ჩადებთ." });
  assert.equal(priced.action, "create");
  if (priced.action === "create") {
    assert.equal(priced.lane, "needs_ok");
    assert.ok(priced.risks.includes("price_in_text"));
  }
});

test("row 3: the same as a lesson of any status is counted on it; repeat beats known and beats a conflict", () => {
  assert.deepEqual(run({ sameAsLessonId: "aaaaaaaa" }), {
    action: "repeat",
    lessonId: EXISTING[0]!.id,
    ownerQuote: "არა რატო / მზის პანელზე ან ამ დამტენზე შეაერთებთ და დატოვებთ / თუ შუქი არ იქნება კამერა ბატარეაზე იმუშავებს / შუქის შემთხვევაში და დაიმუხტება",
    ownerMessageIds: ["o1", "o2", "o3", "o4"],
  });
  // A rejected card never comes back, by the model's pointer or by its wording.
  const viaKnown = run({ alreadyKnown: { where: "lesson", ref: "[bbbbbbbb]" } });
  assert.equal(viaKnown.action === "repeat" && viaKnown.lessonId, EXISTING[1]!.id);
  const viaWording = run({ answer: "ნაცრისფერიც გვაქვს!", sku: "solar-4g" });
  assert.equal(viaWording.action === "repeat" && viaWording.lessonId, EXISTING[1]!.id);
  const beatsKnown = run({ sameAsLessonId: EXISTING[2]!.id, alreadyKnown: { where: "faq", ref: "1" }, conflicts: [{ with: "rule", ref: "cash_on_delivery", why: "x" }] });
  assert.equal(beatsKnown.action, "repeat");
  // Same words under another product is another lesson.
  assert.equal(run({ answer: "ნაცრისფერიც გვაქვს.", sku: "wifi-indoor" }, ctx({ window: { ...WINDOW, productsNamed: ["wifi-indoor"] } })).action, "create");
});

test("row 4: a conflict with a code rule is a blocked card, even for one customer or for a while", () => {
  const decision = run({
    customerSpecific: true,
    timeLimited: true,
    alreadyKnown: { where: "faq", ref: "1" },
    conflicts: [
      { with: "rule", ref: " Cash_On_Delivery ", why: "The owner offers a bank transfer." },
      { with: "faq", ref: "FAQ 2", why: "Other delivery days." },
    ],
  });
  assert.equal(decision.action, "create");
  if (decision.action !== "create") return;
  assert.equal(decision.lane, "blocked");
  assert.deepEqual(decision.lesson.conflicts, [
    { with: "rule", ref: "cash_on_delivery", why: "The owner offers a bank transfer." },
    { with: "faq", ref: "2", why: "Other delivery days.", faqQuestion: "მიწოდება", seen: sourceFingerprint(SNAPSHOT.faqs[1]!.a) },
  ]);
});

test("rows 5 and 6: one customer's arrangement and what is true only for now are ignored", () => {
  assert.equal(run({ customerSpecific: true }).action === "ignore" && (run({ customerSpecific: true }) as { reason: string }).reason, "customer_specific");
  assert.equal((run({ timeLimited: true }) as { reason: string }).reason, "time_limited");
  // ...before "known": a personal deal the FAQ happens to mention is still not a lesson.
  assert.equal((run({ customerSpecific: true, alreadyKnown: { where: "faq", ref: "1" } }) as { reason: string }).reason, "customer_specific");
});

test("row 7: already in an FAQ or a product's facts, or said by the bot → known", () => {
  assert.deepEqual(
    [run({ alreadyKnown: { where: "faq", ref: "2" } }), run({ alreadyKnown: { where: "product", ref: "WIFI-INDOOR" } }), run({ relation: "bot_said_same" })].map((d) =>
      d.action === "known" ? [d.where, d.ref] : d.action,
    ),
    [["faq", "2"], ["product", "wifi-indoor"], ["bot", null]],
  );
  // ...before an FAQ conflict: the same sentence cannot both be there and contradict it.
  assert.equal(run({ alreadyKnown: { where: "faq", ref: "2" }, conflicts: [{ with: "faq", ref: "2", why: "x" }] }).action, "known");
  // A place the model cannot point at proves nothing: the card is made and waits.
  for (const alreadyKnown of [{ where: "faq" as const, ref: "12" }, { where: "product" as const, ref: "dash-cam" }, { where: "lesson" as const, ref: "zzzzzzzz" }]) {
    const decision = run({ alreadyKnown });
    assert.equal(decision.action === "create" && decision.lane, "needs_ok");
    assert.deepEqual(decision.action === "create" && decision.risks, ["unverified_known"]);
  }
});

test("row 8: a conflict with an FAQ, a product or a live lesson is a blocked card", () => {
  const blocked = (conflicts: LessonCandidate["conflicts"]) => {
    const decision = run({ conflicts });
    return decision.action === "create" ? [decision.lane, decision.lesson.conflicts] : [decision.action];
  };
  // An FAQ is named by its place AND its question (Settings can only add and remove, so a place drifts), and both an FAQ and a
  // product keep a fingerprint of what they said when the card was made, so the page can tell later that they changed.
  assert.deepEqual(blocked([{ with: "faq", ref: "2", why: "1-2 days against 2-3." }]), [
    "blocked",
    [{ with: "faq", ref: "2", why: "1-2 days against 2-3.", faqQuestion: "მიწოდება", seen: sourceFingerprint(SNAPSHOT.faqs[1]!.a) }],
  ]);
  assert.deepEqual(blocked([{ with: "product", ref: "solar-4g", why: "6 MP against 4 MP." }]), [
    "blocked",
    [{ with: "product", ref: "solar-4g", why: "6 MP against 4 MP.", seen: sourceFingerprint("Outdoor camera, 4 MP.") }],
  ]);
  assert.deepEqual(blocked([{ with: "lesson", ref: "cccccccc", why: "says otherwise" }]), ["blocked", [{ with: "lesson", ref: EXISTING[2]!.id, why: "says otherwise" }]]);
  // A lesson the owner already rejected is nothing to contradict.
  assert.deepEqual(blocked([{ with: "lesson", ref: "bbbbbbbb", why: "says otherwise" }]), ["ready", []]);
});

test("a conflict that points at nothing only makes the lesson wait", () => {
  for (const conflict of [
    { with: "rule" as const, ref: "no_such_rule", why: "x" },
    { with: "faq" as const, ref: "9", why: "x" },
    { with: "faq" as const, ref: "the delivery one", why: "x" },
    { with: "product" as const, ref: "dash-cam", why: "x" },
    { with: "lesson" as const, ref: "12345678", why: "x" },
  ]) {
    const decision = run({ conflicts: [conflict] });
    assert.equal(decision.action === "create" && decision.lane, "needs_ok", conflict.ref);
    assert.deepEqual(decision.action === "create" && decision.risks, ["unverified_conflict"]);
    assert.deepEqual(decision.action === "create" && decision.lesson.conflicts, []);
  }
});

test("row 9: each risk alone keeps the lesson for the owner", () => {
  const risksOf = (over: Partial<LessonCandidate>, context = ctx()) => {
    const decision = run(over, context);
    assert.equal(decision.action, "create");
    assert.equal(decision.action === "create" && decision.lane, "needs_ok");
    return decision.action === "create" ? decision.risks : [];
  };
  assert.deepEqual(risksOf({ touches: ["warranty_or_returns", "payment"] }), ["payment", "warranty_or_returns"]);
  assert.deepEqual(risksOf({ kind: "policy" }), ["kind_policy"]);
  assert.deepEqual(risksOf({ kind: "manner" }), ["kind_manner"]);
  assert.equal(MIN_CONFIDENCE, 0.8);
  assert.deepEqual(risksOf({ confidence: 0.79 }), ["low_confidence"]);
  assert.deepEqual(risksOf({ confidence: Number.NaN }), ["low_confidence"]);
  assert.deepEqual(run({ confidence: 0.8 }).action === "create" && (run({ confidence: 0.8 }) as { lane: string }).lane, "ready");
  // The model said the owner only confirmed.
  assert.deepEqual(risksOf({ ownerAddsContent: false }), ["bare_confirmation"]);
  // The answer is mostly not the owner's words.
  assert.equal(MIN_SUPPORT, 0.6);
  assert.deepEqual(risksOf({ answer: "დიახ, კამერას ხუთწლიანი საერთაშორისო სერტიფიკატი აქვს და წყალგამძლეა." }), ["weak_support"]);
  // The word list: a number in the question is enough.
  assert.deepEqual(risksOf({ question: "24 საათი შეიძლება შეერთებული იყოს?" }), ["delivery_time", "number_or_spec"]);
  // Two cameras in the excerpt.
  assert.deepEqual(risksOf({}, ctx({ window: { ...WINDOW, productsNamed: ["4g-ups", "solar-4g"] } })), ["several_products"]);
  // The model's product is not the one the excerpt names, or the excerpt names none.
  assert.deepEqual(risksOf({ sku: "wifi-indoor" }), ["product_not_evidenced"]);
  assert.deepEqual(risksOf({}, ctx({ window: { ...WINDOW, productsNamed: [] } })), ["product_not_evidenced"]);
  // A sku the catalog lacks files nothing: the lesson would land on the whole shop.
  assert.deepEqual(risksOf({ sku: "solar-9000" }), ["unknown_product", "whole_shop_scope"]);
  assert.deepEqual(risksOf({ sku: null }), ["whole_shop_scope"]);
  // An offer counts as the camera it is built around.
  assert.equal(run({ sku: "solar-4g-sd64-kit" }).action === "create" && (run({ sku: "solar-4g-sd64-kit" }) as { lane: string }).lane, "ready");
  // A whole-shop fact is never ready, even from a chat that names no product: having no evidence about the product removed the
  // check (GATE-1: an owner's photo names nothing, so "ამას აქვს ღამის ხედვა" was filed for the whole shop and went live).
  assert.deepEqual(risksOf({ sku: null }, ctx({ window: { ...WINDOW, productsNamed: [] } })), ["whole_shop_scope"]);
});

test("the owner's own lines decide too: a bare yes, a question back, a risky word in what he typed", () => {
  const withOwner = (texts: string[], over: Partial<LessonCandidate> = {}) => {
    const lines: WindowLine[] = [
      LINES[0]!,
      { n: 2, who: "customer", text: "5 წლიანი გარანტია აქვს ხომ?", target: false, messageId: "c1" },
      ...texts.map((text, i) => ({ n: 3 + i, who: "owner" as const, text, target: true, messageId: `o${i}` })),
    ];
    const decision = decide(
      { ...L6, ownerLines: texts.map((_, i) => 3 + i), customerLine: 2, botLine: null, ...over },
      ctx({ window: { ...WINDOW, lines } }),
    );
    return decision.action === "create" ? [decision.lane, ...decision.risks] : [decision.action];
  };
  // A customer's claim under the owner's „დიახ“ can never go live by itself, whatever the model says.
  assert.deepEqual(withOwner(["დიახ"], { answer: "დიახ, კამერას ხანგრძლივი გარანტია აქვს.", ownerAddsContent: true }), [
    "needs_ok",
    "warranty_or_returns",
    "bare_confirmation",
    "weak_support",
  ]);
  assert.deepEqual(withOwner(["გამარჯობა , ხომ არ მიგიღიათ გადაწყვეტილება ?"], { answer: "მიიღეთ გადაწყვეტილება?", question: "რას მეტყვით?" }), [
    "needs_ok",
    "owner_question",
    "weak_support",
  ]);
  assert.deepEqual(withOwner(["ჯერ არავის დაჭირვებია შეცვლა"], { answer: "შეცვლა არავის დასჭირვებია." }), [
    "needs_ok",
    "delivery_time",
    "warranty_or_returns",
    "absolute_claim",
  ]);
});

test("resolveLesson: a full id or the 8 characters shown, never a guess between two", () => {
  assert.equal(resolveLesson("aaaaaaaa", EXISTING)?.id, EXISTING[0]!.id);
  assert.equal(resolveLesson(EXISTING[0]!.id.toUpperCase(), EXISTING)?.id, EXISTING[0]!.id);
  assert.equal(resolveLesson("aaaaaaaa-1111", EXISTING)?.id, EXISTING[0]!.id);
  assert.equal(resolveLesson("aaaaaaaa-9999", EXISTING), null);
  assert.equal(resolveLesson("aaaa", EXISTING), null);
  assert.equal(resolveLesson(null, EXISTING), null);
  const twins = [...EXISTING, { ...EXISTING[0]!, id: "aaaaaaaa-9999-4999-8999-999999999999" }];
  assert.equal(resolveLesson("aaaaaaaa", twins), null);
});

test("decideSitting: every examined line gets a verdict; the same answer twice is one card", () => {
  const extraction: Extraction = {
    lessons: [
      { ...L6, ownerLines: [5, 6, 7] },
      { ...L6, ownerLines: [5], answer: `${L6.answer} ` },
      { ...L6, ownerLines: [2] },
    ],
    ignored: [
      { ownerLines: [4, 2, 8], reason: "courtesy", note: "  a   retort " },
      { ownerLines: [99], reason: "unclear", note: "" },
    ],
  };
  const decisions = decideSitting(extraction, ctx());
  assert.deepEqual(
    decisions.map((d) => (d.action === "create" ? ["create", d.lane, d.lesson.ownerMessageIds] : [d.action, d.action === "ignore" ? d.reason : "", d.ownerMessageIds])),
    [
      ["create", "ready", ["o2", "o3", "o4"]],
      ["ignore", "duplicate_in_sitting", ["o2"]],
      ["ignore", "no_owner_evidence", []],
      ["ignore", "courtesy", ["o1"]],
    ],
  );
  assert.equal(decisions[3]!.action === "ignore" && decisions[3]!.detail, "a retort");

  // Lines nobody mentioned are recorded as such, so the scan row covers the whole sitting.
  const silent = decideSitting({ lessons: [], ignored: [] }, ctx());
  assert.deepEqual(silent, [
    {
      action: "ignore",
      reason: "not_cited",
      ownerQuote: "არა რატო / მზის პანელზე ან ამ დამტენზე შეაერთებთ და დატოვებთ / თუ შუქი არ იქნება კამერა ბატარეაზე იმუშავებს / შუქის შემთხვევაში და დაიმუხტება",
      ownerMessageIds: ["o1", "o2", "o3", "o4"],
    },
  ]);
});

test("the generalisation check passes only when every answer is clean", () => {
  const clean: Generalisation = { supported: true, addedClaims: [], generalizes: true, staleRisk: false, wrongProductRisk: false, note: "ok" };
  assert.equal(passesGeneralisation(clean), true);
  for (const over of [{ supported: false }, { addedClaims: ["5-6 minutes"] }, { generalizes: false }, { staleRisk: true }, { wrongProductRisk: true }]) {
    assert.equal(passesGeneralisation({ ...clean, ...over }), false, JSON.stringify(over));
  }
});

test("every risk a card can carry has a label", () => {
  for (const risk of RISKS) assert.ok(RISK_LABEL[risk], risk);
});

// ─── DEDUP-1 and SURF-2 of the review of 7 Nov: a correction of a lesson is not "said before" ────────

const OLD_ID = "11111111-aaaa-4aaa-8aaa-111111111111";
const lessonOf = (status: string, answer: string, sku: string | null = "solar-4g"): ExistingLesson => ({ id: OLD_ID, status, question: "კითხვა?", answer, sku });
/** The owner's later line holds every word of the candidate: what the extraction prompt asks the model to write. */
const correction = (answer: string, over: Partial<LessonCandidate> = {}, lessons: ExistingLesson[] = []) => {
  const lines: WindowLine[] = [
    LINES[0]!,
    { n: 2, who: "customer", text: "კითხვა", target: false, messageId: "c1" },
    { n: 3, who: "owner", text: answer.replace(/[.!]$/, ""), target: true, messageId: "o1" },
  ];
  return decide(
    { ...L6, question: "კითხვა?", answer, ownerLines: [3], customerLine: 2, botLine: null, sku: "solar-4g", ...over },
    ctx({ window: { ...WINDOW, lines }, lessons }),
  );
};
const FLIPS: readonly (readonly [string, string])[] = [
  ["კამერას აქვს ღამის ხედვა.", "კამერას ღამის ხედვა არ აქვს."],
  ["კამერა ინტერნეტის გარეშეც ჩაწერს ბარათზე.", "კამერა ინტერნეტის გარეშე ვერ ჩაწერს ბარათზე."],
  ["დიახ, მეხსიერების ბარათი მოყვება კომპლექტში.", "არა, მეხსიერების ბარათი არ მოყვება კომპლექტში."],
  ["ბარათი კომპლექტში მოდის და კამერაში ჩადებულია უკვე.", "ბარათი აღარ მოდის კომპლექტში და კამერაში ჩადებულია უკვე."],
  ["ბატარეა 5 საათს გაძლებს.", "ბატარეა 8 საათს გაძლებს."],
  ["ბარათი მაქსიმუმ 64GB-ს იჭერს.", "ბარათი მაქსიმუმ 256GB-ს იჭერს."],
  ["მიწოდება ხდება 2-3 სამუშაო დღეში.", "მიწოდება ხდება 1-2 სამუშაო დღეში."],
  ["მიწოდება ხდება ორ სამუშაო დღეში.", "მიწოდება ხდება სამ სამუშაო დღეში."],
];

test("row 3: the opposite of a lesson the bot uses or is about to use is a blocked card naming it, whether or not the model said so", () => {
  for (const status of ["active", "pending"]) {
    for (const [older, newer] of FLIPS) {
      for (const reported of [true, false]) {
        const conflicts = reported ? [{ with: "lesson" as const, ref: OLD_ID, why: "the owner now says the opposite" }] : [];
        const decision = correction(newer, { conflicts }, [lessonOf(status, older)]);
        assert.equal(decision.action, "create", `${status}: ${older} / ${newer} (reported ${reported})`);
        if (decision.action !== "create") continue;
        assert.equal(decision.lane, "blocked", `${status}: ${newer} (reported ${reported})`);
        assert.deepEqual(decision.lesson.conflicts.map((c) => [c.with, c.ref]), [["lesson", OLD_ID]], `${status}: ${newer} (reported ${reported})`);
      }
    }
  }
});

test("row 3: against a lesson nobody uses (rejected, retired) the opposite is an ordinary new card, never a repeat and never blocked", () => {
  for (const status of ["rejected", "retired"]) {
    for (const reported of [true, false]) {
      const conflicts = reported ? [{ with: "lesson" as const, ref: OLD_ID, why: "opposite" }] : [];
      const decision = correction("კამერას არ აქვს ღამის ხედვა.", { conflicts }, [lessonOf(status, "კამერას აქვს ღამის ხედვა.")]);
      assert.equal(decision.action, "create", `${status} (reported ${reported})`);
      if (decision.action === "create") {
        assert.notEqual(decision.lane, "blocked", status);
        assert.deepEqual(decision.lesson.conflicts, [], status);
      }
    }
  }
});

test("row 3: a reversal the code can see is never taken for 'the same', not even when the model points at that lesson", () => {
  // The review's two files disagreed on a pointer at a REJECTED lesson that the answer reverses. Code wins: the owner's
  // correct statement must not be swallowed for good by a card he rejected as wrong.
  for (const status of ["rejected", "retired", "active", "pending"]) {
    for (const pointer of [{ sameAsLessonId: OLD_ID }, { alreadyKnown: { where: "lesson" as const, ref: OLD_ID } }]) {
      const decision = correction("კამერას არ აქვს ღამის ხედვა.", pointer, [lessonOf(status, "კამერას აქვს ღამის ხედვა.")]);
      assert.notEqual(decision.action, "repeat", `${status} ${JSON.stringify(pointer)}`);
    }
  }
});

test("row 3: the model's pointer at a lesson it also reports as contradicting (in use or waiting) is not 'the same'; for a rejected one it is", () => {
  const reportedBy = (status: string, over: Partial<LessonCandidate>) =>
    correction("სრულიად სხვა სიტყვები და ფორმულირება პასუხზე.", { sameAsLessonId: OLD_ID, conflicts: [{ with: "lesson", ref: OLD_ID, why: "contradicts" }], ...over }, [
      lessonOf(status, "კამერას აქვს ღამის ხედვა."),
    ]);
  for (const status of ["active", "pending"]) {
    const decision = reportedBy(status, {});
    assert.equal(decision.action === "create" && decision.lane, "blocked", status);
  }
  // A conflict with a rejected lesson never counts (row 8 ignores it), so the pointer stands: said before, counted there.
  assert.equal(reportedBy("rejected", {}).action, "repeat");
  // A pointer with no conflict and no reversal stays a repeat.
  assert.equal(correction("სრულიად სხვა სიტყვები და ფორმულირება პასუხზე.", { sameAsLessonId: OLD_ID }, [lessonOf("active", "კამერას აქვს ღამის ხედვა.")]).action, "repeat");
});

test("row 3: a real repeat (the same words, the same negation, the same number) is still counted on the lesson", () => {
  for (const [older] of FLIPS) {
    const decision = correction(older.replace(/\.$/, "!"), {}, [lessonOf("active", older)]);
    assert.equal(decision.action, "repeat", older);
  }
});

test("row 3 by code: a lesson the model was not shown, or did not notice, is still found; another product's is not", () => {
  const decision = correction("კამერას არ აქვს ღამის ხედვა.", { conflicts: [] }, [lessonOf("active", "კამერას აქვს ღამის ხედვა.")]);
  assert.equal(decision.action === "create" && decision.lane, "blocked");
  assert.deepEqual(decision.action === "create" && decision.lesson.conflicts.map((c) => [c.with, c.ref]), [["lesson", OLD_ID]]);
  // Reported by the model as well: still one entry.
  const both = correction("კამერას არ აქვს ღამის ხედვა.", { conflicts: [{ with: "lesson", ref: "11111111", why: "opposite" }] }, [lessonOf("active", "კამერას აქვს ღამის ხედვა.")]);
  assert.equal(both.action === "create" && both.lesson.conflicts.length, 1);
  // The same words under another product are another lesson.
  const other = correction("კამერას არ აქვს ღამის ხედვა.", {}, [lessonOf("active", "კამერას აქვს ღამის ხედვა.", "wifi-indoor")]);
  assert.equal(other.action === "create" && other.lane !== "blocked", true);
});

test("decideSitting: two answers of one reply that say the opposite are two waiting cards, and neither may go live by itself", () => {
  // The owner's line holds every word of both, so each card alone is ready and both would go live together.
  const lines: WindowLine[] = [
    LINES[0]!,
    { n: 2, who: "customer", text: "კითხვა", target: false, messageId: "c1" },
    { n: 3, who: "owner", text: "კამერას არ აქვს სირენა", target: true, messageId: "o1" },
  ];
  const sittingCtx = ctx({ window: { ...WINDOW, lines }, lessons: [] });
  const candidate = (answer: string): LessonCandidate => ({ ...L6, question: "კითხვა?", answer, ownerLines: [3], customerLine: 2, botLine: null });
  const alone = decideSitting({ lessons: [candidate("კამერას აქვს სირენა.")], ignored: [] }, sittingCtx);
  assert.equal(alone[0]!.action === "create" && alone[0]!.lane, "ready", "control: either card alone is ready");

  const pair = decideSitting({ lessons: [candidate("კამერას აქვს სირენა."), candidate("კამერას არ აქვს სირენა.")], ignored: [] }, sittingCtx);
  assert.deepEqual(pair.map((d) => d.action), ["create", "create"]);
  for (const d of pair) {
    assert.equal(d.action === "create" && d.lane, "needs_ok");
    assert.ok(d.action === "create" && d.risks.includes("unverified_conflict"));
  }
  // The same answer twice is still one card, and it stays ready.
  const same = decideSitting({ lessons: [candidate("კამერას არ აქვს სირენა."), candidate("კამერას არ აქვს სირენა!")], ignored: [] }, sittingCtx);
  assert.deepEqual(same.map((d) => d.action), ["create", "ignore"]);
  assert.equal(same[0]!.action === "create" && same[0]!.lane, "ready");
});

// ─── STALE-1 / SURF-4: a lesson the bot uses that the owner's newest answer contradicts ─────────────

test("row 7: an answer already in an FAQ or a product's facts still surfaces the lesson it contradicts, when the bot uses that lesson", () => {
  const live = [lessonOf("active", "ბარათი მოყვება კომპლექტში და კამერაში ჩადებულია.")];
  const conflict = [{ with: "lesson" as const, ref: OLD_ID, why: "the card is sold separately now" }];
  for (const known of [{ alreadyKnown: { where: "product" as const, ref: "solar-4g" } }, { alreadyKnown: { where: "faq" as const, ref: "2" } }, { relation: "bot_said_same" as const }]) {
    const decision = correction("ბარათი ცალკე იყიდება და კამერაში არ დევს.", { ...known, conflicts: conflict }, live);
    assert.equal(decision.action, "create", JSON.stringify(known));
    if (decision.action !== "create") continue;
    assert.equal(decision.lane, "blocked");
    assert.deepEqual(decision.lesson.conflicts.map((c) => [c.with, c.ref]), [["lesson", OLD_ID]]);
  }
  // Nobody uses a waiting lesson yet: nothing is stale, and what the FAQ already says stays "nothing new".
  const waiting = correction("ბარათი ცალკე იყიდება და კამერაში არ დევს.", { alreadyKnown: { where: "product", ref: "solar-4g" }, conflicts: conflict }, [lessonOf("pending", live[0]!.answer)]);
  assert.equal(waiting.action, "known");
  // And with no conflict at all it is known, as before.
  assert.equal(correction("ბარათი ცალკე იყიდება და კამერაში არ დევს.", { alreadyKnown: { where: "product", ref: "solar-4g" } }, live).action, "known");
  // An FAQ conflict beside it changes nothing: the same sentence cannot be in the FAQ and contradict it.
  const withFaq = correction("ბარათი ცალკე იყიდება და კამერაში არ დევს.", { alreadyKnown: { where: "faq", ref: "2" }, conflicts: [...conflict, { with: "faq", ref: "2", why: "x" }] }, live);
  assert.equal(withFaq.action === "create" && withFaq.lesson.conflicts.length, 1);
  assert.deepEqual(withFaq.action === "create" && withFaq.lesson.conflicts.map((c) => c.with), ["lesson"]);
});

// ─── GATE-1: what the code gate must hold that the dry run did not contain ─────────────────────────

/** A window in which the owner's one line follows a customer question, with whatever else the chat held. */
function sittingOf(ownerLine: string, opts: { productsNamed?: string[]; extra?: WindowLine[] } = {}): TurnWindow {
  const before: WindowLine[] = [
    LINES[0]!,
    ...(opts.extra ?? []),
    { n: 0, who: "customer", text: "კითხვა", target: false, messageId: "c1" },
    { n: 0, who: "owner", text: ownerLine, target: true, messageId: "o1" },
  ];
  const lines = before.map((line, index) => ({ ...line, n: index + 1 }));
  return { conversationId: "t_x", lines, productsNamed: opts.productsNamed ?? ["solar-4g"] };
}
const ownerAt = (window: TurnWindow) => window.lines.find((line) => line.target)!.n;

test("GATE-1: a deictic answer after an owner photo is about the photo, so the product is not evidenced and the card waits", () => {
  const photo: WindowLine = { n: 2, who: "note", text: OWNER_ATTACHMENT_NOTE, target: false, messageId: "p1" };
  const window = sittingOf("ამას აქვს ღამის ხედვა", { extra: [photo] });
  const candidate: LessonCandidate = { ...L6, question: "აქვს თუ არა კამერას ღამის ხედვა?", answer: "ამას აქვს ღამის ხედვა.", sku: "solar-4g", ownerLines: [ownerAt(window)], customerLine: 3, botLine: null };
  const decision = decide(candidate, ctx({ window, lessons: [] }));
  assert.equal(decision.action === "create" && decision.lane, "needs_ok");
  assert.ok(decision.action === "create" && decision.risks.includes("product_not_evidenced"), JSON.stringify(decision));
  // The same words in a chat with no owner photo name the product the greeting named: that is not this case.
  const noPhoto = sittingOf("კამერას აქვს ღამის ხედვა");
  const plain = decide({ ...candidate, answer: "კამერას აქვს ღამის ხედვა.", ownerLines: [ownerAt(noPhoto)], customerLine: 2 }, ctx({ window: noPhoto, lessons: [] }));
  assert.equal(plain.action === "create" && plain.lane, "ready");
});

test("GATE-1: a fact filed for the whole shop is never ready, from a chat that names no product either", () => {
  const window = sittingOf("კამერას აქვს ღამის ხედვა", { productsNamed: [] });
  const decision = decide({ ...L6, question: "აქვს თუ არა კამერას ღამის ხედვა?", answer: "კამერას აქვს ღამის ხედვა.", sku: null, ownerLines: [ownerAt(window)], customerLine: 2, botLine: null }, ctx({ window, lessons: [] }));
  assert.equal(decision.action === "create" && decision.lane, "needs_ok");
  assert.deepEqual(decision.action === "create" && decision.risks, ["whole_shop_scope"]);
});

test("GATE-1: an offer with a deadline, a model that forgot to say so, and a product no longer sold all wait", () => {
  const cases: [string, string, string][] = [
    ["ბარათი მოყვება კამერას ნოემბრის ბოლომდე", "ბარათი მოყვება კამერას ნოემბრის ბოლომდე.", "solar-4g"],
    ["აღარ ვყიდით ამ ვერსიას", "აღარ ვყიდით ამ ვერსიას.", "wifi-indoor"],
    ["მონტაჟს ჩვენ ვაკეთებთ", "მონტაჟს ჩვენ ვაკეთებთ.", "solar-4g"],
    ["ოცდაათი მეტრიდან ამოიცნობთ ადამიანს", "ოცდაათი მეტრიდან ამოიცნობთ ადამიანს.", "solar-4g"],
    ["თუ გაფუჭდა, შეგიკეთებთ", "თუ გაფუჭდა, შეგიკეთებთ.", "solar-4g"],
  ];
  for (const [owner, answer, sku] of cases) {
    const family = SNAPSHOT.products.find((p) => p.sku === sku)!.family;
    const window = sittingOf(owner, { productsNamed: [family] });
    const decision = decide({ ...L6, question: "კითხვა?", answer, sku, ownerLines: [ownerAt(window)], customerLine: 2, botLine: null, timeLimited: false, touches: [] }, ctx({ window, lessons: [] }));
    assert.equal(decision.action === "create" && decision.lane, "needs_ok", owner);
  }
  // A plain product fact is the control: it still goes through as ready.
  const plain = sittingOf("ზამთარშიც კარგად მუშაობს");
  const control = decide({ ...L6, question: "მუშაობს თუ არა კამერა ზამთარში?", answer: "ზამთარშიც კარგად მუშაობს.", ownerLines: [ownerAt(plain)], customerLine: 2, botLine: null }, ctx({ window: plain, lessons: [] }));
  assert.equal(control.action === "create" && control.lane, "ready");
});

test("GATE-1: whatever a model cites and however clean it flags, none of the dry run's never-learn lines reaches ready; L6 still does", () => {
  const worst = (line: string, sku: string | null, productsNamed: string[]) => {
    const window = sittingOf(line, { productsNamed });
    return decide(
      { ...L6, question: "კითხვა ამ თემაზე?", answer: line, sku, ownerLines: [ownerAt(window)], customerLine: 2, botLine: null, ownerAddsContent: true, touches: [], timeLimited: false, customerSpecific: false, confidence: 0.95 },
      ctx({ window, lessons: [] }),
    );
  };
  for (const line of [...NEVER_LEARN, ...ALSO_NEVER_LEARN]) {
    for (const [sku, named] of [["solar-4g", ["solar-4g"]], ["solar-4g", []], [null, ["solar-4g"]], [null, []]] as const) {
      const decision = worst(line, sku, [...named]);
      assert.ok(decision.action !== "create" || decision.lane !== "ready", `${line} (sku ${sku}, named ${named.join(",") || "nothing"}) reached ready`);
    }
  }
  const l6 = decide(L6, ctx());
  assert.equal(l6.action === "create" && l6.lane, "ready");
  assert.equal(L6.answer, L6_ANSWER);
});

// ─── SURF-3 (polish): "known in FAQ 2" must keep saying which FAQ after Settings renumbers them ──────

test("row 7: a reply already in an FAQ names that FAQ by its question too, because its number drifts", () => {
  const known = run({ alreadyKnown: { where: "faq", ref: "2" } });
  assert.equal(known.action === "known" && known.ref, "2");
  assert.equal(known.action === "known" && known.refText, "მიწოდება");
  // A product or the bot's own answer has nothing to add: a sku does not drift.
  const product = run({ alreadyKnown: { where: "product", ref: "wifi-indoor" } });
  assert.equal(product.action === "known" && product.refText, undefined);
});

// ─── DEDUP-1's last residual: A, then B instead of A, then A again ────────────────────────────────

test("row 3: the owner going back to a wording he had retired, against the lesson that replaced it, is a card, not 'said before'", () => {
  const retiredA = { ...lessonOf("retired", "კამერას აქვს სირენა."), id: "aaaaaaaa-0000-4000-8000-000000000001" };
  const liveB = { ...lessonOf("active", "კამერას არ აქვს სირენა."), id: "bbbbbbbb-0000-4000-8000-000000000002" };
  // The two lessons are A (taken out) and B (in use, said the opposite). A is said again: it contradicts B.
  const decision = correction("კამერას აქვს სირენა.", {}, [liveB, retiredA]);
  assert.equal(decision.action, "create");
  assert.equal(decision.action === "create" && decision.lane, "blocked");
  assert.deepEqual(decision.action === "create" && decision.lesson.conflicts.map((c) => c.ref), [liveB.id]);
  // The model pointing at the retired one does not change that.
  const pointed = correction("კამერას აქვს სირენა.", { sameAsLessonId: retiredA.id }, [liveB, retiredA]);
  assert.equal(pointed.action === "create" && pointed.lane, "blocked");
  // With nothing in use that it contradicts, a retired lesson said again is counted on it, as it always was.
  assert.equal(correction("კამერას აქვს სირენა.", {}, [retiredA]).action, "repeat");
  // And a REJECTED one is never offered again, whatever else is in use: the owner said no to exactly this.
  const rejectedA = { ...retiredA, status: "rejected" };
  assert.equal(correction("კამერას აქვს სირენა.", {}, [liveB, rejectedA]).action, "repeat");
});

// ─── R2-LEARN-1 of the second review: a stale lesson does not hide the FAQ or the facts beside it ──────────────

/**
 * 3 Nov: the delivery lesson says 2-3 days (active). 7 Nov: a new courier, "1-2 days". The wording shares only two stems of
 * seven with the old lesson, so the code's own reversal check (nearDuplicate, contradicts) does not fire: what the
 * card holds is what the model reported, checked against the FAQs.
 */
const COURIER_OLD = "მიწოდება ხდება 2-3 სამუშაო დღეში.";
const COURIER_NEW = "კურიერი შეკვეთას 1-2 სამუშაო დღეში მოგიტანთ.";

test("row 8: an answer that contradicts a lesson in use AND an FAQ is a card that names both, and no plain approval or replacement gets it live", () => {
  const live = lessonOf("active", COURIER_OLD);
  const report = [{ with: "faq" as const, ref: "2", why: "1-2 days against 2-3" }, { with: "lesson" as const, ref: OLD_ID, why: "1-2 days against 2-3" }];
  const decision = correction(COURIER_NEW, { conflicts: report }, [live]);
  assert.equal(decision.action, "create");
  if (decision.action !== "create") return;
  assert.equal(decision.lane, "blocked");
  assert.deepEqual(decision.lesson.conflicts.map((c) => [c.with, c.ref]), [["faq", "2"], ["lesson", OLD_ID]]);
  // What the page and the store do with that card: the FAQ stands in the way, and replacing the old lesson does not settle it.
  const gate = (over: Partial<Parameters<typeof judgeConflicts>[0]>) =>
    judgeConflicts({ conflicts: decision.lesson.conflicts, activeLessonIds: new Set([OLD_ID]), replaceIds: [], live: false, override: false, note: undefined, ...over });
  assert.equal(gate({}).ok, false);
  const replaced = gate({ replaceIds: [OLD_ID] });
  assert.equal(replaced.ok, false);
  assert.deepEqual(!replaced.ok && replaced.details.conflicts?.map((c) => c.with), ["faq"]);
  const overridden = gate({ override: true, note: "I fixed FAQ 2" });
  assert.deepEqual(overridden.ok && overridden.overridden.map((c) => c.with), ["faq", "lesson"]);
});

test("row 8: the same with a product's facts, and with an FAQ the model reported but the answer is not in", () => {
  const live = lessonOf("active", "ბარათი მოყვება კომპლექტში და კამერაში ჩადებულია.");
  const answer = "ბარათი ცალკე იყიდება და კამერაში არ დევს.";
  const withProduct = correction(answer, { conflicts: [{ with: "product", ref: "solar-4g", why: "the card is not in the box" }, { with: "lesson", ref: OLD_ID, why: "it was" }] }, [live]);
  assert.equal(withProduct.action === "create" && withProduct.lane, "blocked");
  assert.deepEqual(withProduct.action === "create" && withProduct.lesson.conflicts.map((c) => [c.with, c.ref]), [["product", "solar-4g"], ["lesson", OLD_ID]]);
  // The answer is in FAQ 1 (alreadyKnown), the model also reports FAQ 2: FAQ 2 is a real conflict and stays.
  const other = correction(answer, { alreadyKnown: { where: "faq", ref: "1" }, conflicts: [{ with: "faq", ref: "2", why: "other days" }, { with: "lesson", ref: OLD_ID, why: "it was" }] }, [live]);
  assert.deepEqual(other.action === "create" && other.lesson.conflicts.map((c) => [c.with, c.ref]), [["faq", "2"], ["lesson", OLD_ID]]);
});

test("row 8: a waiting lesson beside the one in use stays on the card too", () => {
  const liveId = "22222222-aaaa-4aaa-8aaa-222222222222";
  const live = { ...lessonOf("active", COURIER_OLD), id: liveId };
  const waiting = lessonOf("pending", "მიწოდება ხდება 3-4 სამუშაო დღეში.");
  const decision = correction(
    COURIER_NEW,
    { alreadyKnown: { where: "product", ref: "solar-4g" }, conflicts: [{ with: "lesson", ref: liveId, why: "a" }, { with: "lesson", ref: OLD_ID, why: "b" }] },
    [live, waiting],
  );
  assert.equal(decision.action === "create" && decision.lane, "blocked");
  assert.deepEqual(decision.action === "create" && decision.lesson.conflicts.map((c) => c.ref), [liveId, OLD_ID]);
});

test("row 8: the one conflict that is no conflict is the one against the very FAQ or product the answer is already in", () => {
  const live = lessonOf("active", COURIER_OLD);
  const stale = { with: "lesson" as const, ref: OLD_ID, why: "it was 2-3" };
  const viaFaq = correction(COURIER_NEW, { alreadyKnown: { where: "faq", ref: "2" }, conflicts: [{ with: "faq", ref: "2", why: "x" }, stale] }, [live]);
  assert.deepEqual(viaFaq.action === "create" && viaFaq.lesson.conflicts.map((c) => c.with), ["lesson"]);
  const viaProduct = correction(COURIER_NEW, { alreadyKnown: { where: "product", ref: "SOLAR-4G" }, conflicts: [{ with: "product", ref: "solar-4g", why: "x" }, stale] }, [live]);
  assert.deepEqual(viaProduct.action === "create" && viaProduct.lesson.conflicts.map((c) => c.with), ["lesson"]);
  // Nothing in use that it contradicts: the answer that is already in the FAQ is known, as before.
  assert.equal(correction(COURIER_NEW, { alreadyKnown: { where: "faq", ref: "2" }, conflicts: [{ with: "faq", ref: "2", why: "x" }] }, []).action, "known");
});

// ─── T2-DEDUP-1: one word put in place of another is a correction, not "the owner said it again" ──────────────

/** Distinct content words, as in lint.test.ts. */
const POOL = [
  "კამერა", "ბარათი", "ჩაიდება", "პანელზე", "მდებარე", "სპეციალურ", "სლოტში", "ხრახნის", "გახსნის", "გარეშე",
  "ბატარეა", "დამტენი", "კაბელი", "ბრაქეტი", "ანძაზე", "სიგნალი", "მიმღები", "ანტენა",
];
const answerOf = (shared: number, own: readonly string[] = []) => `${POOL.slice(0, shared).join(" ")} ${own.join(" ")}`.trim();
const BACK = `${answerOf(9, ["უკანა"])}.`;
const FRONT = `${answerOf(9, ["წინა"])}.`;
const SHORT_BACK = "ბარათი ჩაიდება კამერის უკანა პანელზე.";
const SHORT_FRONT = "ბარათი ჩაიდება კამერის წინა პანელზე.";

test("row 3: a long correction by one word of a lesson in use or waiting is a blocked card naming it, whether or not the model said so", () => {
  const alone = correction(FRONT, {}, []);
  assert.equal(alone.action === "create" && alone.lane, "ready", "control: with no lesson nearby the answer is a safe card");
  for (const status of ["active", "pending"]) {
    for (const reported of [true, false]) {
      const conflicts = reported ? [{ with: "lesson" as const, ref: OLD_ID, why: "one word differs" }] : [];
      const decision = correction(FRONT, { conflicts }, [lessonOf(status, BACK)]);
      assert.equal(decision.action, "create", `${status} (reported ${reported})`);
      if (decision.action !== "create") continue;
      assert.equal(decision.lane, "blocked", status);
      assert.deepEqual(decision.lesson.conflicts.map((c) => c.ref), [OLD_ID], status);
      if (!reported) assert.match(decision.lesson.conflicts[0]!.why, /one word is another/);
    }
  }
  // A lesson nobody uses is not in the way: the correction is an ordinary card, and the owner's rejection of the old wording is not "said before".
  for (const status of ["rejected", "retired"]) {
    const decision = correction(FRONT, {}, [lessonOf(status, BACK)]);
    assert.equal(decision.action, "create", status);
    assert.notEqual(decision.action === "create" && decision.lane, "blocked", status);
  }
  // The same words again are still counted on the lesson, and so is the model's own pointer: it saw both texts.
  assert.equal(correction(BACK.replace(/\.$/, "!"), {}, [lessonOf("active", BACK)]).action, "repeat");
  assert.equal(correction(FRONT, { sameAsLessonId: OLD_ID.slice(0, 8) }, [lessonOf("active", BACK)]).action, "repeat");
});

test("row 9: a SHORT correction by one word never goes live next to the lesson it corrects: it waits, with the risk that says so", () => {
  const alone = correction(SHORT_FRONT, {}, []);
  assert.equal(alone.action === "create" && alone.lane, "ready", "control: with no lesson nearby it is a safe card");
  for (const status of ["active", "pending"]) {
    const decision = correction(SHORT_FRONT, {}, [lessonOf(status, SHORT_BACK)]);
    assert.equal(decision.action === "create" && decision.lane, "needs_ok", status);
    assert.ok(decision.action === "create" && decision.risks.includes("unverified_conflict"), status);
  }
  // A lesson nobody uses, or another product's, is no sibling.
  assert.equal((correction(SHORT_FRONT, {}, [lessonOf("rejected", SHORT_BACK)]) as { lane?: string }).lane, "ready");
  assert.equal((correction(SHORT_FRONT, {}, [lessonOf("active", SHORT_BACK, "wifi-indoor")]) as { lane?: string }).lane, "ready");
  // When a conflict already names the lesson, the card does not also say "could not be checked".
  const named = correction(SHORT_FRONT, { conflicts: [{ with: "lesson", ref: OLD_ID, why: "one word" }] }, [lessonOf("active", SHORT_BACK)]);
  assert.equal(named.action === "create" && named.lane, "blocked");
  assert.equal(named.action === "create" && named.risks.includes("unverified_conflict"), false);
});

test("row 9: the sibling boundary is half of the words: 0.5 waits, just under it does not", () => {
  const half = [answerOf(4, POOL.slice(10, 12)), answerOf(4, POOL.slice(12, 14))];
  const nearHalf = [answerOf(7, POOL.slice(10, 14)), answerOf(7, POOL.slice(14, 18))];
  assert.ok(Math.abs(stemOverlap(half[0]!, half[1]!) - 0.5) < 1e-9);
  assert.ok(Math.abs(stemOverlap(nearHalf[0]!, nearHalf[1]!) - 7 / 15) < 1e-9);
  assert.equal(new Set(wordStems(POOL.join(" "))).size, POOL.length);
  const at = (answers: string[]) => {
    const decision = correction(answers[1]!, {}, [lessonOf("active", answers[0]!)]);
    assert.equal(decision.action, "create");
    return decision.action === "create" ? [decision.lane, decision.risks.includes("unverified_conflict")] : [];
  };
  assert.deepEqual(at(half), ["needs_ok", true]);
  assert.deepEqual(at(nearHalf), ["ready", false]);
});

test("decideSitting: two answers of one reply that differ by one word are two waiting cards, neither dropped as a duplicate, each pointing at the other", () => {
  const lines: WindowLine[] = [
    LINES[0]!,
    { n: 2, who: "customer", text: "კითხვა", target: false, messageId: "c1" },
    { n: 3, who: "owner", text: FRONT.replace(/\.$/, ""), target: true, messageId: "o1" },
  ];
  const sitting = ctx({ window: { ...WINDOW, lines }, lessons: [] });
  const candidate = (answer: string): LessonCandidate => ({ ...L6, question: "კითხვა?", answer, ownerLines: [3], customerLine: 2, botLine: null });
  const decisions = decideSitting({ lessons: [candidate(BACK), candidate(FRONT)], ignored: [] }, sitting);
  const creates = decisions.filter((d) => d.action === "create");
  assert.equal(creates.length, 2);
  assert.equal(decisions.some((d) => d.action === "ignore" && d.reason === "duplicate_in_sitting"), false);
  for (const d of creates) assert.ok(d.action === "create" && d.lane === "needs_ok");
  assert.deepEqual(creates.map((d) => d.action === "create" && d.opposes), [[1], [0]], "each card knows where the other will be");
  // Three answers, the first and the third opposed: the middle one (an unrelated fact) is left out of it.
  const three = decideSitting(
    { lessons: [candidate(BACK), candidate("კამერა მუდმივად დამტენზე იმუშავებს."), candidate(FRONT)], ignored: [] },
    sitting,
  ).filter((d) => d.action === "create");
  assert.deepEqual(three.map((d) => d.action === "create" && d.opposes), [[2], undefined, [0]]);
  // Cards that oppose nobody carry nothing.
  const lone = decideSitting({ lessons: [candidate(BACK)], ignored: [] }, sitting)[0]!;
  assert.equal(lone.action === "create" && "opposes" in lone, false);
  assert.equal(SAME_SITTING_WHY.length > 0, true);
});

// ─── R2-LEARN-3: a CUSTOMER's photo, voice note or file is as much "this one" as the owner's ───────────────────────

test("a customer's photo before the owner's answer makes the product unevidenced: the card waits; one sent after it does not", () => {
  const owner = "კი, ორმხრივი აუდიო აქვს, მიკროფონიც და დინამიკიც ჩაშენებულია";
  const answer = "კი, ორმხრივი აუდიო აქვს, მიკროფონიც და დინამიკიც ჩაშენებულია.";
  const windowOf = (lines: Omit<WindowLine, "n">[]): TurnWindow => ({ conversationId: "t_x", productsNamed: ["solar-4g"], lines: lines.map((line, index) => ({ ...line, n: index + 1 })) });
  const greeting = { who: "note" as const, text: "[automatic message] გამარჯობა [customer]! 👋 მზის პანელიანი 4G კამერა", target: false, messageId: "a1" };
  const photo = { who: "note" as const, text: CUSTOMER_ATTACHMENT_NOTE, target: false, messageId: "p1" };
  const question = { who: "customer" as const, text: "ესეთს აქვს ორმხრივი აუდიო?", target: false, messageId: "c1" };
  const reply = { who: "owner" as const, text: owner, target: true, messageId: "o1" };
  const decideOn = (window: TurnWindow) =>
    decide(
      { ...L6, question: "აქვს თუ არა კამერას ორმხრივი აუდიო?", answer, sku: "solar-4g", ownerLines: [window.lines.find((line) => line.target)!.n], customerLine: window.lines.find((line) => line.who === "customer")?.n ?? null, botLine: null },
      ctx({ window, lessons: [] }),
    );
  const lane = (decision: ReturnType<typeof decide>) => (decision.action === "create" ? [decision.lane, ...decision.risks] : [decision.action]);

  assert.deepEqual(lane(decideOn(windowOf([greeting, question, reply]))), ["ready"], "control: no attachment, the greeting names the product");
  assert.deepEqual(lane(decideOn(windowOf([greeting, photo, question, reply]))), ["needs_ok", "product_not_evidenced"]);
  // Sent after the owner's last examined line, it cannot be what he answered.
  assert.deepEqual(lane(decideOn(windowOf([greeting, question, reply, photo]))), ["ready"]);
  // Between two examined lines of the owner: before his last one.
  const reply2 = { who: "owner" as const, text: "ესეც ჩაშენებულია კამერაში", target: true, messageId: "o2" };
  const between = windowOf([greeting, question, reply, photo, reply2]);
  const decision = decide(
    { ...L6, question: "აქვს თუ არა კამერას ორმხრივი აუდიო?", answer, sku: "solar-4g", ownerLines: [3, 5], customerLine: 2, botLine: null },
    ctx({ window: between, lessons: [] }),
  );
  assert.ok(decision.action === "create" && decision.risks.includes("product_not_evidenced"));
});

test("a customer row with no text (a thumbs-up, a photo the sync stored empty) is shown as the same note, and holds the card too", () => {
  const T0 = Date.parse("2026-10-31T08:30:00Z");
  const row = (kind: ClassifiedRow["kind"], messageText: string | null, atMs: number, messageId: string): ClassifiedRow => ({
    messageId,
    conversationId: "t_x",
    senderType: kind === "customer" ? "customer" : "page_human",
    messageText,
    createdTime: new Date(T0 + atMs),
    kind,
  });
  const rows = [
    row("automation", "გამარჯობა Lali! 👋 მზის პანელიანი 4G კამერა", 0, "a1"),
    row("customer", null, 60_000, "c0"),
    row("customer", "ესეთს აქვს ორმხრივი აუდიო?", 120_000, "c1"),
    row("owner", "კი, ორმხრივი აუდიო აქვს, მიკროფონიც და დინამიკიც ჩაშენებულია", 180_000, "o1"),
  ];
  const [session] = unseenSessions(rows, new Set(), new Date(T0 + 3_600_000));
  const window = buildWindow(rows, session!, { mask: (text) => text, products: [{ sku: "solar-4g", family: "solar-4g", accessory: false, names: ["მზის პანელიანი 4G კამერა"] }] });
  assert.equal(window.lines.find((line) => line.messageId === "c0")?.text, CUSTOMER_ATTACHMENT_NOTE);
  assert.deepEqual(window.productsNamed, ["solar-4g"], "the greeting names the product: that alone used to be enough");
  const ownerLine = window.lines.find((line) => line.target)!;
  const decision = decide(
    { ...L6, question: "აქვს თუ არა კამერას ორმხრივი აუდიო?", answer: "კი, ორმხრივი აუდიო აქვს, მიკროფონიც და დინამიკიც ჩაშენებულია.", sku: "solar-4g", ownerLines: [ownerLine.n], customerLine: null, botLine: null },
    ctx({ window, lessons: [] }),
  );
  assert.deepEqual(decision.action === "create" && [decision.lane, ...decision.risks], ["needs_ok", "product_not_evidenced"]);
});

// ─── R2-LEARN-6 and R2-XC-3 in decide(): what the lint now reads is what row 2 and row 9 act on ─────────────────────

test("rows 2 and 9 read the text as it is read: a hidden phone is dropped, a hidden or price-worded amount is a card that says so", () => {
  const answerOn = (answer: string) => {
    const decision = correction(answer, {}, []);
    return decision.action === "create" ? [decision.lane, ...decision.risks.filter((risk) => risk === "price_in_text")] : [decision.action, decision.action === "ignore" ? decision.detail : ""];
  };
  // A phone number with a zero-width space between its groups, or in fullwidth digits: never shown to any customer.
  assert.deepEqual(answerOn("დაგვირეკეთ 592\u{200B}221\u{200B}684 ნომერზე"), ["ignore", "phone"]);
  assert.deepEqual(answerOn("დაგვირეკეთ ５９２２２１６８４ ნომერზე"), ["ignore", "phone"]);
  // An amount: the owner may edit it out, so it is a card that carries price_in_text, however it is spelled.
  for (const answer of ["მიახლოებით 30 ლა\u{200B}რი უჯდება.", "მიახლოებით ３０ ლარი უჯდება.", "ფასი 220 იქნება.", "250-ის მაგივრად 220.", "ფასი არის 150."]) {
    assert.deepEqual(answerOn(answer), ["needs_ok", "price_in_text"], answer);
  }
  // A price word beside a number that is a size is not an amount: the card waits for the topic (a price is mentioned), not for an amount.
  const sized = correction("ფასი 64 GB-იან ბარათზე განსხვავებულია", {}, []);
  assert.ok(sized.action === "create" && sized.risks.includes("price") && !sized.risks.includes("price_in_text"), JSON.stringify(sized));
});
