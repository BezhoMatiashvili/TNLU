import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CHAT_HALF_LIFE_DAYS,
  CHAT_LOOKBACK_DAYS,
  CONVERSION_PRIOR_CHATS,
  DEFAULT_RESTOCK_SETTINGS,
  buyingShare,
  chatRate,
  economics,
  inverseNormal,
  multiply,
  parseRestockSettings,
  planRestock,
  supportedAdSpend,
  type DemandSignals,
  type RestockInput,
} from "./restockPlan";

const NOW = new Date("2026-09-28T00:00:00Z");
const LEAD = 31;
const CAMERA = { landedUnitCostGel: 86.822, salePriceGel: 249 };
const WEIGHTED_DAYS = (CHAT_HALF_LIFE_DAYS / Math.LN2) * (1 - 0.5 ** (CHAT_LOOKBACK_DAYS / CHAT_HALF_LIFE_DAYS));

function signals(overrides: Partial<DemandSignals> = {}): DemandSignals {
  return {
    chatsWeighted: 0,
    chatDaysWeighted: WEIGHTED_DAYS,
    adSpendUsdPerDay: 0,
    chatsPerUsd: 1.5,
    baselineChatsPerDay: 0.1,
    usualAdSpendUsdPerDay: 3,
    historyUnits: 80,
    historyChats: 1600,
    recentUnits: 0,
    recentChats: 0,
    ...overrides,
  };
}

function input(overrides: Partial<RestockInput>): RestockInput {
  return { sku: "solar-4g", onHand: 0, inbound: [], demand: null, ...CAMERA, ...overrides };
}

const isoDay = (d: Date | null) => d?.toISOString().slice(0, 10) ?? null;
const close = (actual: number, expected: number, tol = 1e-3) =>
  assert.ok(Math.abs(actual - expected) < tol, `${actual} is not within ${tol} of ${expected}`);

test("inverse normal matches known quantiles", () => {
  close(inverseNormal(0.5), 0, 1e-9);
  close(inverseNormal(0.9), 1.2816);
  close(inverseNormal(0.95), 1.6449);
  close(inverseNormal(0.99), 2.3263);
  close(inverseNormal(0.01), -2.3263);
});

test("the chat rate follows recent chats while ads are off", () => {
  // 10 recency-weighted chats over the weighted lookback.
  const rate = chatRate(signals({ chatsWeighted: 10 }));
  assert.equal(rate.source, "chats");
  close(rate.mean, 10.5 / WEIGHTED_DAYS);
});

test("the chat rate jumps the day ad spend starts, before any chats arrive", () => {
  // $4/day × 1.5 chats per $ + 0.1 organic = 6.1 chats/day.
  const rate = chatRate(signals({ adSpendUsdPerDay: 4 }));
  assert.equal(rate.source, "ad spend");
  close(rate.mean, 6.1);
});

test("what-if spend replaces the live signals", () => {
  const rate = chatRate(signals({ chatsWeighted: 50 }), { adSpendUsdPerDay: 2 });
  assert.equal(rate.source, "what-if");
  close(rate.mean, 3.1);
});

test("the buying share starts from history and moves toward fresh results", () => {
  const prior = buyingShare(signals());
  close(prior.mean, 0.05);
  // 100 recent chats, 12 sales: (0.05×40 + 12) / (40 + 100) = 0.1.
  const updated = buyingShare(signals({ recentChats: 100, recentUnits: 12 }));
  close(updated.mean, (0.05 * CONVERSION_PRIOR_CHATS + 12) / (CONVERSION_PRIOR_CHATS + 100));
  assert.ok(updated.variance < prior.variance);
});

test("order size and buffer come from cost of cash vs margin", () => {
  // 0.3/day ≈ 109.5 a year. Holding = 86.822 × 3%/month × 12 = 31.26 ₾/yr.
  // EOQ = √(2 × 109.5 × 60 / 31.26) = 20.5 → 21. Service = 1 − 31.26×21 / (31.26×21 + 129.18×109.5) ≈ 0.956.
  const { orderQty, serviceLevel } = economics(0.3, CAMERA.landedUnitCostGel, CAMERA.salePriceGel);
  assert.equal(orderQty, 21);
  close(serviceLevel, 0.9557);
  // No cost on record: a month of sales and a middling buffer.
  assert.deepEqual(economics(0.3, null, 249), { orderQty: 9, serviceLevel: 0.9 });
});

test("no demand signal means nothing to order", () => {
  const line = planRestock(input({ onHand: 15 }), LEAD, NOW);
  assert.equal(line.status, "no_demand");
  assert.equal(line.suggestedQty, 0);
});

test("stock at the reorder point orders one economic batch now", () => {
  // 0.3/day for 31 days = 9.3, sd √9.3 = 3.05; z(0.9557) = 1.70 → reorder point ⌈14.49⌉ = 15.
  const line = planRestock(input({ onHand: 15, demand: { mean: 0.3, variance: 0 } }), LEAD, NOW);
  assert.equal(line.reorderPoint, 15);
  assert.equal(line.status, "order_now");
  assert.equal(line.suggestedQty, 21);
  assert.equal(line.cashNeededGel, 1823.26);
  assert.equal(isoDay(line.arrivesAround), "2026-10-29");
});

test("uncertainty about the pace raises the reorder point", () => {
  const sure = planRestock(input({ onHand: 30, demand: { mean: 0.3, variance: 0 } }), LEAD, NOW);
  const unsure = planRestock(input({ onHand: 30, demand: { mean: 0.3, variance: 0.01 } }), LEAD, NOW);
  assert.ok(unsure.reorderPoint > sure.reorderPoint, `${unsure.reorderPoint} vs ${sure.reorderPoint}`);
  assert.ok(unsure.paceHighPerMonth > unsure.pacePerMonth && unsure.paceLowPerMonth < unsure.pacePerMonth);
});

