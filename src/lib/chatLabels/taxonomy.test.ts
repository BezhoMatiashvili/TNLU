import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CHAT_CATEGORIES,
  CHAT_QUESTIONS,
  MODEL_FLAGS,
  MODEL_STAGES,
  categorize,
  containsPhone,
  factsHashOf,
  isIssue,
  stageFromOrders,
  type ChatAnswers,
  type LabelFacts,
} from "@/lib/chatLabels/taxonomy";

function answers(stage: ChatAnswers["stage"]["choice"], flags: Partial<Record<(typeof MODEL_FLAGS)[number], number>> = {}): ChatAnswers {
  const noul = (k: (typeof MODEL_FLAGS)[number]) => ({ type: "noul" as const, noul: flags[k] ?? 0.05 });
  return {
    stage: { type: "choice", choice: stage },
    productInterest: { type: "choice", choice: "solar_4g" },
    issue: noul("issue"),
    support: noul("support"),
    needsReply: noul("needsReply"),
    wantsInstallation: noul("wantsInstallation"),
    priceObjection: noul("priceObjection"),
    botMistake: noul("botMistake"),
  };
}

const facts = (over: Partial<LabelFacts> = {}): LabelFacts => ({ orders: [], customerMessageCount: 3, leftPhone: false, ...over });

test("every model stage and flag is a real question key / category", () => {
  for (const stage of MODEL_STAGES) assert.ok((CHAT_CATEGORIES as readonly string[]).includes(stage));
  assert.deepEqual(Object.keys(CHAT_QUESTIONS.stage.criteria).sort(), [...MODEL_STAGES].sort());
  for (const flag of MODEL_FLAGS) assert.equal(CHAT_QUESTIONS[flag].type, "noul");
});

test("orders decide the sale stages, whatever Jev says", () => {
  const jevSaysRequest = answers("request");
  assert.equal(categorize(facts({ orders: [{ orderNumber: 1, status: "delivered", totalGel: 250 }] }), jevSaysRequest).category, "sale_delivered");
  assert.equal(categorize(facts({ orders: [{ orderNumber: 2, status: "pending", totalGel: 250 }] }), jevSaysRequest).category, "sale_booked");
  assert.equal(categorize(facts({ orders: [{ orderNumber: 3, status: "cancelled", totalGel: 250 }] }), answers("hot_lead")).category, "cancelled_lost");
  // delivered beats a later cancelled re-order; pending beats an earlier cancellation
  assert.equal(
    stageFromOrders([
      { orderNumber: 4, status: "cancelled", totalGel: 150 },
      { orderNumber: 5, status: "delivered", totalGel: 250 },
    ]),
    "sale_delivered",
  );
  assert.equal(
    stageFromOrders([
      { orderNumber: 6, status: "lost", totalGel: 150 },
      { orderNumber: 7, status: "pending", totalGel: 150 },
    ]),
    "sale_booked",
  );
  assert.equal(stageFromOrders([]), null);
});

test("without orders Jev's stage decides; without customer text it is other", () => {
  assert.equal(categorize(facts(), answers("hot_lead")).category, "hot_lead");
  assert.equal(categorize(facts(), answers("issue")).category, "issue");
  assert.equal(categorize(facts({ customerMessageCount: 0 }), answers("hot_lead")).category, "other");
  assert.equal(categorize(facts(), null).category, "other");
});

test("flags: Jev's at ≥ 0.5, plus a phone left in the customer's text", () => {
  const out = categorize(
    facts({ orders: [{ orderNumber: 8, status: "delivered", totalGel: 250 }], leftPhone: true }),
    answers("request", { issue: 0.81, needsReply: 0.5, priceObjection: 0.49 }),
  );
  assert.equal(out.category, "sale_delivered");
  assert.deepEqual(out.flags, ["issue", "needsReply", "leftPhone"]);
  assert.ok(isIssue(out), "a delivered buyer reporting a problem counts as an issue");
  assert.equal(out.productInterest, "solar_4g");
  assert.equal(categorize(facts(), { ...answers("request"), productInterest: { type: "choice", choice: "unspecified" } }).productInterest, null);
});

test("factsHash changes with an order status, not with order sequence", () => {
  const a = facts({ orders: [{ orderNumber: 1, status: "pending", totalGel: 250 }, { orderNumber: 2, status: "cancelled", totalGel: 150 }] });
  const b = facts({ orders: [{ orderNumber: 2, status: "cancelled", totalGel: 150 }, { orderNumber: 1, status: "pending", totalGel: 250 }] });
  assert.equal(factsHashOf(a), factsHashOf(b));
  assert.notEqual(factsHashOf(a), factsHashOf(facts({ orders: [{ orderNumber: 1, status: "delivered", totalGel: 250 }, { orderNumber: 2, status: "cancelled", totalGel: 150 }] })));
});

test("Georgian mobile numbers in customer text", () => {
  for (const s of ["599213815", "555 52 54 46", "+995 593-140-117", "ტელ: 571141913"]) assert.ok(containsPhone(s), s);
  for (const s of ["250 ლარი", "კამერა 150₾", "64GB", "2026-11-03", "t_1155984556754222", "5 ცალი 250"]) assert.ok(!containsPhone(s), s);
});

test("botMistake judges the bot's own messages only, never the owner's", () => {
  const q = CHAT_QUESTIONS.botMistake;
  assert.match(q.instructions, /BOT \(messages marked bot\)/);
  assert.match(q.instructions, /Ignore the owner's messages/);
});
