import { test } from "node:test";
import assert from "node:assert/strict";
import { buildFxBook } from "@/lib/fx/core";
import type { DashShipment, WestoreFinanceView } from "@/lib/westore/feed";
import type { AdDayRow } from "./ads";
import type { UnitCost } from "./costs";
import type { Catalog, ExpandProduct } from "./expand";
import { makeIsTest } from "./filters";
import { formatGel, formatSignedGel } from "./format";
import { HOME_LABELS, PNL_LINE_KEYS } from "./labels";
import { toDashOrder, type DashOrder, type OrderRow } from "./orders";
import {
  buildProfitView,
  calendarMonthOf,
  computePnl,
  lineOf,
  monthlyPnl,
  pnlWaterfall,
  westoreMoneyFor,
  type PnlInput,
  type PnlInputs,
} from "./pnl";

const NOW = new Date("2026-10-30T10:00:00Z");
const TRACKING_W = { gte: new Date("2026-10-23T20:00:00Z"), lt: NOW };

const products: ExpandProduct[] = [
  { id: "solar", sku: "solar-4g", category: "solar", kind: "item", salePriceGel: 250 },
  { id: "card", sku: "sd-64gb", category: null, kind: "item", salePriceGel: 30 },
  { id: "wifi", sku: "wifi-indoor", category: "wifi", kind: "item", salePriceGel: 150 },
  { id: "kit", sku: "solar-4g-sd64-kit", category: null, kind: "bundle", salePriceGel: 250 },
];
const catalog: Catalog = {
  byId: new Map(products.map((p) => [p.id, p])),
  currentContents: new Map([
    [
      "kit",
      [
        { productId: "solar", quantity: 1 },
        { productId: "card", quantity: 1 },
      ],
    ],
  ]),
};
const cost = (productId: string, gel: number | null, rule: UnitCost["rule"] = "manual"): UnitCost => ({
  productId,
  gel,
  rule: gel == null ? "none" : rule,
  receivedUnits: 0,
  poNumber: null,
  poStatus: null,
  note: null,
  setAt: null,
});
const costs = new Map([
  ["solar", cost("solar", 62.31)],
  ["card", cost("card", 17.8)],
  ["wifi", cost("wifi", null)],
]);

let seq = 0;
function order(productId: string, over: Partial<OrderRow> = {}): DashOrder {
  seq += 1;
  const price = productId === "wifi" ? 150 : 250;
  return toDashOrder(
    {
      id: `o${seq}`,
      orderNumber: 1000 + seq,
      conversationId: `t_${seq}`,
      channel: "messenger",
      source: "bot",
      status: "delivered",
      customerName: "a",
      customerPhone: "5",
      deliveryAddress: "ხულო",
      totalGel: price,
      createdAt: new Date("2026-10-26T08:00:00Z"),
      updatedAt: new Date("2026-10-28T08:00:00Z"),
      deliveredAt: new Date("2026-10-28T08:00:00Z"),
      cancelledAt: null,
      items: [{ productId, quantity: 1, unitPriceGel: price, bundleContents: null }],
      ...over,
    },
    makeIsTest(),
  );
}

const kitOrder = order("kit", { deliveryAddress: "თბილისი, ლისი" });
const tariffOrder = order("solar");
const walkIn = order("solar", { channel: "walk-in", deliveryAddress: null });
const shipments = new Map<string, DashShipment>([
  [
    tariffOrder.id,
    {
      orderId: tariffOrder.id,
      orderNumber: tariffOrder.orderNumber,
      westoreOrderId: "1",
      state: "delivered",
      stage: "delivered",
      westoreStatusId: 6,
      westoreStatus: "დასრულებული",
      codGel: 250,
      tariffGel: 9,
      cityId: "9",
      sentAt: null,
      lastStatusAt: null,
      returning: false,
      attention: null,
    },
  ],
]);

function input(over: Partial<PnlInput> = {}): PnlInput {
  return {
    window: TRACKING_W,
    delivered: [kitOrder, tariffOrder, walkIn],
    catalog,
    costs,
    shipments,
    ads: { gel: 27, scopeKnown: true },
    codFeeActualGel: null,
    storage: null,
    ...over,
  };
}

test("revenue − goods − delivery − COD fee − ads, with every rule's basis", () => {
  const pnl = computePnl(input());
  const amount = (key: (typeof PNL_LINE_KEYS)[number]) => lineOf(pnl, key).amountGel;
  assert.equal(pnl.revenueGel, 750);
  assert.equal(amount("goods"), 204.73, "kit = camera 62.31 + card 17.80; two more cameras");
  assert.equal(lineOf(pnl, "goods").basis, "estimate", "manual costs are the owner's estimate");
  assert.equal(amount("delivery"), 14.5, "Tbilisi rate 5.50 by address + the 9.00 tariff; the walk-in pays none");
  assert.equal(lineOf(pnl, "delivery").basis, "estimate");
  assert.equal(amount("cod_fee"), 15, "3% of two COD parcels");
  assert.equal(amount("storage"), null);
  assert.equal(lineOf(pnl, "storage").basis, "not_tracked");
  assert.equal(amount("ads"), 27);
  assert.equal(pnl.profitGel, 488.77);
  assert.equal(pnl.incomplete, false);
  assert.ok(Math.abs((pnl.grossMarginPct ?? 0) - (750 - 204.73) / 750) < 1e-9);
  assert.deepEqual(JSON.parse(JSON.stringify(pnl)), pnl);
});