test("pace error is buffered over the reaction window, not the whole lead time", () => {
  // variance 0.01/day²: lead-time sd = √(9.3 + 14² × 0.01) = √11.26 = 3.36 (not √(9.3 + 31² × 0.01) = 4.34).
  // z(0.9557) = 1.702 → ⌈9.3 + 5.71⌉ = 16.
  const line = planRestock(input({ onHand: 30, demand: { mean: 0.3, variance: 0.01 } }), LEAD, NOW);
  assert.equal(line.reorderPoint, 16);
});

test("above the reorder point, the order date is when the position reaches it", () => {
  // 5 units above the reorder point of 15 at 0.3/day → 16.7 days.
  const line = planRestock(input({ onHand: 20, demand: { mean: 0.3, variance: 0 } }), LEAD, NOW);
  assert.equal(line.status, "ok");
  assert.equal(isoDay(line.orderBy), "2026-10-14");
  assert.equal(line.suggestedQty, 21);
});

test("stock already travelling counts toward the position, and a shelf gap is flagged", () => {
  const line = planRestock(
    input({
      onHand: 3,
      inbound: [{ poNumber: 9, quantity: 20, expectedAt: new Date("2026-10-20T00:00:00Z") }],
      demand: { mean: 0.3, variance: 0 },
    }),
    LEAD,
    NOW,
  );
  assert.equal(line.position, 23);
  // 3 units last 10 days; PO #9 lands in 22 → a 12-day hole.
  assert.deepEqual(line.gapBeforeNextArrival, { poNumber: 9, days: 12 });
});

test("too little to last the lead time is an unavoidable stockout", () => {
  const line = planRestock(input({ onHand: 3, demand: { mean: 0.3, variance: 0 } }), LEAD, NOW);
  assert.equal(line.status, "stockout_risk");
  // 3 units = 10 days of cover against 31.
  assert.equal(line.unavoidableGapDays, 21);
  assert.equal(line.suggestedQty, 21 + (15 - 3));
});

test("an offer-only part is sized on the main item's economics", () => {
  const card = planRestock(
    input({ sku: "sd-64gb", onHand: 15, demand: { mean: 0.3, variance: 0 }, landedUnitCostGel: 24.802, salePriceGel: 30, economicsOf: CAMERA }),
    LEAD,
    NOW,
  );
  assert.equal(card.suggestedQty, 21);
  assert.equal(card.reorderPoint, 15);
  assert.equal(card.cashNeededGel, 520.84);
});

test("an order in transit over Chinese New Year says when to order to beat it", () => {
  // 0.1/day: lead-time demand 3.1, sd 1.76; service ≈0.87 → z≈1.13 → reorder point ⌈5.1⌉ = 6.
  // 15 on hand → the position reaches 6 in 90 days, so the order date lands in late December.
  const line = planRestock(input({ onHand: 15, demand: { mean: 0.1, variance: 0 } }), LEAD, NOW);
  assert.equal(line.reorderPoint, 6);
  assert.equal(isoDay(line.orderBy), "2026-12-27");
  const cny = line.warnings.find((w) => w.includes("Chinese New Year"));
  // Shutdown starts 2027-01-23; minus the 31-day lead time → 2026-12-23, still ahead of "now".
  assert.ok(cny?.includes("Order by 2026-12-23"), line.warnings.join(" | "));
});

test("an order placed mid-holiday only waits out the rest of it", () => {
  const line = planRestock(input({ onHand: 15, demand: { mean: 0.3, variance: 0 } }), LEAD, new Date("2026-10-03T00:00:00Z"));
  const warning = line.warnings.find((w) => w.includes("National Day"));
  assert.ok(warning?.includes("ships after it") && warning.includes("up to 6 extra days"), line.warnings.join(" | "));
});

test("supported ad spend is where the reorder point meets the stock", () => {
  const sig = signals();
  const demandAt = (usd: number) => multiply(chatRate(sig, { adSpendUsdPerDay: usd }), buyingShare(sig));
  const usd = supportedAdSpend(15, LEAD, demandAt, CAMERA);
  assert.ok(usd > 0 && usd < 100, String(usd));
  // Just under it the stock covers the lead time; well over it, it doesn't.
  const at = (spend: number) =>
    planRestock(input({ onHand: 15, demand: demandAt(spend) }), LEAD, NOW);
  assert.ok(at(usd * 0.9).reorderPoint <= 15);
  assert.ok(at(usd * 1.5).reorderPoint > 15);
  assert.equal(supportedAdSpend(0, LEAD, demandAt, CAMERA), 0);
});

test("stored settings fall back field by field", () => {
  const parsed = parseRestockSettings({ leadTimeDays: "x", excludeConversationIds: ["t_1"] });
  assert.equal(parsed.leadTimeDays, null);
  assert.deepEqual(parsed.excludeConversationIds, ["t_1"]);
  assert.deepEqual(parseRestockSettings(null), DEFAULT_RESTOCK_SETTINGS);
  // Keys from the old fixed-pace design are ignored, not errors.
  assert.deepEqual(parseRestockSettings({ plannedPerMonth: { a: 1 }, leadTimeDays: 40 }), {
    ...DEFAULT_RESTOCK_SETTINGS,
    leadTimeDays: 40,
  });
});
