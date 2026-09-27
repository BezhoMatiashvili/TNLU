import { z } from "zod";

/**
 * Restock planning — when to place the next China order and how big, so the shelf never
 * runs dry during the month a batch spends in transit.
 *
 * The failure this exists to prevent: selling a batch down to zero and only THEN ordering,
 * which leaves a month with nothing to sell while the next one travels. The fix is a
 * reorder point on the inventory POSITION (on the shelf + already ordered/shipped): order
 * when what you hold and have coming no longer covers the sales expected during the lead
 * time, with a buffer sized to how unsure that expectation is.
 *
 * Nobody types in a sales forecast. It is read off what the shop is doing right now:
 *
 *   sales/day = new chats/day × share of chats that buy
 *
 * - Chats/day follows the ads within days: recent days count most (CHAT_HALF_LIFE_DAYS),
 *   and actual ad spend over the last few days × chats-per-$ learned from history gives a
 *   same-day reading, so the plan reacts the day ads are switched on rather than a week later.
 * - The buying share starts from the shop's own history and moves toward what happens now
 *   (the current price, offer and bot) as chats and sales come in.
 * - Both are uncertain, and that uncertainty — not a fixed number of days — sizes the buffer.
 * - Order size and how much buffer is worth holding come from money: what an order costs to
 *   place, what cash tied up in stock costs, and the margin a stockout throws away.
 *
 * Pure and client-safe (no Prisma): restock.ts gathers the inputs from the database,
 * restockPlan.test.ts pins the maths.
 */

const DAY_MS = 86_400_000;
const DAYS_PER_MONTH = 30;
const DAYS_PER_YEAR = 365;

// --- Constants: facts about this business and its data, not forecasts. ------------------

/** Recent chats fade with this half-life, so the chat rate follows the ads within days. */
export const CHAT_HALF_LIFE_DAYS = 4;
export const CHAT_LOOKBACK_DAYS = 28;
/** Ad spend over this many recent days is the same-day forward signal. */
export const SPEND_LOOKBACK_DAYS = 3;
/** Days with at least this much spend count as "ads on" when learning chats per $. */
export const AD_DAY_MIN_USD = 1;
/** Chats-per-$ and usual spend lean on recent ad days: older months fade with this half-life. */
export const AD_HISTORY_HALF_LIFE_DAYS = 120;
/** Month-to-month spread of chats per $ in the 2024–26 history (coefficient of variation ≈ 0.35). */
const SPEND_SIGNAL_CV = 0.35;
/**
 * History counts as this many chats of evidence for the share of chats that buy. Monthly
 * rates ranged from ~1% to ~12% in 2024–25, which a pooled 1,500-chat estimate would hide;
 * 40 matches that spread and lets fresh results (the current price and offer) take over
 * within about a week of ads.
 */
export const CONVERSION_PRIOR_CHATS = 40;
/** Chats and sales this recent update the buying share. */
export const CONVERSION_WINDOW_DAYS = 90;
/** Buying share used only if the database holds no history at all (the shop's 2024–25 average). */
const FALLBACK_CONVERSION = 0.05;
/** Fixed cost of placing one order: the China-side shipping leg (~52₾ on PO #8) plus the effort. */
export const ORDER_COST_GEL = 60;
/** What a lari tied up in stock costs per month — money that could fund ads or be taken out. */
export const CASH_COST_PER_MONTH = 0.03;
/** Costs of each sale besides the goods: Westore delivery (~8₾ blended) + ads (~25₾ per sale historically). */
export const PER_SALE_COSTS_GEL = 33;
/**
 * How long a wrong pace can go unnoticed. Within about two weeks of selling the pace is
 * re-learned from real chats and sales, and if it runs hot the ads can be slowed — so the
 * buffer covers pace error over this window, while day-to-day randomness still counts over
 * the whole lead time. Over the full lead time, the early uncertainty about the 249₾ buying
 * share alone asked for a 150% buffer (45 cameras at $6.4/day of ads).
 */
export const REACTION_DAYS = 14;
/** Bounds on the in-stock probability the buffer aims for. */
const SERVICE_MIN = 0.8;
const SERVICE_MAX = 0.98;
/** Lead time when no purchase order has both an order date and an ETA. PO #8: Sep 4 → Oct 5. */
export const DEFAULT_LEAD_TIME_DAYS = 31;
/** Less than one unit a year is no demand to plan for. */
const MIN_DEMAND_PER_DAY = 1 / DAYS_PER_YEAR;
/** "Order soon" when the order-by date is this close. */
const ORDER_SOON_DAYS = 14;