test("an unknown unit cost is never 0: profit becomes an upper bound", () => {
  const wifi = order("wifi");
  const pnl = computePnl(input({ delivered: [kitOrder, tariffOrder, walkIn, wifi] }));
  assert.equal(pnl.incomplete, true);
  assert.equal(pnl.unknownCostUnits, 1);
  assert.equal(lineOf(pnl, "goods").amountGel, 204.73, "the known part only");
  assert.equal(lineOf(pnl, "goods").basis, "missing");
  assert.equal(lineOf(pnl, "goods").note, HOME_LABELS.pnl.unknownCost(1));
  assert.equal(pnl.profitGel, 488.77 + 150 - 8.5 - 4.5);
  assert.ok(pnl.grossMarginPct != null, "a partly known cost still bounds the margin from above");
  const onlyUnknown = computePnl(input({ delivered: [wifi], ads: { gel: 0, scopeKnown: true } }));
  assert.equal(lineOf(onlyUnknown, "goods").amountGel, null, "nothing known is unknown, not 0 ₾");
  assert.equal(onlyUnknown.grossMarginPct, null, "no cost known: no margin, never “≤ 100%”");
  assert.equal(buildProfitView({ pnl: onlyUnknown, months: [], trackingStartKey: null, clipped: false }).grossMargin.text, "—");
});

test("no exchange rate (or no Page id) leaves profit unknown rather than guessing the ads", () => {
  const noRate = computePnl(input({ ads: { gel: null, scopeKnown: true } }));
  assert.equal(noRate.profitGel, null);
  assert.equal(noRate.missingRate, true);
  assert.equal(lineOf(noRate, "ads").basis, "missing");
  assert.equal(lineOf(noRate, "profit").note, HOME_LABELS.kpi.profit.noRate);
  const noScope = computePnl(input({ ads: { gel: 27, scopeKnown: false } }));
  assert.equal(noScope.profitGel, null);
  assert.equal(noScope.missingRate, false);
  assert.equal(lineOf(noScope, "ads").note, HOME_LABELS.ads.noPageId);
});

test("Westore's actual commission and storage replace the estimates when given", () => {
  const pnl = computePnl(input({ codFeeActualGel: 12, storage: { gel: 11.89, basis: "actual" } }));
  assert.equal(lineOf(pnl, "cod_fee").amountGel, 12);
  assert.equal(lineOf(pnl, "cod_fee").basis, "actual");
  assert.equal(lineOf(pnl, "storage").amountGel, 11.89);
  assert.equal(pnl.profitGel, Math.round((750 - 204.73 - 14.5 - 12 - 11.89 - 27) * 100) / 100);
});

test("calendar months: whole or running months only; a month cut by tracking doesn't qualify", () => {
  const nov = { gte: new Date("2026-10-31T20:00:00Z"), lt: new Date("2026-11-30T20:00:00Z") };
  assert.equal(calendarMonthOf(nov, new Date("2026-12-15T10:00:00Z")), "2026-11");
  const running = { gte: new Date("2026-11-30T20:00:00Z"), lt: new Date("2026-12-15T10:00:00Z") };
  assert.equal(calendarMonthOf(running, running.lt), "2026-12");
  assert.equal(calendarMonthOf(TRACKING_W, NOW), null);
  assert.equal(calendarMonthOf({ gte: nov.gte, lt: new Date("2026-11-20T10:00:00Z") }, new Date("2026-11-25T10:00:00Z")), null);
});

test("warehouse debt: the window's share of the month so far; the whole month is the actual figure", () => {
  const finance: WestoreFinanceView = {
    capturedAt: "2026-10-29T06:00:00.000Z",
    header: { warehouseDebtGel: 11.89, transportDebtGel: null, monthCodGel: null, monthNetGel: null },
    months: { "2026-10": { codGel: 500, commissionPct: 3, commissionGel: 15, payoutGel: 485, deliveryCostGel: null, completedOrders: 2, totalOrders: 2 } },
    stock: [],
  };
  const share = westoreMoneyFor(TRACKING_W, finance, NOW);
  assert.equal(share.codFeeActualGel, null, "October is cut by the tracking start");
  assert.equal(share.storage?.basis, "estimate");
  // 24 Oct 00:00 → 29 Oct 10:00 of 1 Oct 00:00 → 29 Oct 10:00.
  assert.equal(share.storage?.gel, Math.round(((11.89 * 130) / 682) * 100) / 100);
  const month = westoreMoneyFor({ gte: new Date("2026-09-30T20:00:00Z"), lt: NOW }, finance, NOW);
  assert.deepEqual(month, { codFeeActualGel: 15, storage: { gel: 11.89, basis: "actual" } });
  assert.equal(westoreMoneyFor({ gte: new Date("2026-08-31T20:00:00Z"), lt: new Date("2026-09-30T20:00:00Z") }, finance, NOW).storage, null);
  assert.equal(westoreMoneyFor(TRACKING_W, finance, new Date("2026-11-02T10:00:00Z")).storage, null, "last month's snapshot");
  assert.deepEqual(westoreMoneyFor(TRACKING_W, null, NOW), { codFeeActualGel: null, storage: null });
});

