import "dotenv/config";
import { isDeepStrictEqual } from "node:util";
import { prisma } from "../src/lib/db";
import { getSalesSummary, getStock } from "../mcp-server/src/reads";
import { listPurchaseOrders } from "../src/lib/purchasing/orders";
import { fxCoverage } from "../src/lib/fx/core";
import { adHorizon, loadAdDaily, loadAdsView, loadFxBookSafe, summarizeAds } from "../src/lib/dashboard/ads";
import { loadAttention, loadTodoCount } from "../src/lib/dashboard/attention";
import { loadBotView } from "../src/lib/dashboard/bot";
import { loadCatalog } from "../src/lib/dashboard/catalog";
import { buildUnitCosts, loadUnitCosts, type CostLine } from "../src/lib/dashboard/costs";
import { expandOrder } from "../src/lib/dashboard/expand";
import { loadDeliveryView } from "../src/lib/dashboard/fulfilment";
import { loadKpiStrip } from "../src/lib/dashboard/kpis";
import { buildModelRows, loadModelRows } from "../src/lib/dashboard/models";
import { bookedIn, inWindow, loadDashOrders, loadSalesView, ordersHorizon, sumGel, type DashOrder } from "../src/lib/dashboard/orders";
import { ORDER_OUTCOMES } from "../src/lib/dashboard/outcome";
import { PERIOD_KEYS, resolvePeriod } from "../src/lib/dashboard/period";
import { loadProfitView } from "../src/lib/dashboard/pnl";
import { loadTrackingStart } from "../src/lib/dashboard/request";
import { dateSql, ident, inWindowSql, tbilisiDayKeySql } from "../src/lib/dashboard/sql";
import { addDaysToKey, tbilisiDayKey } from "../src/lib/dashboard/tbilisi";
import { readManualUnitCosts } from "../src/lib/dashboard/unitCostStore";

/**
 * Proof that Home's numbers are the database's numbers. READ-ONLY: it writes nothing, anywhere.
 *
 * (a) MCP parity: get_sales_summary's own 30-day arithmetic (rolling now − 30 days on createdAt,
 *     raw statuses, offer lines unexpanded, nothing excluded) recomputed from Home's order load must
 *     match it EXACTLY; then every difference between that and Home's 30 days is attributed —
 *     history rows, tests, recovered rows, dismissed lost sales, the tracking start, the Tbilisi
 *     midnight boundary and offer expansion.
 * (b) Raw SQL vs Prisma: the same window counted both ways (timestamps are TIMESTAMP(3) holding
 *     UTC, so a wrong cast shows up here), and Tbilisi days bucketed in SQL vs in TypeScript.
 * (c) Ad scope: TNLU + other + unattributed = the account's total, per day.
 * (d) Stock: the camera table's shelf numbers and oversold flags vs get_stock.
 * (e) Unit costs vs a recomputation from the purchase-order DTOs and the manual-cost setting.
 * (f) Exchange rates: every TNLU spend day in the last 30 has a rate.
 * (g) Outcome counts add up to the orders loaded.
 * (h) Every section's view model builds for every period and survives JSON unchanged.
 *
 * Prints counts, order numbers and amounts only — never a customer's name, phone or address.
 * Usage: npx tsx scripts/verify-dashboard.ts
 */

let passed = 0;
let failed = 0;

function check(label: string, ok: boolean, detail: string) {
  if (ok) {
    passed += 1;
    console.log(`  ✅ ${label} — ${detail}`);
  } else {
    failed += 1;
    console.log(`  ❌ ${label} — ${detail}`);
  }
}

const round2 = (value: number) => Math.round(value * 100) / 100;
const nums = (orders: readonly DashOrder[]) => orders.map((o) => `#${o.orderNumber}`).join(", ") || "none";