// --- Settings: only what the data cannot know. ------------------------------------------

export const RESTOCK_SETTINGS_KEY = "restock_settings";

export const restockSettingsSchema = z.object({
  /** Conversations whose chats and orders are not real demand — e.g. the owner testing the bot. */
  excludeConversationIds: z.array(z.string().trim().min(1)).max(100),
  /** Force a lead time; null = learn it from purchase orders (order date → ETA). */
  leadTimeDays: z.number().int().min(1).max(180).nullable(),
});

export type RestockSettings = z.infer<typeof restockSettingsSchema>;

export const DEFAULT_RESTOCK_SETTINGS: RestockSettings = {
  excludeConversationIds: [],
  leadTimeDays: null,
};

/** Stored JSON → settings, field by field, so one bad value can't blank the plan. */
export function parseRestockSettings(json: unknown): RestockSettings {
  const stored = typeof json === "object" && json !== null ? (json as Record<string, unknown>) : {};
  const settings: Record<string, unknown> = { ...DEFAULT_RESTOCK_SETTINGS };
  for (const [key, fieldSchema] of Object.entries(restockSettingsSchema.shape)) {
    const parsed = fieldSchema.safeParse(stored[key]);
    if (parsed.success) settings[key] = parsed.data;
  }
  return settings as RestockSettings;
}

// --- Demand ----------------------------------------------------------------------------

/** What the shop is doing right now, gathered by restock.ts. */
export type DemandSignals = {
  /** New chats, recency-weighted: Σ weight over chats, and Σ weight over the days observed. */
  chatsWeighted: number;
  chatDaysWeighted: number;
  /** Actual ad spend per day, latest days. */
  adSpendUsdPerDay: number;
  /** Learned from history: chats per $ on ad days (null if ads never ran) and chats/day with ads off. */
  chatsPerUsd: number | null;
  baselineChatsPerDay: number;
  /** Typical daily spend on ad days — the "switch ads on" scenario. */
  usualAdSpendUsdPerDay: number | null;
  /** Buying share: long-run history (the prior) and chats/sales in the recent window. */
  historyUnits: number;
  historyChats: number;
  recentUnits: number;
  recentChats: number;
};

export type Estimate = { mean: number; variance: number };

export type WhatIf = { adSpendUsdPerDay?: number; chatsPerDay?: number };

export type ChatRate = Estimate & { source: "chats" | "ad spend" | "what-if" };

/** Chats per day, from ad spend alone. */
export function chatsFromSpend(signals: DemandSignals, usdPerDay: number): number | null {
  if (signals.chatsPerUsd == null) return null;
  return signals.baselineChatsPerDay + signals.chatsPerUsd * usdPerDay;
}

/**
 * New chats per day expected over the coming weeks: the higher of what recent chats show
 * and what the last few days' ad spend buys. The spend reading jumps the day ads start;
 * the chat reading fades over days after they stop, so a weekend pause doesn't flip the plan.
 */
export function chatRate(signals: DemandSignals, whatIf: WhatIf = {}): ChatRate {
  if (whatIf.chatsPerDay != null) {
    return { mean: whatIf.chatsPerDay, variance: (SPEND_SIGNAL_CV * whatIf.chatsPerDay) ** 2, source: "what-if" };
  }
  if (whatIf.adSpendUsdPerDay != null) {
    const mean = chatsFromSpend(signals, whatIf.adSpendUsdPerDay) ?? signals.baselineChatsPerDay;
    return { mean, variance: (SPEND_SIGNAL_CV * mean) ** 2, source: "what-if" };
  }
  // Gamma posterior on the observed rate (Jeffreys-style 0.5 so zero chats isn't certainty of zero).
  const shape = signals.chatsWeighted + 0.5;
  const observed = {
    mean: shape / signals.chatDaysWeighted,
    variance: shape / signals.chatDaysWeighted ** 2,
  };
  const spend = chatsFromSpend(signals, signals.adSpendUsdPerDay);
  if (spend != null && spend > observed.mean) {
    return { mean: spend, variance: (SPEND_SIGNAL_CV * spend) ** 2, source: "ad spend" };
  }
  return { ...observed, source: "chats" };
}

/** Share of new chats that end in a purchase: history as a weak prior, updated by the recent window. */
export function buyingShare(signals: DemandSignals): Estimate & { historyShare: number } {
  const historyShare =
    signals.historyChats > 0 ? Math.min(1, signals.historyUnits / signals.historyChats) : FALLBACK_CONVERSION;
  const alpha = historyShare * CONVERSION_PRIOR_CHATS + signals.recentUnits;
  const beta = (1 - historyShare) * CONVERSION_PRIOR_CHATS + Math.max(0, signals.recentChats - signals.recentUnits);
  const n = alpha + beta;
  return { mean: alpha / n, variance: (alpha * beta) / (n * n * (n + 1)), historyShare };
}

