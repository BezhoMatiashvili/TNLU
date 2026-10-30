import { cache } from "react";
import { convertDaily, type FxBook } from "@/lib/fx/core";
import {
  formatNativeSpend,
  loadFxBookSafe,
  loadHomeAds,
  perUnit,
  rateCaption,
  rowsInRange,
  summarizeAds,
  windowToDayRange,
  type AdDaily,
} from "./ads";
import { chatsStartedIn, cohortConversion, loadChatStarts } from "./chats";
import { toneDelta, type Polarity, type TileDelta } from "./delta";
import { DASH, formatCount, formatGel, formatPct } from "./format";
import { buildPipeline, currentShipments, loadFulfilmentFeed, type InTransit } from "./fulfilment";
import { HOME_LABELS } from "./labels";
import {
  bookedIn,
  cashIn,
  inWindow,
  isTestConversationFrom,
  loadExclusions,
  loadHomeOrders,
  lostIn,
  orderNotes,
  ordersByConversation,
  sumGel,
  type DashOrder,
} from "./orders";
import { cashDateOf, isBooked } from "./outcome";
import type { ChartBuckets, PeriodKey, ResolvedPeriod } from "./period";
import { lineOf, loadPnl, profitText, type Pnl } from "./pnl";

/**
 * The eight Summary tiles (design S1), each with a tone that knows which way is good.
 *
 * Which window each tile uses (period.ts):
 * - anything built on orders — revenue, orders, profit, cost per sale (BOTH its halves), chat →
 *   order — uses the windows clipped to the tracking start; when the prior window reaches before
 *   tracking began (`priorClipped`) its delta is hidden rather than compared against zero;
 * - ad spend and new chats never touch orders, so they use the raw (`unclipped`) windows;
 * - day-family figures (profit, ad spend, cost per sale) hide their delta on "today" — a partial
 *   day against a whole one isn't a comparison;
 * - money with the courier is a point in time: no delta.
 */

export type KpiKey = "revenue" | "orders" | "profit" | "adSpend" | "costPerSale" | "codInTransit" | "newChats" | "chatToOrder";

export type KpiTileVM = {
  key: KpiKey;
  label: string;
  /** Formatted; "—" when unknown (never a fake 0). */
  value: string;
  raw: number | null;
  delta: TileDelta | null;
  caption: string | null;
  /** Replaces the value with this muted text (e.g. Westore data not flowing yet). */
  emptyState: string | null;
  href: string;
  /** Text for a small badge beside the label, e.g. "დაახლ." on profit. */
  badge: string | null;
  /** Daily (weekly for 90 days) values for a sparkline; null entries are gaps, not zeros. */
  sparkline: (number | null)[] | null;
  sparklineLabel: string | null;
};

export type KpiStripVM = { tiles: KpiTileVM[]; notes: string[] };

export type KpiInput = {
  period: ResolvedPeriod;
  orders: readonly DashOrder[];
  pnl: { current: Pnl; prior: Pnl };
  ads: AdDaily;
  book: FxBook;
  chatStarts: ReadonlyMap<string, Date>;
  isTestConversation: (id: string | null | undefined) => boolean;
  courier: { available: boolean; inTransit: InTransit };
};

function tile(base: Pick<KpiTileVM, "key" | "label" | "value" | "raw" | "href"> & Partial<KpiTileVM>): KpiTileVM {
  return {
    delta: null,
    caption: null,
    emptyState: null,
    badge: null,
    sparkline: null,
    sparklineLabel: null,
    ...base,
  };
}

/** Per chart bucket; buckets before order tracking are gaps for order figures. */
function perBucket(chart: ChartBuckets, value: (b: ChartBuckets["buckets"][number]) => number | null, orderBased: boolean) {
  return chart.buckets.map((b) => (orderBased && b.beforeTracking ? null : value(b)));
}