async function main() {
  const now = new Date();
  const trackingStart = await loadTrackingStart();
  console.log(`\nVerifying Home against the database · now ${now.toISOString()} · tracking from ${tbilisiDayKey(trackingStart)}\n`);

  const orders = await loadDashOrders(ordersHorizon(now).toISOString());
  const catalog = await loadCatalog();
  const skuOf = (productId: string) => catalog.byId.get(productId)?.sku ?? productId;

  // --- (g) outcomes ---------------------------------------------------------------------------
  console.log("(g) outcomes");
  const byOutcome = Object.fromEntries(ORDER_OUTCOMES.map((o) => [o, orders.filter((x) => x.outcome === o).length]));
  check(
    "every loaded order has exactly one outcome",
    Object.values(byOutcome).reduce((s, n) => s + n, 0) === orders.length,
    `${orders.length} loaded: ${JSON.stringify(byOutcome)}`,
  );
  const reasons = { backfill: 0, test: 0, unknown_status: 0 };
  for (const o of orders) if (o.reason) reasons[o.reason] += 1;
  console.log(`     excluded: ${JSON.stringify(reasons)}`);

  // --- (a) MCP parity -------------------------------------------------------------------------
  console.log("\n(a) get_sales_summary parity (30 days)");
  const summary = await getSalesSummary({ days: 30 });
  // The MCP tool's own window: server-local setDate − 30, createdAt ≥ since, taken right after it ran.
  const since = new Date();
  since.setDate(since.getDate() - 30);
  const inMcp = orders.filter((o) => o.createdAt.getTime() >= since.getTime());
  const live = inMcp.filter((o) => o.status === "pending" || o.status === "delivered");
  const lost = inMcp.filter((o) => o.status === "lost");
  const bySku = (rows: DashOrder[]) => {
    const map = new Map<string, { units: number; valueGel: number }>();
    for (const o of rows) {
      for (const line of o.lines) {
        const entry = map.get(skuOf(line.productId)) ?? { units: 0, valueGel: 0 };
        entry.units += line.quantity;
        entry.valueGel += line.quantity * line.unitPriceGel;
        map.set(skuOf(line.productId), entry);
      }
    }
    return [...map].map(([sku, v]) => ({ sku, units: v.units, valueGel: round2(v.valueGel) })).sort((a, b) => a.sku.localeCompare(b.sku));
  };
  const mcpBySku = (rows: { sku: string; units: number; valueGel: number }[]) =>
    rows.map((r) => ({ sku: r.sku, units: r.units, valueGel: r.valueGel })).sort((a, b) => a.sku.localeCompare(b.sku));
  const mine = {
    ordersBooked: live.length,
    ordersCancelled: inMcp.filter((o) => o.status === "cancelled" && o.source !== "bot-safety-net-booked").length,
    ordersRecovered: inMcp.filter((o) => o.source === "bot-safety-net-booked").length,
    ordersLost: lost.length,
    ordersPending: inMcp.filter((o) => o.status === "pending").length,
    ordersDelivered: inMcp.filter((o) => o.status === "delivered").length,
    valueBookedGel: round2(live.reduce((s, o) => s + o.totalGel, 0)),
    valueLostGel: round2(lost.reduce((s, o) => s + o.totalGel, 0)),
    byProduct: bySku(live),
    lostByProduct: bySku(lost),
  };
  const theirs = {
    ordersBooked: summary.ordersBooked,
    ordersCancelled: summary.ordersCancelled,
    ordersRecovered: summary.ordersRecovered,
    ordersLost: summary.ordersLost,
    ordersPending: summary.ordersPending,
    ordersDelivered: summary.ordersDelivered,
    valueBookedGel: summary.valueBookedGel,
    valueLostGel: summary.valueLostGel,
    byProduct: mcpBySku(summary.byProduct),
    lostByProduct: mcpBySku(summary.lostByProduct),
  };
  for (const key of Object.keys(mine) as (keyof typeof mine)[]) {
    check(`MCP ${key}`, isDeepStrictEqual(mine[key], theirs[key]), `home load ${JSON.stringify(mine[key])} · mcp ${JSON.stringify(theirs[key])}`);
  }

  const period = resolvePeriod("30d", now, trackingStart);
  const homeWindow = period.event.current;
  const homeBooked = bookedIn(orders, homeWindow);
  const inBoth = (o: DashOrder) => o.createdAt.getTime() >= since.getTime() && inWindow(o.createdAt, homeWindow);
  console.log("     where Home's 30 days differ from the MCP's (booked = pending/delivered):");
  console.log(`       history rows (excluded):   ${nums(live.filter((o) => o.reason === "backfill"))}`);
  console.log(`       test orders (excluded):    ${nums(live.filter((o) => o.reason === "test"))}`);
  console.log(`       recovered (superseded):    ${nums(inMcp.filter((o) => o.outcome === "recovered"))}`);
  console.log(`       dismissed lost (lost here, cancelled there): ${nums(inMcp.filter((o) => o.dismissedLost))}`);
  console.log(`       before tracking start:     ${nums(live.filter((o) => o.reason == null && o.createdAt < trackingStart))}`);
  console.log(
    `       rolling vs Tbilisi-midnight window: only MCP ${nums(live.filter((o) => o.reason == null && !inWindow(o.createdAt, homeWindow) && o.createdAt >= trackingStart))} · only Home ${nums(homeBooked.filter((o) => !inBoth(o)))}`,
  );
  const expanded = new Map<string, number>();
  for (const o of homeBooked) for (const u of expandOrder(o, catalog.expand).units) expanded.set(skuOf(u.productId), (expanded.get(skuOf(u.productId)) ?? 0) + u.units);
  console.log(`       offers expanded into items: ${JSON.stringify(Object.fromEntries(expanded))} (MCP lists the offer sku)`);
  console.log(`     Home 30 days: ${homeBooked.length} booked, ${sumGel(homeBooked)} ₾ booked`);

  // --- (b) raw SQL vs Prisma -------------------------------------------------------------------
  console.log("\n(b) raw SQL vs Prisma");
  const wide = resolvePeriod("90d", now, null).event.current;
  const [prismaOrders, prismaMessages, rawOrders, rawMessages, rawDays, prismaDays] = await Promise.all([
    prisma.order.count({ where: { createdAt: { gte: wide.gte, lt: wide.lt } } }),
    prisma.message.count({ where: { createdTime: { gte: wide.gte, lt: wide.lt } } }),
    prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM customer_order o WHERE ${inWindowSql(ident("o", "createdAt"), wide)}`,
    prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM message m WHERE ${inWindowSql(ident("m", "createdTime"), wide)}`,
    prisma.$queryRaw<{ id: string; day: string }[]>`
      SELECT o.id, ${tbilisiDayKeySql(ident("o", "createdAt"))} AS day FROM customer_order o
      WHERE ${inWindowSql(ident("o", "createdAt"), wide)}`,
    prisma.order.findMany({ where: { createdAt: { gte: wide.gte, lt: wide.lt } }, select: { id: true, createdAt: true } }),
  ]);
  check("orders in 90 days", rawOrders[0].n === prismaOrders, `raw ${rawOrders[0].n} · prisma ${prismaOrders}`);
  check("messages in 90 days", rawMessages[0].n === prismaMessages, `raw ${rawMessages[0].n} · prisma ${prismaMessages}`);
  const sqlDay = new Map(rawDays.map((r) => [r.id, r.day]));
  const dayMismatches = prismaDays.filter((o) => sqlDay.get(o.id) !== tbilisiDayKey(o.createdAt));
  check("Tbilisi day: SQL bucket = TypeScript bucket", dayMismatches.length === 0, `${prismaDays.length} orders, ${dayMismatches.length} differ`);

  // --- (c) ad scope reconciliation ----------------------------------------------------------
  console.log("\n(c) ad scope");
  const { fromDay, toDayExclusive } = adHorizon(now);
  const ads = await loadAdDaily(fromDay, toDayExclusive);
  const rawSpend = await prisma.$queryRaw<{ day: string; spend: number }[]>`
    SELECT to_char(d."date", 'YYYY-MM-DD') AS day, sum(d.spend)::float8 AS spend
    FROM ad_insight_daily d
    WHERE d."date" >= ${dateSql(fromDay)} AND d."date" < ${dateSql(toDayExclusive)}
    GROUP BY 1`;
  const scoped = new Map<string, number>();
  for (const r of ads.rows) scoped.set(r.day, (scoped.get(r.day) ?? 0) + r.spend);
  const offDays = rawSpend.filter((r) => Math.abs((scoped.get(r.day) ?? 0) - r.spend) > 0.005);
  check(
    "tnlu + other + unattributed = account total, every day",
    offDays.length === 0 && scoped.size === rawSpend.length,
    `${rawSpend.length} days with rows, ${offDays.length} differ${ads.pageIdMissing ? " · META_PAGE_ID missing: everything unattributed" : ""}`,
  );
  const { book } = await loadFxBookSafe();
  const last30 = { from: addDaysToKey(period.todayKey, -29), toExclusive: addDaysToKey(period.todayKey, 1), days: 30 };
  const split = summarizeAds(ads.rows, last30, book, !ads.pageIdMissing);
  console.log(
    `     last 30 days: TNLU ${JSON.stringify(split.tnlu.native)} (${split.tnlu.gel ?? "—"} ₾) · other ${JSON.stringify(split.other.native)} · unattributed ${JSON.stringify(split.unattributed.native)} · total ${JSON.stringify(split.total.native)}`,
  );

  // --- (f) exchange rates -------------------------------------------------------------------
  console.log("\n(f) exchange rates");
  check(
    "every TNLU spend day in the last 30 has a rate",
    split.tnlu.quality.missing.length === 0,
    split.tnlu.quality.missing.length === 0
      ? `latest ${JSON.stringify(split.tnlu.quality.latestRate)}`
      : `missing: ${split.tnlu.quality.missing.map((m) => `${m.day} ${m.currency}`).join(", ")}`,
  );
  const ninety = { from: addDaysToKey(period.todayKey, -89), toExclusive: addDaysToKey(period.todayKey, 1), days: 90 };
  for (const currency of new Set(ads.rows.filter((r) => r.spend > 0).map((r) => r.currency))) {
    const days = ads.rows.filter((r) => r.currency === currency && r.spend > 0 && r.day >= ninety.from && r.day < ninety.toExclusive).map((r) => r.day);
    console.log(`     ${currency || "(no account row)"} last 90 days: ${JSON.stringify(fxCoverage(book, currency, days))}`);
  }

  // --- (d) stock -----------------------------------------------------------------------------
  console.log("\n(d) stock");
  const costs = await loadUnitCosts();
  const models = buildModelRows({ booked: homeBooked, lost: [], catalog, costs, plan: null, westoreStock: null });
  const mcpStock = new Map((await getStock()).filter((s) => s.kind === "item").map((s) => [s.sku, s]));
  const stockRows = [...models.rows, ...models.accessories].filter((r) => r.group !== "offer");
  const stockOff = stockRows.filter((r) => {
    const theirsRow = mcpStock.get(r.sku);
    return !theirsRow || r.stock !== Math.max(0, theirsRow.stockQty) || r.oversold !== theirsRow.oversold;
  });
  check(
    "shelf and oversold match get_stock",
    stockOff.length === 0,
    `${stockRows.length} items${stockOff.length ? `; differ: ${stockOff.map((r) => r.sku).join(", ")}` : ""}`,
  );

  // --- (e) unit costs ------------------------------------------------------------------------
  console.log("\n(e) unit costs");
  const pos = await listPurchaseOrders();
  const lines: CostLine[] = pos.flatMap((po) =>
    po.status === "cancelled"
      ? []
      : po.items.map((item) => ({
          productId: item.productId,
          quantity: item.quantity,
          lineTotalGel: item.lineTotalGel,
          allocatedCostGel: item.allocatedCostGel,
          landedUnitCostGel: item.landedUnitCostGel,
          poNumber: po.poNumber,
          poStatus: po.status,
          orderedAt: po.orderedAt ? new Date(po.orderedAt) : null,
          createdAt: new Date(po.createdAt),
        })),
  );
  const recomputed = buildUnitCosts(costs.keys(), lines, await readManualUnitCosts());
  const costOff = [...costs].filter(([id, c]) => !isDeepStrictEqual(c, recomputed.get(id)));
  check("unit costs = recomputed from purchase orders + manual costs", costOff.length === 0, `${costs.size} items, ${pos.length} purchase orders${costOff.length ? `; differ: ${costOff.map(([id]) => skuOf(id)).join(", ")}` : ""}`);
  const rules: Record<string, number> = {};
  for (const c of costs.values()) rules[c.rule] = (rules[c.rule] ?? 0) + 1;
  console.log(`     rules: ${JSON.stringify(rules)}`);

  // --- (h) every section, every period -----------------------------------------------------
  console.log("\n(h) view models");
  const roundTrips = (vm: unknown) => isDeepStrictEqual(JSON.parse(JSON.stringify(vm)), vm);
  for (const key of PERIOD_KEYS) {
    const views = await Promise.all([
      loadKpiStrip(key),
      loadSalesView(key),
      loadProfitView(key),
      loadDeliveryView(key),
      loadModelRows(key),
      loadAdsView(key),
      loadBotView(key),
    ]);
    const bad = ["summary", "sales", "profit", "delivery", "cameras", "ads", "bot"].filter((_, i) => !roundTrips(views[i]));
    check(`period ${key}: all sections build and survive JSON`, bad.length === 0, bad.length ? `not serializable: ${bad.join(", ")}` : "7 sections");
  }
  const [todo, count] = await Promise.all([loadAttention(), loadTodoCount()]);
  check("To-do builds and survives JSON", roundTrips(todo), `${todo.length} groups, badge ${count}`);
  for (const item of todo) console.log(`     ${item.severity.padEnd(8)} ${item.kind} × ${item.count}`);

  console.log(`\n${failed === 0 ? "PASS" : "FAIL"} — ${passed} passed, ${failed} failed\n`);
  await prisma.$disconnect();
  process.exit(failed === 0 ? 0 : 1);
}

main().catch(async (err) => {
  console.error(`\nverification could not run: ${err instanceof Error ? err.message : err}\n`);
  await prisma.$disconnect();
  process.exit(1);
});
