import { prisma } from "@/lib/db";
import { isBundleKind, loadBundleContents, snapshotOf } from "@/lib/sales/bundles";
import {
  AD_DAY_MIN_USD,
  AD_HISTORY_HALF_LIFE_DAYS,
  CHAT_HALF_LIFE_DAYS,
  CHAT_LOOKBACK_DAYS,
  CONVERSION_WINDOW_DAYS,
  DEFAULT_LEAD_TIME_DAYS,
  RESTOCK_SETTINGS_KEY,
  SPEND_LOOKBACK_DAYS,
  STATUS_RANK,
  addDays,
  buyingShare,
  chatRate,
  directDemand,
  multiply,
  parseRestockSettings,
  planRestock,
  supportedAdSpend,
  type DemandSignals,
  type Estimate,
  type RestockLine,
  type RestockSettings,
  type WhatIf,
} from "./restockPlan";

/**
 * The restock plan, read from the live database: shelf counts, batches still travelling,
 * new chats, ad spend, what customers committed to, and the latest landed cost per unit.
 * The maths lives in restockPlan.ts; this file only gathers its inputs.
 *
 * Every query is bounded by `now`, so the plan can be replayed as of a past date.
 * Read-only: placing the order stays a human step (a new purchase order).
 */

/** Statuses that are real demand: pending/delivered hold stock, lost is a customer the shop had nothing for. */
const DEMAND_STATUSES = ["pending", "delivered", "lost"];
/** Batches that are paid for and on their way. A draft is not an order yet. */
const INBOUND_STATUSES = ["ordered", "shipped"];
/** Chats are bucketed by Tbilisi calendar day to line up with Meta's daily ad spend. */
const TBILISI_OFFSET_MS = 4 * 3_600_000;
const DAY_MS = 86_400_000;
/** Recent-sales window that decides which products are "live" and how chats split between them. */
const LIVE_WINDOW_DAYS = 90;
const SHARE_WINDOW_DAYS = 365;

export type RestockPlanLine = RestockLine & {
  productId: string;
  name: string;
  nameKa: string | null;
  isActive: boolean;
  /** Active offers this item goes out in — why an inactive item (the gift card) still needs restocking. */
  inOffers: string[];
  /** Offer-only parts are planned with, and ordered alongside, the item they ship with. */
  orderWith: string | null;
  /** Most daily ad spend this stock carries until a new order could land (chat-driven items only). */
  supportedAdSpendUsdPerDay: number | null;
};

export type OfferUnitEconomics = {
  sku: string;
  name: string;
  salePriceGel: number;
  /** Landed cost of everything inside one offer — what one sale must put back for restocking. */
  restockReserveGel: number | null;
  /** Price minus that reserve; delivery, ads and storage still come out of it. */
  grossMarginGel: number | null;
};

export type RestockSignalsSummary = {
  chatsPerDay: number;
  chatSource: "chats" | "ad spend" | "what-if";
  adSpendUsdPerDay: number;
  chatsPerUsd: number | null;
  baselineChatsPerDay: number;
  usualAdSpendUsdPerDay: number | null;
  /** Share of chats that buy, now (history nudged by recent evidence) and in history alone. */
  buyingSharePct: number;
  historySharePct: number;
  recentChats: number;
  recentUnits: number;
};

export type LaunchScenario = {
  adSpendUsdPerDay: number;
  chatsPerDay: number;
  lines: {
    sku: string;
    status: RestockLine["status"];
    pacePerMonth: number;
    orderBy: Date | null;
    suggestedQty: number;
    cashNeededGel: number | null;
    unavoidableGapDays: number;
  }[];
};

