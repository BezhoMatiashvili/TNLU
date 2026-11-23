import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lessonLinesBySku, type PromptLesson } from "@/lib/botLearning/core/format";
import { formatCatalogForPrompt, type CatalogProduct } from "./catalog";

// The catalog block of the bot's prompt, with and without the owner's answers under a product.
// Pure: products in, text out.

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function product(sku: string, over: Partial<CatalogProduct>): CatalogProduct {
  return {
    id: sku,
    sku,
    name: sku,
    nameKa: null,
    aliases: [],
    category: null,
    description: null,
    salePriceGel: 0,
    stockQty: 0,
    isActive: true,
    kind: "item",
    freeDelivery: false,
    contents: [],
    ...over,
  };
}

/** A shelf as listActiveProducts returns it: most available first. */
function shelf(): CatalogProduct[] {
  return [
    product("sd-64gb", { name: "64GB card", nameKa: "64GB ბარათი", salePriceGel: 30, stockQty: 6 }),
    product("solar-4g", {
      name: "Solar 4G camera",
      nameKa: "მზის პანელიანი 4G კამერა",
      description: "Outdoor. Solar panel and battery. Needs a SIM card.",
      salePriceGel: 249,
      stockQty: 4,
    }),
    product("solar-kit", {
      name: "Solar camera + card",
      nameKa: "კამერა + 64GB ბარათი",
      description: "The camera with a memory card.",
      salePriceGel: 250,
      stockQty: 4,
      kind: "bundle",
      freeDelivery: true,
      contents: [
        { sku: "solar-4g", name: "Solar 4G camera", nameKa: "მზის პანელიანი 4G კამერა", aliases: [], quantity: 1 },
        { sku: "sd-64gb", name: "64GB card", nameKa: "64GB ბარათი", aliases: [], quantity: 1 },
      ],
    }),
    product("wifi", { name: "WiFi camera", nameKa: "WiFi კამერა", description: "Indoor. Plugs into mains power.", salePriceGel: 150, stockQty: 2 }),
    product("4g-ups", { name: "4G UPS camera", description: "Has a backup battery.", salePriceGel: 130, stockQty: 0 }),
  ];
}

// SHA-256 of what formatCatalogForPrompt returned for these inputs BEFORE it knew about lessons
// (measured on the code as it was on 6 Nov, with this same shelf). A bot with no active lesson
// must be sent that exact text: the system prompt is one cached block, and a changed byte in it
// re-bills every reply.
const BEFORE_LESSONS = {
  shelf: "d532918ad5cc48bb5c22d2e2bd57f4d3bfbaf989b7c89b36acf9fbaa1935773c",
  empty: "1fb7d7e4c69e35ac2ff9026def3cc75c24ac7dae0336f64595da434df45bca89",
  nothingInStock: "68413ad8f7ae62e4caac960928312cf37bcfb0452bac4e5d7b43f685ad5990a4",
};

const WHOLE_TRUTH = "The facts under each product are the whole truth about it. Never add a feature they do";

test("without lessons the catalog is byte for byte what it was before lessons existed", () => {
  const photos = { skusWithPhotos: ["solar-4g"] };
  const plain = formatCatalogForPrompt(shelf(), photos);
  assert.equal(sha(plain), BEFORE_LESSONS.shelf);
  assert.ok(plain.includes(WHOLE_TRUTH));

  for (const lessonsBySku of [
    new Map<string, string[]>(),
    // A lesson about something the shelf does not show: unknown, sold out, or with no lines left.
    new Map([["no-such-sku", ["Q: ა? A: ბ."]]]),
    new Map([["4g-ups", ["Q: ბატარეა რამდენ ხანს ძლებს? A: რამდენიმე საათს."]]]),
    new Map<string, string[]>([["solar-4g", []]]),
  ]) {
    assert.equal(formatCatalogForPrompt(shelf(), { ...photos, lessonsBySku }), plain);
  }

  const lessons = new Map([["solar-4g", ["Q: ა? A: ბ."]]]);
  assert.equal(sha(formatCatalogForPrompt([], { lessonsBySku: lessons })), BEFORE_LESSONS.empty);
  const soldOut = shelf().map((p) => ({ ...p, stockQty: 0 }));
  assert.equal(sha(formatCatalogForPrompt(soldOut, {})), BEFORE_LESSONS.nothingInStock);
  assert.equal(sha(formatCatalogForPrompt(soldOut, { lessonsBySku: lessons })), BEFORE_LESSONS.nothingInStock, "nothing in stock: no product is described, so no answer is");
});