test("waterfall rows: signed costs, '≤' for an upper bound, '—' for unknown, nothing undefined", () => {
  const incomplete = computePnl(input({ delivered: [kitOrder, order("wifi")] }));
  const { rows } = pnlWaterfall(incomplete);
  assert.deepEqual(
    rows.map((r) => r.key),
    [...PNL_LINE_KEYS],
  );
  const byKey = Object.fromEntries(rows.map((r) => [r.key, r]));
  assert.equal(byKey.revenue.amountText, formatGel(400));
  assert.equal(byKey.goods.amountText, formatSignedGel(-80.11));
  assert.equal(byKey.storage.amountText, "—");
  assert.equal(byKey.storage.missing, true);
  assert.equal(byKey.storage.basisText, HOME_LABELS.tags.not_tracked);
  assert.equal(byKey.profit.amountText, HOME_LABELS.pnl.atMost(formatGel(incomplete.profitGel)));
  assert.equal(byKey.revenue.label, HOME_LABELS.pnl.lines.revenue);
  for (const row of rows) for (const value of Object.values(row)) assert.notEqual(value, undefined);
  const unknown = pnlWaterfall(computePnl(input({ ads: { gel: null, scopeKnown: true } })));
  assert.equal(unknown.rows.find((r) => r.key === "profit")!.amountText, "—");
});

test("monthly P&L starts at the tracking month; Westore's commission only for whole months", () => {
  const now = new Date("2026-12-15T10:00:00Z");
  const book = buildFxBook({}, { USD: 2.7 });
  const adRow = (day: string, spend: number): AdDayRow => ({
    day,
    campaignId: "c",
    currency: "USD",
    accountTz: "Asia/Tbilisi",
    scope: "tnlu",
    spend,
    impressions: 0,
    clicks: 0,
    metaChats: 0,
    formLeads: 0,
  });
  const inputs: PnlInputs = {
    orders: [
      order("solar", { deliveredAt: new Date("2026-10-28T08:00:00Z") }),
      order("solar", { deliveredAt: new Date("2026-11-10T08:00:00Z") }),
      order("solar", { deliveredAt: new Date("2026-12-01T08:00:00Z") }),
    ],
    catalog,
    costs,
    feed: {
      available: true,
      error: null,
      shipments: [],
      lastSyncAt: null,
      finance: {
        capturedAt: "2026-12-15T06:00:00.000Z",
        header: { warehouseDebtGel: 9, transportDebtGel: null, monthCodGel: null, monthNetGel: null },
        months: {
          "2026-10": { codGel: 900, commissionPct: 3, commissionGel: 27, payoutGel: null, deliveryCostGel: null, completedOrders: 4, totalOrders: 4 },
          "2026-11": { codGel: 250, commissionPct: 3, commissionGel: 7, payoutGel: null, deliveryCostGel: null, completedOrders: 1, totalOrders: 1 },
        },
        stock: [],
      },
    },
    ads: {
      fromDay: "2026-06-01",
      toDayExclusive: "2026-12-16",
      pageIdMissing: false,
      rows: [adRow("2026-10-05", 50), adRow("2026-10-25", 10), adRow("2026-11-05", 20), adRow("2026-12-10", 5)],
    },
    book,
  };
  const months = monthlyPnl(inputs, now, 6, new Date("2026-10-24T09:00:00Z"));
  assert.deepEqual(
    months.map((m) => [m.month.key, m.month.partial, m.revenueGel, lineOf(m, "ads").amountGel]),
    [
      ["2026-10", true, 250, 27],
      ["2026-11", false, 250, 54],
      ["2026-12", true, 250, 13.5],
    ],
    "October starts on the 24th: its ads exclude the 5 Oct spend",
  );
  assert.equal(lineOf(months[0], "cod_fee").basis, "estimate", "Westore's October includes untracked orders");
  assert.equal(lineOf(months[1], "cod_fee").amountGel, 7);
  assert.equal(lineOf(months[1], "cod_fee").basis, "actual");
  assert.equal(lineOf(months[2], "storage").amountGel, 9, "the running month carries the snapshot's debt");
  assert.equal(lineOf(months[1], "storage").basis, "not_tracked");

  const view = buildProfitView({ pnl: months[2], months, trackingStartKey: "2026-10-24", clipped: true });
  assert.equal(view.monthly.points.length, 3);
  assert.equal(view.monthly.points[0].title, `ოქტომბერი 2026 · ${HOME_LABELS.pnl.soFar}`);
  assert.equal(view.monthly.table.rows.length, 3);
  assert.deepEqual(JSON.parse(JSON.stringify(view)), view);
});