export type RestockPlan = {
  generatedAt: Date;
  settings: RestockSettings;
  leadTimeDays: number;
  leadTimeSource: "setting" | "purchase orders" | "default";
  signals: RestockSignalsSummary;
  whatIf: WhatIf | null;
  lines: RestockPlanLine[];
  /** While ads are (nearly) off: what to order the day they go back on at the usual spend. */
  launch: LaunchScenario | null;
  offers: OfferUnitEconomics[];
  /** Cash for every line that should be ordered now or within two weeks. */
  cashNeededSoonGel: number;
};

export async function getRestockSettings(): Promise<RestockSettings> {
  const row = await prisma.appSetting.findUnique({ where: { key: RESTOCK_SETTINGS_KEY } });
  return parseRestockSettings(row?.value);
}

export async function saveRestockSettings(settings: RestockSettings): Promise<void> {
  await prisma.appSetting.upsert({
    where: { key: RESTOCK_SETTINGS_KEY },
    create: { key: RESTOCK_SETTINGS_KEY, value: settings },
    update: { value: settings },
  });
}

function tbilisiDay(date: Date): string {
  return new Date(date.getTime() + TBILISI_OFFSET_MS).toISOString().slice(0, 10);
}

function round(value: number, dp: number): number {
  const f = 10 ** dp;
  return Math.round(value * f) / f;
}

/**
 * @param whatIf plan as if ads ran at this daily spend, or chats came in at this rate
 *   (nothing is saved) — "what if I spend $5 a day?"
 * @param settings plan under these settings instead of the stored ones.
 */