/** Product of two independent estimates (rate × share), scaled. */
export function multiply(a: Estimate, b: Estimate, scale = 1): Estimate {
  return {
    mean: scale * a.mean * b.mean,
    variance: scale * scale * (a.mean ** 2 * b.variance + b.mean ** 2 * a.variance + a.variance * b.variance),
  };
}

/**
 * Units per day from an item's own orders alone (used for items outside the chat-driven
 * pool, e.g. out of stock with nothing ordered). null = nobody has asked for it lately.
 */
export function directDemand(units: number, days: number): Estimate | null {
  if (units <= 0) return null;
  return { mean: (units + 0.5) / days, variance: (units + 0.5) / days ** 2 };
}

// --- Plan --------------------------------------------------------------------------------

export const CHINA_HOLIDAYS: { name: string; from: string; to: string }[] = [
  { name: "China's National Day week", from: "2026-10-01", to: "2026-10-08" },
  // Lunar New Year 2027 falls on Feb 6; factories wind down ~2 weeks before and restart ~2 weeks after.
  { name: "Chinese New Year", from: "2027-01-23", to: "2027-02-21" },
  { name: "China's National Day week", from: "2027-10-01", to: "2027-10-08" },
  // Lunar New Year 2028 falls on Jan 26. Extend this list before it runs out.
  { name: "Chinese New Year", from: "2028-01-12", to: "2028-02-10" },
];

export type InboundBatch = { poNumber: number; quantity: number; expectedAt: Date | null };

export type RestockInput = {
  sku: string;
  onHand: number;
  inbound: InboundBatch[];
  /** Units per day; null when there is no demand signal at all. */
  demand: Estimate | null;
  /** Latest landed cost of one unit (goods + shipping + fees), if a batch was ever recorded. */
  landedUnitCostGel: number | null;
  /** What one sale brings in, for the margin a stockout loses. */
  salePriceGel: number | null;
  /**
   * Size and buffer on another item's costs instead — an offer-only part (the gift card) is
   * ordered with the camera it ships with, so it follows the camera's economics.
   */
  economicsOf?: { landedUnitCostGel: number | null; salePriceGel: number | null };
};

export type RestockStatus = "stockout_risk" | "order_now" | "order_soon" | "ok" | "no_demand";

export type RestockLine = {
  sku: string;
  onHand: number;
  onOrder: number;
  /** onHand + onOrder: what the reorder point is compared against. */
  position: number;
  /** Expected sales per month, with a likely range (10th–90th percentile of the pace). */
  pacePerMonth: number;
  paceLowPerMonth: number;
  paceHighPerMonth: number;
  daysOfCover: number | null;
  runsOutOn: Date | null;
  /** The shelf empties this many days before the next inbound batch lands. */
  gapBeforeNextArrival: { poNumber: number; days: number } | null;
  /** Today's reorder point: order when shelf + on the way falls to this. Moves with demand. */
  reorderPoint: number;
  /** Chance of not running out before a new order lands, weighed against cash tied up. */
  serviceLevel: number;
  orderBy: Date | null;
  suggestedQty: number;
  arrivesAround: Date | null;
  /** Even ordering today, the shelf is empty for about this many days. */
  unavoidableGapDays: number;
  landedUnitCostGel: number | null;
  cashNeededGel: number | null;
  status: RestockStatus;
  warnings: string[];
};

export function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * DAY_MS);
}

function daysBetween(from: Date, to: Date): number {
  return (to.getTime() - from.getTime()) / DAY_MS;
}

function isoDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/** Inverse of the standard normal CDF (Acklam's rational approximation, |error| < 1.2e-9). */
export function inverseNormal(p: number): number {
  if (p <= 0 || p >= 1) throw new Error("inverseNormal needs 0 < p < 1");
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const low = 0.02425;
  if (p < low) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > 1 - low) return -inverseNormal(1 - p);
  const q = p - 0.5;
  const r = q * q;
  return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

/** Units sold during the lead time: Poisson randomness plus pace error until it is noticed. */
function leadTimeDemand(demand: Estimate, leadTimeDays: number): { mean: number; sd: number } {
  const mean = demand.mean * leadTimeDays;
  const errorWindow = Math.min(leadTimeDays, REACTION_DAYS);
  return { mean, sd: Math.sqrt(mean + errorWindow ** 2 * demand.variance) };
}

