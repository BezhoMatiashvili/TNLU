import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCatalog, type DashProduct } from "./catalog";
import type { UnitCost } from "./costs";
import { makeIsTest } from "./filters";
import { formatGel, formatShortDate } from "./format";
import { HOME_LABELS } from "./labels";
import { buildModelRows, modelNotes, type PlanLineLite } from "./models";
import { toDashOrder, type DashOrder, type OrderRow } from "./orders";

const product = (over: Partial<DashProduct> & Pick<DashProduct, "id">): DashProduct => ({
  sku: over.id,
  name: over.id,
  nameKa: null,
  category: null,
  kind: "item",
  isBundle: false,
  isActive: true,
  archived: false,
  salePriceGel: 0,
  stockQty: 0,
  isCamera: false,
  ...over,
});

const catalog = buildCatalog(
  [
    product({ id: "solar", category: "solar", isCamera: true, salePriceGel: 250, stockQty: 12, nameKa: "მზის კამერა" }),
    product({ id: "card", isActive: false, salePriceGel: 30, stockQty: 11 }),
    product({ id: "wifi", category: "wifi", isCamera: true, salePriceGel: 150, stockQty: 2 }),
    product({ id: "ups", category: "4g", isCamera: true, salePriceGel: 130, stockQty: -1 }),
    product({ id: "dash", category: "car", isCamera: true, isActive: false }), // retired, nothing sold or stocked
    product({ id: "kit", kind: "bundle", isBundle: true, salePriceGel: 250 }),
    product({ id: "old-kit", kind: "bundle", isBundle: true, archived: true, isActive: false, salePriceGel: 199 }),
  ],
  new Map([
    [
      "kit",
      [
        { productId: "solar", quantity: 1 },
        { productId: "card", quantity: 1 },
      ],
    ],
  ]),
);

const cost = (productId: string, gel: number | null): UnitCost => ({
  productId,
  gel,
  rule: gel == null ? "none" : "manual",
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
  ["ups", cost("ups", 50)],
  ["dash", cost("dash", null)],
]);

let seq = 0;
function order(lines: OrderRow["items"], over: Partial<OrderRow> = {}): DashOrder {
  seq += 1;
  return toDashOrder(
    {
      id: `o${seq}`,
      orderNumber: 1000 + seq,
      conversationId: `t_${seq}`,
      channel: "messenger",
      source: "bot",
      status: "pending",
      customerName: "a",
      customerPhone: "5",
      deliveryAddress: "x",
      totalGel: lines.reduce((s, l) => s + l.quantity * Number(l.unitPriceGel), 0),
      createdAt: new Date("2026-10-27T08:00:00Z"),
      updatedAt: new Date("2026-10-27T08:00:00Z"),
      deliveredAt: null,
      cancelledAt: null,
      items: lines,
      ...over,
    },
    makeIsTest(),
  );
}
const line = (productId: string, quantity: number, unitPriceGel: number, bundleContents: unknown = null) => ({
  productId,
  quantity,
  unitPriceGel,
  bundleContents,
});

const booked = [
  order([line("kit", 1, 250, [{ productId: "solar", quantity: 1 }, { productId: "card", quantity: 1 }])]),
  order([line("solar", 2, 220)]),
  order([line("card", 1, 30)]),
  order([line("wifi", 1, 150)]),
  order([line("old-kit", 1, 199)]), // an archived offer with no snapshot: contents unknown
];
const lost = [order([line("solar", 1, 250)], { status: "lost", source: "bot-safety-net-lost" })];
const plan: { lines: PlanLineLite[] } = {
  lines: [
    { productId: "solar", onOrder: 0, pacePerMonth: 6, status: "order_soon" },
    { productId: "wifi", onOrder: 5, pacePerMonth: 3, status: "ok" },
  ],
};