export async function getRestockPlan(
  opts: { now?: Date; whatIf?: WhatIf; settings?: RestockSettings } = {},
): Promise<RestockPlan> {
  const now = opts.now ?? new Date();
  const settings = opts.settings ?? (await getRestockSettings());
  const excluded = settings.excludeConversationIds;
  const notExcluded = { OR: [{ conversationId: null }, { conversationId: { notIn: excluded } }] };

  const [products, inboundLines, orders, chatFirsts, spendByDate, movements, leadPos, costLines] = await Promise.all([
    prisma.product.findMany({
      where: { archivedAt: null, createdAt: { lt: now } },
      select: {
        id: true,
        sku: true,
        name: true,
        nameKa: true,
        kind: true,
        isActive: true,
        stockQty: true,
        salePriceGel: true,
        partOfBundles: {
          select: {
            quantity: true,
            bundle: { select: { id: true, sku: true, isActive: true, archivedAt: true, salePriceGel: true } },
          },
        },
      },
    }),
    prisma.purchaseOrderItem.findMany({
      where: { purchaseOrder: { status: { in: INBOUND_STATUSES } } },
      select: { productId: true, quantity: true, purchaseOrder: { select: { poNumber: true, expectedAt: true } } },
    }),
    prisma.order.findMany({
      where: { createdAt: { lt: now }, status: { in: DEMAND_STATUSES }, ...notExcluded },
      select: { createdAt: true, items: { select: { productId: true, quantity: true, bundleContents: true } } },
    }),
    // A chat "starts" at the customer's first message.
    prisma.message.groupBy({
      by: ["conversationId"],
      where: { senderType: "customer", createdTime: { lt: now }, conversationId: { notIn: excluded } },
      _min: { createdTime: true },
    }),
    prisma.adInsightDaily.groupBy({ by: ["date"], where: { date: { lt: now } }, _sum: { spend: true } }),
    prisma.stockMovement.findMany({
      where: { createdAt: { lt: now } },
      orderBy: { createdAt: "asc" },
      select: { productId: true, balanceAfter: true, createdAt: true },
    }),
    prisma.purchaseOrder.findMany({
      where: { status: { not: "cancelled" }, orderedAt: { not: null, lt: now }, expectedAt: { not: null } },
      orderBy: { orderedAt: "desc" },
      take: 3,
      select: { orderedAt: true, expectedAt: true },
    }),
    // Newest batch first, so the first line seen per product is its current landed cost.
    prisma.purchaseOrderItem.findMany({
      where: { purchaseOrder: { status: { not: "cancelled" } } },
      orderBy: [{ purchaseOrder: { orderedAt: { sort: "desc", nulls: "last" } } }, { purchaseOrder: { createdAt: "desc" } }],
      select: { productId: true, landedUnitCostGel: true },
    }),
  ]);

  // --- Lead time -------------------------------------------------------------------------
  const learnedLeads = leadPos
    .map((po) => (po.expectedAt!.getTime() - po.orderedAt!.getTime()) / DAY_MS)
    .filter((days) => days >= 1);
  const leadTimeSource: RestockPlan["leadTimeSource"] =
    settings.leadTimeDays != null ? "setting" : learnedLeads.length > 0 ? "purchase orders" : "default";
  const leadTimeDays =
    settings.leadTimeDays ??
    (learnedLeads.length > 0
      ? Math.round(learnedLeads.reduce((s, d) => s + d, 0) / learnedLeads.length)
      : DEFAULT_LEAD_TIME_DAYS);

  // --- Products, offers, physical units per order ----------------------------------------
  const byId = new Map(products.map((p) => [p.id, p]));
  const bundles = products.filter((p) => isBundleKind(p.kind));
  const currentContents = await loadBundleContents(prisma, bundles.map((b) => b.id));
  const physicalUnits = (items: (typeof orders)[number]["items"]) => {
    const units = new Map<string, number>();
    const add = (id: string, n: number) => units.set(id, (units.get(id) ?? 0) + n);
    for (const item of items) {
      if (!isBundleKind(byId.get(item.productId)?.kind)) {
        add(item.productId, item.quantity);
        continue;
      }
      // An offer counts against each thing inside it, as it was actually sold.
      const parts = snapshotOf(item.bundleContents) ?? currentContents.get(item.productId) ?? [];
      for (const part of parts) add(part.productId, item.quantity * part.quantity);
    }
    return units;
  };
  const orderUnits = orders.map((order) => ({ at: order.createdAt, units: physicalUnits(order.items) }));
  const totalUnits = (units: Map<string, number>) => [...units.values()].reduce((s, n) => s + n, 0);

  const inboundById = new Map<string, { poNumber: number; quantity: number; expectedAt: Date | null }[]>();
  for (const line of inboundLines) {
    const list = inboundById.get(line.productId) ?? [];
    list.push({ poNumber: line.purchaseOrder.poNumber, quantity: line.quantity, expectedAt: line.purchaseOrder.expectedAt });
    inboundById.set(line.productId, list);
  }
  const positionOf = (id: string) =>
    (byId.get(id)?.stockQty ?? 0) + (inboundById.get(id) ?? []).reduce((s, b) => s + b.quantity, 0);

  const costById = new Map<string, number>();
  for (const line of costLines) {
    if (!costById.has(line.productId)) costById.set(line.productId, Number(line.landedUnitCostGel));
  }

  const unitsSince = (id: string, days: number) => {
    const since = addDays(now, -days);
    return orderUnits.filter((o) => o.at >= since).reduce((s, o) => s + (o.units.get(id) ?? 0), 0);
  };

  // "Main" items are sold on their own; offer-only parts ride along with one of them.
  const mainItems = products.filter((p) => !isBundleKind(p.kind) && p.isActive);
  const mainIds = new Set(mainItems.map((p) => p.id));

  // --- In stock? (the ledger only exists from its first movement; before that, assume yes) ---
  const timeline = new Map<string, { at: Date; balance: number }[]>();
  for (const m of movements) {
    if (!mainIds.has(m.productId)) continue;
    const list = timeline.get(m.productId) ?? [];
    list.push({ at: m.createdAt, balance: m.balanceAfter });
    timeline.set(m.productId, list);
  }
  const ledgerStart = movements[0]?.createdAt ?? now;
  const anythingInStockAt = (t: Date) => {
    if (t < ledgerStart) return true;
    for (const list of timeline.values()) {
      let balance = 0;
      for (const entry of list) {
        if (entry.at > t) break;
        balance = entry.balance;
      }
      if (balance > 0) return true;
    }
    return false;
  };

  // --- Chats ------------------------------------------------------------------------------
  const chatTimes = chatFirsts.map((row) => row._min.createdTime).filter((t): t is Date => t != null);
  let chatsWeighted = 0;
  const lookbackStart = addDays(now, -CHAT_LOOKBACK_DAYS);
  const chatsPerDay = new Map<string, number>();
  for (const t of chatTimes) {
    const day = tbilisiDay(t);
    chatsPerDay.set(day, (chatsPerDay.get(day) ?? 0) + 1);
    if (t >= lookbackStart) chatsWeighted += 0.5 ** ((now.getTime() - t.getTime()) / DAY_MS / CHAT_HALF_LIFE_DAYS);
  }
  // ∫ 0.5^(age/h) over the lookback: the weighted number of days those chats were counted over.
  const chatDaysWeighted =
    (CHAT_HALF_LIFE_DAYS / Math.LN2) * (1 - 0.5 ** (CHAT_LOOKBACK_DAYS / CHAT_HALF_LIFE_DAYS));

  // --- Ad spend: now, and what it has bought in the past ----------------------------------
  const spendPerDay = new Map(spendByDate.map((row) => [row.date.toISOString().slice(0, 10), Number(row._sum.spend ?? 0)]));
  const today = tbilisiDay(now);
  let recentSpend = 0;
  for (let i = 1; i <= SPEND_LOOKBACK_DAYS; i++) recentSpend += spendPerDay.get(tbilisiDay(addDays(now, -i))) ?? 0;
  // Today's figure is partial (and may lag a sync); it only counts when it already beats the average.
  const adSpendUsdPerDay = Math.max(recentSpend / SPEND_LOOKBACK_DAYS, spendPerDay.get(today) ?? 0);

  let weightedChatsOnAdDays = 0;
  let weightedSpendOnAdDays = 0;
  let adDayWeight = 0;
  let offDays = 0;
  let offDayChats = 0;
  const firstSpendDay = [...spendPerDay.keys()].sort()[0];
  if (firstSpendDay) {
    for (let d = new Date(`${firstSpendDay}T00:00:00Z`); d.toISOString().slice(0, 10) < today; d = addDays(d, 1)) {
      const key = d.toISOString().slice(0, 10);
      const spend = spendPerDay.get(key) ?? 0;
      const chats = chatsPerDay.get(key) ?? 0;
      if (spend >= AD_DAY_MIN_USD) {
        const w = 0.5 ** ((now.getTime() - d.getTime()) / DAY_MS / AD_HISTORY_HALF_LIFE_DAYS);
        weightedChatsOnAdDays += w * chats;
        weightedSpendOnAdDays += w * spend;
        adDayWeight += w;
      } else if (spend === 0) {
        offDays += 1;
        offDayChats += chats;
      }
    }
  }

  // --- Share of chats that buy -------------------------------------------------------------
  const firstOrderAt = orderUnits.reduce<Date | null>((min, o) => (min == null || o.at < min ? o.at : min), null);
  const windowStart = addDays(now, -CONVERSION_WINDOW_DAYS);
  let historyUnits = 0;
  let recentUnits = 0;
  for (const o of orderUnits) {
    if (o.at < windowStart) historyUnits += totalUnits(o.units);
    else if (anythingInStockAt(o.at)) recentUnits += totalUnits(o.units);
  }
  let historyChats = 0;
  let recentChats = 0;
  for (const t of chatTimes) {
    if (t >= windowStart) {
      if (anythingInStockAt(t)) recentChats += 1;
    } else if (firstOrderAt != null && t >= firstOrderAt) {
      historyChats += 1;
    }
  }

  const signals: DemandSignals = {
    chatsWeighted,
    chatDaysWeighted,
    adSpendUsdPerDay,
    chatsPerUsd: weightedSpendOnAdDays > 0 ? weightedChatsOnAdDays / weightedSpendOnAdDays : null,
    baselineChatsPerDay: offDays > 0 ? offDayChats / offDays : 0,
    usualAdSpendUsdPerDay: adDayWeight > 0 ? weightedSpendOnAdDays / adDayWeight : null,
    historyUnits,
    historyChats,
    recentUnits,
    recentChats,
  };

  // --- Demand per item ---------------------------------------------------------------------
  // Chats are shop-wide; they split between the main items that are live (stock, an order on
  // the way, or recent sales) by what each has sold over the year.
  const live = mainItems.filter((p) => positionOf(p.id) > 0 || unitsSince(p.id, LIVE_WINDOW_DAYS) > 0);
  const weights = new Map(live.map((p) => [p.id, unitsSince(p.id, SHARE_WINDOW_DAYS) + 1]));
  const weightTotal = [...weights.values()].reduce((s, w) => s + w, 0);
  const share = buyingShare(signals);
  const demandFor = (whatIf: WhatIf = opts.whatIf ?? {}) => {
    const shop = multiply(chatRate(signals, whatIf), share);
    return (id: string): Estimate | null => {
      const w = weights.get(id);
      if (w != null) return { mean: (shop.mean * w) / weightTotal, variance: (shop.variance * w * w) / weightTotal ** 2 };
      return directDemand(unitsSince(id, LIVE_WINDOW_DAYS), LIVE_WINDOW_DAYS);
    };
  };
  const demandNow = demandFor();

  // Offer-only parts follow the live main item they ship with (scaled by the quantities).
  const partner = (p: (typeof products)[number]) => {
    for (const { bundle, quantity } of p.partOfBundles) {
      if (!bundle.isActive || bundle.archivedAt != null) continue;
      for (const part of currentContents.get(bundle.id) ?? []) {
        if (part.productId !== p.id && weights.has(part.productId)) {
          return { mainId: part.productId, ratio: quantity / part.quantity, bundlePrice: Number(bundle.salePriceGel) };
        }
      }
    }
    return null;
  };

  const planItem = (p: (typeof products)[number], demandOf: (id: string) => Estimate | null) => {
    const mate = !p.isActive ? partner(p) : null;
    const mainDemand = mate ? demandOf(mate.mainId) : null;
    const demand = mate
      ? mainDemand && { mean: mainDemand.mean * mate.ratio, variance: mainDemand.variance * mate.ratio ** 2 }
      : demandOf(p.id);
    // A part is bought and buffered on the main item's economics, so both land in the same order.
    const mainProduct = mate ? byId.get(mate.mainId) : undefined;
    return {
      mate,
      line: planRestock(
        {
          sku: p.sku,
          onHand: p.stockQty,
          inbound: inboundById.get(p.id) ?? [],
          demand,
          landedUnitCostGel: costById.get(p.id) ?? null,
          salePriceGel: Number(p.salePriceGel),
          economicsOf: mainProduct
            ? { landedUnitCostGel: costById.get(mainProduct.id) ?? null, salePriceGel: Number(mainProduct.salePriceGel) }
            : undefined,
        },
        leadTimeDays,
        now,
      ),
    };
  };

  // Every physical item the shop still sells — on its own or inside a live offer — plus
  // anything already on order.
  const plannable = products.filter(
    (p) =>
      !isBundleKind(p.kind) &&
      (p.isActive ||
        p.partOfBundles.some(({ bundle }) => bundle.isActive && bundle.archivedAt == null) ||
        inboundById.has(p.id)),
  );

  const lines: RestockPlanLine[] = plannable
    .map((p) => {
      const { mate, line } = planItem(p, demandNow);
      const chatDriven = weights.has(p.id) && signals.chatsPerUsd != null;
      const economicsInput = { landedUnitCostGel: costById.get(p.id) ?? null, salePriceGel: Number(p.salePriceGel) };
      return {
        ...line,
        productId: p.id,
        name: p.name,
        nameKa: p.nameKa,
        isActive: p.isActive,
        inOffers: p.partOfBundles
          .filter(({ bundle }) => bundle.isActive && bundle.archivedAt == null)
          .map(({ bundle }) => bundle.sku),
        orderWith: mate ? (byId.get(mate.mainId)?.sku ?? null) : null,
        supportedAdSpendUsdPerDay: chatDriven
          ? supportedAdSpend(
              line.position,
              leadTimeDays,
              (usd) => demandFor({ adSpendUsdPerDay: usd })(p.id) ?? { mean: 0, variance: 0 },
              economicsInput,
            )
          : null,
      };
    })
    .sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || a.sku.localeCompare(b.sku));

  // --- Ads (nearly) off: what switching them back on at the usual spend means --------------
  let launch: LaunchScenario | null = null;
  const usual = signals.usualAdSpendUsdPerDay;
  if (!opts.whatIf && usual != null && signals.adSpendUsdPerDay < usual / 2) {
    const demandAtUsual = demandFor({ adSpendUsdPerDay: usual });
    launch = {
      adSpendUsdPerDay: round(usual, 2),
      chatsPerDay: round(chatRate(signals, { adSpendUsdPerDay: usual }).mean, 1),
      lines: plannable
        .filter((p) => weights.has(p.id) || partner(p) != null)
        .map((p) => {
          const { line } = planItem(p, demandAtUsual);
          return {
            sku: line.sku,
            status: line.status,
            pacePerMonth: line.pacePerMonth,
            orderBy: line.orderBy,
            suggestedQty: line.suggestedQty,
            cashNeededGel: line.cashNeededGel,
            unavoidableGapDays: line.unavoidableGapDays,
          };
        }),
    };
  }

  const offers: OfferUnitEconomics[] = bundles
    .filter((b) => b.isActive)
    .map((bundle) => {
      const parts = currentContents.get(bundle.id) ?? [];
      const costs = parts.map((part) => {
        const unit = costById.get(part.productId);
        return unit == null ? null : unit * part.quantity;
      });
      const reserve =
        parts.length > 0 && costs.every((c) => c != null) ? costs.reduce<number>((s, c) => s + (c ?? 0), 0) : null;
      const price = Number(bundle.salePriceGel);
      return {
        sku: bundle.sku,
        name: bundle.name,
        salePriceGel: price,
        restockReserveGel: reserve == null ? null : round(reserve, 2),
        grossMarginGel: reserve == null ? null : round(price - reserve, 2),
      };
    });

  const rate = chatRate(signals, opts.whatIf ?? {});
  const cashNeededSoonGel = round(
    lines
      .filter((l) => l.status === "stockout_risk" || l.status === "order_now" || l.status === "order_soon")
      .reduce((sum, l) => sum + (l.cashNeededGel ?? 0), 0),
    2,
  );

  return {
    generatedAt: now,
    settings,
    leadTimeDays,
    leadTimeSource,
    signals: {
      chatsPerDay: round(rate.mean, 2),
      chatSource: rate.source,
      adSpendUsdPerDay: round(adSpendUsdPerDay, 2),
      chatsPerUsd: signals.chatsPerUsd == null ? null : round(signals.chatsPerUsd, 2),
      baselineChatsPerDay: round(signals.baselineChatsPerDay, 2),
      usualAdSpendUsdPerDay: usual == null ? null : round(usual, 2),
      buyingSharePct: round(share.mean * 100, 1),
      historySharePct: round(share.historyShare * 100, 1),
      recentChats,
      recentUnits,
    },
    whatIf: opts.whatIf ?? null,
    lines,
    launch,
    offers,
    cashNeededSoonGel,
  };
}