test("an owner's answer is printed under its own product's facts, and the paragraph names it", () => {
  const plain = formatCatalogForPrompt(shelf(), { skusWithPhotos: ["solar-4g"] });
  const withLessons = formatCatalogForPrompt(shelf(), {
    skusWithPhotos: ["solar-4g"],
    lessonsBySku: new Map([
      ["solar-4g", ["Q: დამტენზე დავტოვო? A: დიახ, შეგიძლიათ დატოვოთ.", "Q: ხრახნები მოყვება? A: დიახ, ხრახნებიც მოყვება."]],
      ["solar-kit", ["Q: ბარათი ჩადებულია? A: დიახ, ბარათი კამერაშია ჩადებული."]],
    ]),
  });

  assert.ok(
    withLessons.includes(
      [
        "- მზის პანელიანი 4G კამერა — 249 ₾ — photos: yes {sku: solar-4g}",
        "  facts: Outdoor. Solar panel and battery. Needs a SIM card.",
        "  the owner's answers about it:",
        "    Q: დამტენზე დავტოვო? A: დიახ, შეგიძლიათ დატოვოთ.",
        "    Q: ხრახნები მოყვება? A: დიახ, ხრახნებიც მოყვება.",
        "- WiFi კამერა — 150 ₾ {sku: wifi}",
      ].join("\n"),
    ),
    withLessons,
  );
  assert.ok(
    withLessons.includes(
      [
        "- კამერა + 64GB ბარათი — 250 ₾ — includes: მზის პანელიანი 4G კამერა + 64GB ბარათი — free delivery {sku: solar-kit}",
        "  facts: The camera with a memory card.",
        "  the owner's answers about it:",
        "    Q: ბარათი ჩადებულია? A: დიახ, ბარათი კამერაშია ჩადებული.",
        "When the customer wants a product that an offer includes",
      ].join("\n"),
    ),
  );
  assert.ok(withLessons.includes("The facts and the owner's answers under each product are the whole truth about it."));
  assert.ok(withLessons.includes("An owner's answer is true for the product it stands under, not for"));
  assert.ok(!withLessons.includes(WHOLE_TRUTH), "the old sentence would tell the bot to disbelieve the answers");
  // STALE-1 / SURF-4: the answers add to the facts and never override them. Weeks after one was approved the owner edits the
  // facts ("the card is sold separately now"); the answer under them said the opposite and the prompt called both "the whole truth".
  assert.ok(withLessons.includes("An answer adds to the facts and never overrides them: where it disagrees with the facts,"));
  assert.ok(withLessons.includes("the facts are current and the answer is out of date; do not use it."));
  assert.ok(!plain.includes("never overrides them"), "no lesson, no sentence about lessons: the plain paragraph is as it was");

  // Nothing else moved: take the answers out, put the old paragraph back, and the old text is left.
  const paragraph = (text: string, opening: string) => {
    const from = text.indexOf(opening);
    return text.slice(from, text.indexOf("\n\n", from));
  };
  const answersOut = withLessons
    .split("\n")
    .filter((line) => !line.startsWith("    Q: ") && line !== "  the owner's answers about it:")
    .join("\n");
  assert.equal(withLessons.split("\n").length - answersOut.split("\n").length, 5, "three answers under two headings");
  assert.equal(answersOut.replace(paragraph(answersOut, "The facts and the owner's answers under"), paragraph(plain, WHOLE_TRUTH)), plain);
});

test("a sku is matched without case, and a product with no facts still gets its answers", () => {
  const text = formatCatalogForPrompt(shelf(), { lessonsBySku: new Map([["SD-64GB ", ["Q: რომელი კლასია? A: მეათე კლასის ბარათია."]]]) });
  assert.ok(text.includes("- 64GB ბარათი — 30 ₾ {sku: sd-64gb}\n  the owner's answers about it:\n    Q: რომელი კლასია? A: მეათე კლასის ბარათია.\n- მზის"), text);
});