test("a kit's price goes to its camera and the card's cost rides along as the add-on", () => {
  const { rows } = buildModelRows({ booked, lost, catalog, costs, plan, westoreStock: new Map([["solar", 8]]) });
  assert.deepEqual(
    rows.map((r) => r.productId),
    ["solar", "wifi", "ups"],
    "by revenue; the retired dash cam with nothing sold or stocked is left out",
  );
  const solar = rows[0];
  assert.equal(solar.units, 3);
  assert.equal(solar.revenueGel, 690);
  assert.equal(solar.avgPriceGel, 230);
  assert.equal(solar.kitAddonGel, 5.93, "one 17.80 card over three cameras sold");
  assert.equal(solar.marginGel, 161.76);
  assert.ok(Math.abs((solar.marginPct ?? 0) - 161.76 / 230) < 1e-9);
  assert.equal(solar.lostUnits, 1);
  assert.equal(solar.stock, 12);
  assert.equal(solar.westoreQty, 8);
  assert.equal(solar.coverDays, 60, "12 on the shelf at 6 a month");
  assert.equal(solar.restockText, HOME_LABELS.cameras.restock.order_soon);
  assert.equal(solar.title, "მზის კამერა");
  assert.equal(solar.href, "/inventory?q=solar");
  assert.equal(solar.lines.length, 3);
  assert.ok(solar.lines[0].includes(HOME_LABELS.cameras.marginLine(formatGel(161.76), "70%")));
});

test("an unknown cost leaves the margin unknown; stock below zero is shown as zero and flagged", () => {
  const { rows } = buildModelRows({ booked, lost, catalog, costs, plan: null, westoreStock: null });
  const wifi = rows.find((r) => r.productId === "wifi")!;
  assert.equal(wifi.unitCostGel, null);
  assert.equal(wifi.marginGel, null);
  assert.ok(wifi.lines[0].includes(HOME_LABELS.costRule.none));
  assert.equal(wifi.coverDays, null, "no plan, no cover");
  const ups = rows.find((r) => r.productId === "ups")!;
  assert.equal(ups.stock, 0);
  assert.equal(ups.oversold, true);
  assert.ok(ups.lines[1].includes(HOME_LABELS.cameras.oversold));
  assert.equal(ups.avgPriceGel, null);
});

test("accessories count kit units but price only their own sales; totals reconcile with booked revenue", () => {
  const built = buildModelRows({ booked, lost, catalog, costs, plan, westoreStock: null });
  const card = built.accessories.find((r) => r.productId === "card")!;
  assert.equal(card.units, 2, "one inside a kit, one on its own");
  assert.equal(card.revenueGel, 30);
  assert.equal(card.avgPriceGel, 30);
  assert.equal(card.marginGel, 12.2);
  assert.equal(card.kitAddonGel, null);
  const offer = built.accessories.find((r) => r.productId === "old-kit")!;
  assert.equal(offer.group, "offer");
  assert.equal(offer.revenueGel, 199, "an un-expandable kit keeps its revenue");
  assert.equal(offer.costRule, "none");
  const lineRevenue = booked.reduce((s, o) => s + o.totalGel, 0);
  assert.equal(built.totals.revenueGel, lineRevenue);
  assert.equal(built.totals.units, 4, "cameras only: a kit's card isn't a second sale");
  assert.equal(built.totals.inventoryAtCostGel, 943.52, "12 × 62.31 + 11 × 17.80; oversold counts as none");
  assert.equal(built.totals.inventoryUnknownItems, 1);
  assert.equal(built.totals.inventoryText, `≥ ${formatGel(943.52)}`);
  assert.deepEqual(JSON.parse(JSON.stringify(built)), built);
});

test("footnotes: the booked basis always, the kit rule when kits sold, the plan's time or failure", () => {
  assert.deepEqual(modelNotes({ anyKit: false, planAsOf: null, planError: null }), [HOME_LABELS.cameras.footnote]);
  const notes = modelNotes({ anyKit: true, planAsOf: "2026-10-30T10:05:00.000Z", planError: null });
  assert.deepEqual(notes, [HOME_LABELS.cameras.footnote, HOME_LABELS.cameras.kitNote, HOME_LABELS.cameras.planAsOf("14:05")]);
  assert.ok(modelNotes({ anyKit: false, planAsOf: null, planError: "boom" }).includes(HOME_LABELS.cameras.planError));
  assert.ok(
    modelNotes({ anyKit: false, planAsOf: null, planError: null, trackingStartKey: "2026-10-24" }).includes(
      HOME_LABELS.notes.trackingSince(formatShortDate("2026-10-24")),
    ),
  );
});