function holidayWarnings(from: Date, to: Date, now: Date, leadTimeDays: number): string[] {
  const warnings: string[] = [];
  for (const holiday of CHINA_HOLIDAYS) {
    const start = new Date(`${holiday.from}T00:00:00Z`);
    const end = new Date(`${holiday.to}T23:59:59Z`);
    if (from > end || to < start) continue;
    // An order placed mid-holiday only waits out the rest of it.
    const days = Math.max(1, Math.round(daysBetween(from > start ? from : start, end)));
    if (from >= start) {
      warnings.push(`${holiday.name} runs until ${holiday.to} — the supplier ships after it, so allow up to ${days} extra days.`);
      continue;
    }
    // To land before the shutdown the order has to go a full lead time before it starts.
    const landBefore = addDays(start, -leadTimeDays);
    warnings.push(
      landBefore > now
        ? `${holiday.name} (${holiday.from} – ${holiday.to}) falls inside this order's transit. Order by ${isoDay(landBefore)} to land before it, or allow up to ${days} extra days.`
        : `${holiday.name} (${holiday.from} – ${holiday.to}) falls inside this order's transit — allow up to ${days} extra days, or make this batch bigger so it lasts past ${holiday.to}.`,
    );
  }
  return warnings;
}

/**
 * Order size and buffer from money rather than rules of thumb:
 * - quantity = economic order quantity, √(2 × yearly units × cost per order ÷ yearly cost of
 *   holding one unit) — bigger orders save order fees, smaller ones free cash;
 * - service level = 1 − holding cost of a cycle ÷ (that + margin lost if a year's demand
 *   went unserved), so a high-margin product earns a thicker buffer.
 */
export function economics(demandPerDay: number, landedUnitCostGel: number | null, salePriceGel: number | null) {
  const yearly = demandPerDay * DAYS_PER_YEAR;
  if (landedUnitCostGel == null || landedUnitCostGel <= 0) {
    // No cost on record: a month of sales, and a middling buffer.
    return { orderQty: Math.max(1, Math.ceil(demandPerDay * DAYS_PER_MONTH)), serviceLevel: 0.9 };
  }
  const holdingPerYear = landedUnitCostGel * CASH_COST_PER_MONTH * 12;
  const orderQty = Math.max(1, Math.round(Math.sqrt((2 * yearly * ORDER_COST_GEL) / holdingPerYear)));
  const margin = salePriceGel != null ? salePriceGel - landedUnitCostGel - PER_SALE_COSTS_GEL : 0;
  const holdingPerCycle = holdingPerYear * orderQty;
  const raw = margin > 0 ? 1 - holdingPerCycle / (holdingPerCycle + margin * yearly) : SERVICE_MIN;
  return { orderQty, serviceLevel: Math.min(SERVICE_MAX, Math.max(SERVICE_MIN, raw)) };
}