test("lessons come through the learner's own formatter: a lesson that fails its lint never reaches the catalog", () => {
  const at = new Date("2026-11-06T10:00:00Z");
  const lesson = (id: string, over: Partial<PromptLesson>): PromptLesson => ({
    id,
    question: "ხრახნები მოყვება?",
    answer: "დიახ, ხრახნებიც მოყვება.",
    sku: "solar-4g",
    decidedAt: at,
    createdAt: at,
    ...over,
  });
  const text = formatCatalogForPrompt(shelf(), {
    lessonsBySku: lessonLinesBySku([
      lesson("ok", {}),
      lesson("price", { answer: "დაახლოებით 30-50 ლარი დაგიჯდებათ." }),
      lesson("phone", { answer: "დაგვირეკეთ 592 221 684" }),
      lesson("general", { sku: null, question: "განვადება გაქვთ?", answer: "სამწუხაროდ, განვადება არ გვაქვს." }),
    ]),
  });
  assert.ok(text.includes("    Q: ხრახნები მოყვება? A: დიახ, ხრახნებიც მოყვება."));
  assert.equal(text.split("\n").filter((line) => line.startsWith("    Q: ")).length, 1);
  assert.ok(!text.includes("ლარი დაგიჯდებათ") && !text.includes("592") && !text.includes("განვადება"));

  // Every lesson of a product failing the lint leaves that product, and the paragraph, as they were.
  const onlyBad = formatCatalogForPrompt(shelf(), { skusWithPhotos: ["solar-4g"], lessonsBySku: lessonLinesBySku([lesson("price", { answer: "სულ 220 ₾ დაგიჯდებათ." })]) });
  assert.equal(sha(onlyBad), BEFORE_LESSONS.shelf);
});

// The same paragraph in a chat where the owner has written to the customer: the OWNER MESSAGES section
// of the prompt says the owner outranks the catalog's facts, and this sentence used to say the facts
// were the whole truth, full stop.
const OWNER_CLAUSE = ", unless the owner told THIS customer otherwise in this chat (see OWNER MESSAGES)";

test("with an owner line in the chat the 'whole truth' sentence names the owner, and nothing else moves", () => {
  const photos = { skusWithPhotos: ["solar-4g"] };
  const plain = formatCatalogForPrompt(shelf(), photos);
  const withOwner = formatCatalogForPrompt(shelf(), { ...photos, ownerInThread: true });
  assert.ok(withOwner.includes(`The facts under each product are the whole truth about it${OWNER_CLAUSE}. Never add a feature they do`));
  assert.equal(withOwner.split(OWNER_CLAUSE).length - 1, 1);
  assert.equal(withOwner.replace(OWNER_CLAUSE, ""), plain, "only that clause was added");
  assert.equal(sha(withOwner.replace(OWNER_CLAUSE, "")), BEFORE_LESSONS.shelf);

  // Without the option, or with it off, the text is byte for byte today's.
  assert.equal(sha(formatCatalogForPrompt(shelf(), { ...photos, ownerInThread: false })), BEFORE_LESSONS.shelf);
  assert.equal(sha(formatCatalogForPrompt(shelf(), { ...photos, ownerInThread: undefined })), BEFORE_LESSONS.shelf);
  assert.equal(sha(plain), BEFORE_LESSONS.shelf);
});

test("the owner clause also goes into the sentence that names the owner's answers, and only when something is described", () => {
  const photos = { skusWithPhotos: ["solar-4g"] };
  const lessonsBySku = new Map([["solar-4g", ["Q: ხრახნები მოყვება? A: დიახ, ხრახნებიც მოყვება."]]]);
  const without = formatCatalogForPrompt(shelf(), { ...photos, lessonsBySku });
  const withOwner = formatCatalogForPrompt(shelf(), { ...photos, lessonsBySku, ownerInThread: true });
  assert.ok(withOwner.includes(`The facts and the owner's answers under each product are the whole truth about it${OWNER_CLAUSE}. Never`));
  assert.equal(withOwner.replace(OWNER_CLAUSE, ""), without);
  assert.ok(!without.includes(OWNER_CLAUSE));

  // No paragraph at all when nothing is in stock, or the catalog is empty: nothing to qualify.
  const soldOut = shelf().map((p) => ({ ...p, stockQty: 0 }));
  assert.equal(sha(formatCatalogForPrompt(soldOut, { ownerInThread: true })), BEFORE_LESSONS.nothingInStock);
  assert.equal(sha(formatCatalogForPrompt([], { ownerInThread: true })), BEFORE_LESSONS.empty);
});