export function buildKpis(input: KpiInput): KpiStripVM {
  const { period, orders, ads, book } = input;
  const k = HOME_LABELS.kpi;
  const vs = HOME_LABELS.vs[period.key];
  const dayHidden = !period.showDayDelta;
  const delta = (cur: number | null, prior: number | null, polarity: Polarity, hide: boolean) =>
    hide ? null : toneDelta(cur, prior, polarity, vs);

  // --- Revenue (cash): delivered orders dated by their cash date ---
  const revenue = sumGel(cashIn(orders, period.event.current));
  const revenuePrior = sumGel(cashIn(orders, period.event.prior));
  const deliveredCount = cashIn(orders, period.event.current).length;

  // --- Orders: booked (pending or delivered) by creation ---
  const booked = bookedIn(orders, period.event.current);
  const bookedPrior = bookedIn(orders, period.event.prior);
  const lost = lostIn(orders, period.event.current);

  // --- Profit (day family, clipped) ---
  const { current: pnl, prior: pnlPrior } = input.pnl;
  const storageDiffers = lineOf(pnl, "storage").basis !== lineOf(pnlPrior, "storage").basis;
  const profitComparable = !pnl.incomplete && !pnlPrior.incomplete && !storageDiffers;
  const profitCaption = pnl.missingRate
    ? k.profit.noRate
    : pnl.incomplete
      ? k.profit.unknownCost(pnl.unknownCostUnits)
      : pnl.grossMarginPct != null
        ? `${HOME_LABELS.pnl.grossMargin} ${formatPct(pnl.grossMarginPct)}`
        : null;

  // --- Ad spend: ad-only, so the raw days ---
  const scopeKnown = !ads.pageIdMissing;
  const spend = summarizeAds(ads.rows, period.unclipped.day.adDays.current, book, scopeKnown);
  const spendPrior = summarizeAds(ads.rows, period.unclipped.day.adDays.prior, book, scopeKnown);
  const nativeText = formatNativeSpend(spend.tnlu.native);
  const rate = rateCaption(spend.tnlu.quality);
  const spendCaption = !scopeKnown
    ? HOME_LABELS.ads.noPageId
    : spend.tnlu.gel == null
      ? k.adSpend.noRate(nativeText)
      : rate
        ? k.adSpend.caption(nativeText, rate.rate, rate.source)
        : nativeText;

  // --- Cost per sale: spend ÷ booked orders, both over the CLIPPED day window ---
  const costPerSale = perUnit(
    summarizeAds(ads.rows, period.day.adDays.current, book, scopeKnown).tnlu.gel,
    bookedIn(orders, period.day.current).length,
  );
  const costPerSalePrior = perUnit(
    summarizeAds(ads.rows, period.day.adDays.prior, book, scopeKnown).tnlu.gel,
    bookedIn(orders, period.day.prior).length,
  );

  // --- New chats (raw window) and chat → order (clipped, each cohort as of its own end) ---
  const chats = chatsStartedIn(input.chatStarts, period.unclipped.event.current, input.isTestConversation);
  const chatsPrior = chatsStartedIn(input.chatStarts, period.unclipped.event.prior, input.isTestConversation);
  const byConv = ordersByConversation(orders);
  const cohortOf = (window: ResolvedPeriod["event"]["current"]) =>
    cohortConversion(
      chatsStartedIn(input.chatStarts, window, input.isTestConversation).map((c) => c.id),
      input.chatStarts,
      byConv,
      window.lt,
    );
  const cohort = cohortOf(period.event.current);
  const cohortPrior = cohortOf(period.event.prior);
  const rateOf = (c: { chats: number; converted: number }) => (c.chats > 0 ? c.converted / c.chats : null);

  // --- Sparklines over the chart's buckets ---
  const chart = period.chart;
  const tnluRows = ads.rows.filter((r) => r.scope === "tnlu");
  const sparkRevenue = perBucket(
    chart,
    (b) => sumGel(orders.filter((o) => o.outcome === "delivered" && inWindow(cashDateOf(o).at, b))),
    true,
  );
  const sparkOrders = perBucket(chart, (b) => orders.filter((o) => isBooked(o.outcome) && inWindow(o.createdAt, b)).length, true);
  const sparkSpend = perBucket(
    chart,
    (b) =>
      scopeKnown
        ? convertDaily(
            rowsInRange(tnluRows, windowToDayRange(b)).map((r) => ({ day: r.day, currency: r.currency, amount: r.spend })),
            book,
          ).gel
        : null,
    false,
  );
  const sparkChats = perBucket(chart, (b) => chatsStartedIn(input.chatStarts, b, input.isTestConversation).length, false);

  const tiles: KpiTileVM[] = [
    tile({
      key: "revenue",
      label: k.revenue.label,
      value: formatGel(revenue),
      raw: revenue,
      delta: delta(revenue, revenuePrior, "up-good", period.priorClipped),
      caption: k.revenue.caption(deliveredCount),
      href: "#profit",
      sparkline: sparkRevenue,
      sparklineLabel: HOME_LABELS.chart.sparkline(k.revenue.label),
    }),
    tile({
      key: "orders",
      label: k.orders.label,
      value: formatCount(booked.length),
      raw: booked.length,
      delta: delta(booked.length, bookedPrior.length, "up-good", period.priorClipped),
      caption: k.orders.caption(formatGel(sumGel(booked)), lost.length),
      href: "/orders",
      sparkline: sparkOrders,
      sparklineLabel: HOME_LABELS.chart.sparkline(k.orders.label),
    }),
    tile({
      key: "profit",
      label: k.profit.label,
      value: profitText(pnl),
      raw: pnl.profitGel,
      delta: delta(pnl.profitGel, pnlPrior.profitGel, "up-good", dayHidden || period.priorClipped || !profitComparable),
      caption: profitCaption,
      badge: pnl.incomplete ? HOME_LABELS.common.incomplete : HOME_LABELS.common.estimateBadge,
      href: "#profit",
    }),
    tile({
      key: "adSpend",
      label: k.adSpend.label,
      value: scopeKnown ? formatGel(spend.tnlu.gel) : DASH,
      raw: spend.tnlu.gel,
      delta: delta(spend.tnlu.gel, spendPrior.tnlu.gel, "neutral", dayHidden),
      caption: spendCaption,
      href: scopeKnown && spend.tnlu.gel == null ? "/settings#fx" : "#ads",
      sparkline: scopeKnown ? sparkSpend : null,
      sparklineLabel: scopeKnown ? HOME_LABELS.chart.sparkline(k.adSpend.label) : null,
    }),
    tile({
      key: "costPerSale",
      label: k.costPerSale.label,
      value: formatGel(costPerSale),
      raw: costPerSale,
      delta: delta(costPerSale, costPerSalePrior, "up-bad", dayHidden || period.priorClipped),
      caption: k.costPerSale.caption,
      href: "#ads",
    }),
    input.courier.available
      ? tile({
          key: "codInTransit",
          label: k.codInTransit.label,
          value: formatGel(input.courier.inTransit.gel),
          raw: input.courier.inTransit.gel,
          caption:
            input.courier.inTransit.parcels > 0
              ? k.codInTransit.caption(input.courier.inTransit.parcels, input.courier.inTransit.oldestDays ?? 0)
              : null,
          href: "#delivery",
        })
      : tile({
          key: "codInTransit",
          label: k.codInTransit.label,
          value: DASH,
          raw: null,
          emptyState: k.codInTransit.unavailable,
          href: "#delivery",
        }),
    tile({
      key: "newChats",
      label: k.newChats.label,
      value: formatCount(chats.length),
      raw: chats.length,
      delta: delta(chats.length, chatsPrior.length, "up-good", false),
      caption: scopeKnown ? k.newChats.caption(spend.tnlu.metaChats) : null,
      href: "/conversations",
      sparkline: sparkChats,
      sparklineLabel: HOME_LABELS.chart.sparkline(k.newChats.label),
    }),
    tile({
      key: "chatToOrder",
      label: k.chatToOrder.label,
      value: formatPct(rateOf(cohort)),
      raw: rateOf(cohort),
      delta: delta(rateOf(cohort), rateOf(cohortPrior), "up-good", period.priorClipped),
      caption: k.chatToOrder.caption(cohort.converted, cohort.chats),
      href: "#ads",
    }),
  ];

  const notes = orderNotes(orders, period);
  if (period.priorClipped) notes.push(HOME_LABELS.notes.priorHidden);
  if (dayHidden) notes.push(HOME_LABELS.notes.dayDeltaHidden);
  return { tiles, notes };
}

/** The Summary strip: tiles plus its footnotes. Serializable. */
export const loadKpiStrip = cache(async (periodKey: PeriodKey): Promise<KpiStripVM> => {
  const { getPeriod } = await import("./request");
  const [period, orders, current, prior, ads, fx, starts, exclusions, feed] = await Promise.all([
    getPeriod(periodKey),
    loadHomeOrders(),
    loadPnl(periodKey, "current"),
    loadPnl(periodKey, "prior"),
    loadHomeAds(),
    loadFxBookSafe(),
    loadChatStarts(),
    loadExclusions(),
    loadFulfilmentFeed(),
  ]);
  const pipeline = buildPipeline(orders, currentShipments(feed.shipments), period.now, feed.available);
  return buildKpis({
    period,
    orders,
    pnl: { current, prior },
    ads,
    book: fx.book,
    chatStarts: starts.starts,
    isTestConversation: isTestConversationFrom(exclusions),
    courier: { available: feed.available, inTransit: pipeline.inTransit },
  });
});

/** The eight tiles alone (design §3.2's signature). */
export const loadKpis = cache(async (periodKey: PeriodKey): Promise<KpiTileVM[]> => (await loadKpiStrip(periodKey)).tiles);