export function planRestock(input: RestockInput, leadTimeDays: number, now: Date): RestockLine {
  const onOrder = input.inbound.reduce((sum, batch) => sum + batch.quantity, 0);
  // A negative shelf (oversold) still owes those units to customers: it lowers the position.
  const position = input.onHand + onOrder;
  const base = {
    sku: input.sku,
    onHand: input.onHand,
    onOrder,
    position,
    landedUnitCostGel: input.landedUnitCostGel,
  };

  const perDay = input.demand?.mean ?? 0;
  if (input.demand == null || perDay < MIN_DEMAND_PER_DAY) {
    return {
      ...base,
      pacePerMonth: round1(perDay * DAYS_PER_MONTH),
      paceLowPerMonth: 0,
      paceHighPerMonth: round1(perDay * DAYS_PER_MONTH),
      daysOfCover: null,
      runsOutOn: null,
      gapBeforeNextArrival: null,
      reorderPoint: 0,
      serviceLevel: 0,
      orderBy: null,
      suggestedQty: 0,
      arrivesAround: null,
      unavoidableGapDays: 0,
      cashNeededGel: null,
      status: "no_demand",
      warnings: [],
    };
  }

  const sd = Math.sqrt(input.demand.variance);
  // 10th–90th percentile of the pace.
  const spread = 1.2816 * sd;
  const daysOfCover = Math.max(0, position) / perDay;
  const runsOutOn = addDays(now, daysOfCover);

  // The earliest batch still travelling. One with no ETA is assumed a full lead time out.
  const nextBatch = [...input.inbound]
    .map((batch) => ({ ...batch, arrives: batch.expectedAt ?? addDays(now, leadTimeDays) }))
    .sort((a, b) => a.arrives.getTime() - b.arrives.getTime())[0];
  let gapBeforeNextArrival: RestockLine["gapBeforeNextArrival"] = null;
  if (nextBatch) {
    const shelfDays = Math.max(0, input.onHand) / perDay;
    const untilArrival = daysBetween(now, nextBatch.arrives);
    if (untilArrival - shelfDays >= 1) {
      gapBeforeNextArrival = { poNumber: nextBatch.poNumber, days: Math.round(untilArrival - shelfDays) };
    }
  }

  const lead = leadTimeDemand(input.demand, leadTimeDays);
  const costs = input.economicsOf ?? input;
  const { orderQty, serviceLevel } = economics(perDay, costs.landedUnitCostGel, costs.salePriceGel);
  const reorderPoint = Math.ceil(lead.mean + inverseNormal(serviceLevel) * lead.sd);

  let orderBy: Date;
  let suggestedQty: number;
  if (position <= reorderPoint) {
    orderBy = now;
    // Bring the position back above the reorder point, plus one economic order on top.
    suggestedQty = orderQty + (reorderPoint - position);
  } else {
    orderBy = addDays(now, (position - reorderPoint) / perDay);
    suggestedQty = orderQty;
  }
  const arrivesAround = addDays(orderBy, leadTimeDays);
  // Ordering today still lands after the position runs out: a gap no order can close.
  const unavoidableGapDays = Math.max(0, Math.round(leadTimeDays - daysOfCover));
  const daysUntilOrder = daysBetween(now, orderBy);

  let status: RestockStatus;
  if (unavoidableGapDays >= 1) status = "stockout_risk";
  else if (daysUntilOrder <= 0) status = "order_now";
  else if (daysUntilOrder <= ORDER_SOON_DAYS) status = "order_soon";
  else status = "ok";

  const warnings = holidayWarnings(orderBy, arrivesAround, now, leadTimeDays);
  if (gapBeforeNextArrival) {
    warnings.push(
      `At this pace the shelf empties about ${gapBeforeNextArrival.days} days before PO #${gapBeforeNextArrival.poNumber} lands.`,
    );
  }

  return {
    ...base,
    pacePerMonth: round1(perDay * DAYS_PER_MONTH),
    paceLowPerMonth: round1(Math.max(0, perDay - spread) * DAYS_PER_MONTH),
    paceHighPerMonth: round1((perDay + spread) * DAYS_PER_MONTH),
    daysOfCover: Math.round(daysOfCover),
    runsOutOn,
    gapBeforeNextArrival,
    reorderPoint,
    serviceLevel: Math.round(serviceLevel * 1000) / 1000,
    orderBy,
    suggestedQty,
    arrivesAround,
    unavoidableGapDays,
    cashNeededGel:
      input.landedUnitCostGel != null ? Math.round(suggestedQty * input.landedUnitCostGel * 100) / 100 : null,
    status,
    warnings,
  };
}

/**
 * The most daily ad spend the current position can carry: at this spend the reorder point
 * equals what you hold, so an order placed today still lands before the shelf is empty.
 * Spend more and a gap opens unless the order goes in first. null = no chats-per-$ learned yet.
 */
export function supportedAdSpend(
  position: number,
  leadTimeDays: number,
  demandAtSpend: (usdPerDay: number) => Estimate,
  economicsInput: { landedUnitCostGel: number | null; salePriceGel: number | null },
): number {
  const fits = (usd: number) => {
    const demand = demandAtSpend(usd);
    if (demand.mean < MIN_DEMAND_PER_DAY) return true;
    const lead = leadTimeDemand(demand, leadTimeDays);
    const { serviceLevel } = economics(demand.mean, economicsInput.landedUnitCostGel, economicsInput.salePriceGel);
    return lead.mean + inverseNormal(serviceLevel) * lead.sd <= position;
  };
  if (!fits(0)) return 0;
  let low = 0;
  let high = 100;
  if (fits(high)) return high;
  for (let i = 0; i < 40; i++) {
    const mid = (low + high) / 2;
    if (fits(mid)) low = mid;
    else high = mid;
  }
  return Math.round(low * 10) / 10;
}

/** Most urgent first — the order the plan is shown and read in. */
export const STATUS_RANK: Record<RestockStatus, number> = {
  stockout_risk: 0,
  order_now: 1,
  order_soon: 2,
  ok: 3,
  no_demand: 4,
};
