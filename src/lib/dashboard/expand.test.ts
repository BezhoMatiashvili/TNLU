import { test } from "node:test";
import assert from "node:assert/strict";
import { cogsOf, expandOrder, heroOf, physicalUnitsOf, type Catalog, type ExpandLine, type ExpandProduct } from "./expand";

const product = (id: string, sku: string, category: string | null, salePriceGel: number, kind = "item"): ExpandProduct => ({
  id,
  sku,
  category,
  kind,
  salePriceGel,
});

// Live catalog shape (2026-10-30): the card is an inactive item, kits are bundles.
const SOLAR = product("p-solar", "solar-4g", "solar", 250);
const WIFI = product("p-wifi", "wifi-indoor", "wifi", 150);
const CARD = product("p-card", "sd-64gb", null, 30);
const SOLAR_KIT = product("p-solar-kit", "solar-4g-sd64-kit", null, 250, "bundle");
const WIFI_KIT = product("p-wifi-kit", "wifi-indoor-sd64-kit", null, 150, "bundle");
const OLD_KIT = product("p-old-kit", "old-kit-deleted-k1", null, 249, "bundle");

const catalog: Catalog = {
  byId: new Map([SOLAR, WIFI, CARD, SOLAR_KIT, WIFI_KIT, OLD_KIT].map((p) => [p.id, p])),
  currentContents: new Map([
    [SOLAR_KIT.id, [
      { productId: CARD.id, quantity: 1 },
      { productId: SOLAR.id, quantity: 1 },
    ]],
    [WIFI_KIT.id, [
      { productId: WIFI.id, quantity: 1 },
      { productId: CARD.id, quantity: 1 },
    ]],
    // An archived offer: its contents were deleted with it.
    [OLD_KIT.id, []],
  ]),
};

const line = (productId: string, quantity: number, unitPriceGel: number, bundleContents: unknown = null): ExpandLine => ({
  productId,
  quantity,
  unitPriceGel,
  bundleContents,
});

const revenueOf = (lines: ExpandLine[]) => lines.reduce((sum, l) => sum + l.quantity * l.unitPriceGel, 0);
const unitRevenue = (lines: ExpandLine[]) =>
  expandOrder({ lines }, catalog).units.reduce((sum, u) => sum + u.revenueGel, 0);

test("an item sold on its own stands for itself", () => {
  const { units, unknownContentsLines } = expandOrder({ lines: [line(SOLAR.id, 2, 220)] }, catalog);
  assert.equal(unknownContentsLines, 0);
  assert.deepEqual(units, [
    { productId: SOLAR.id, units: 2, revenueGel: 440, offerId: null, role: "standalone", heroId: SOLAR.id },
  ]);
});

test("a kit's whole price goes to the camera; the card rides along at 0 ₾, attributed to the camera", () => {
  const { units } = expandOrder({ lines: [line(SOLAR_KIT.id, 1, 250)] }, catalog);
  assert.deepEqual(units, [
    { productId: CARD.id, units: 1, revenueGel: 0, offerId: SOLAR_KIT.id, role: "accessory", heroId: SOLAR.id },
    { productId: SOLAR.id, units: 1, revenueGel: 250, offerId: SOLAR_KIT.id, role: "hero", heroId: SOLAR.id },
  ]);
});

test("the line's own snapshot wins over the offer's current contents", () => {
  const snapshot = [
    { productId: WIFI.id, quantity: 1 },
    { productId: CARD.id, quantity: 2 },
  ];
  const { units } = expandOrder({ lines: [line(SOLAR_KIT.id, 2, 240, snapshot)] }, catalog);
  assert.deepEqual(
    units.map((u) => [u.productId, u.units, u.revenueGel, u.role]),
    [
      [WIFI.id, 2, 480, "hero"],
      [CARD.id, 4, 0, "accessory"],
    ],
  );
});

test("a kit line with a snapshot is expanded even when its product row is missing from the catalog", () => {
  const snapshot = [{ productId: SOLAR.id, quantity: 1 }, { productId: CARD.id, quantity: 1 }];
  const { units } = expandOrder({ lines: [line("p-gone", 1, 249, snapshot)] }, catalog);
  assert.deepEqual(units.map((u) => [u.productId, u.role, u.heroId]), [
    [SOLAR.id, "hero", SOLAR.id],
    [CARD.id, "accessory", SOLAR.id],
  ]);
});

test("an archived offer with no snapshot stays whole: revenue kept, contents unknown", () => {
  const { units, unknownContentsLines } = expandOrder({ lines: [line(OLD_KIT.id, 1, 249)] }, catalog);
  assert.equal(unknownContentsLines, 1);
  assert.deepEqual(units, [
    { productId: OLD_KIT.id, units: 1, revenueGel: 249, offerId: OLD_KIT.id, role: "unexpanded", heroId: OLD_KIT.id },
  ]);
});

test("unit revenue always adds up to the order's line revenue", () => {
  const baskets: ExpandLine[][] = [
    [line(SOLAR.id, 1, 250)],
    [line(SOLAR_KIT.id, 3, 249.99), line(CARD.id, 2, 30)],
    [line(OLD_KIT.id, 2, 249), line(WIFI_KIT.id, 1, 150)],
    [line(SOLAR_KIT.id, 1, 250, [{ productId: CARD.id, quantity: 1 }, { productId: CARD.id, quantity: 1 }])],
  ];
  for (const lines of baskets) assert.equal(Math.round(unitRevenue(lines) * 100), Math.round(revenueOf(lines) * 100));
});

test("hero: a camera beats a pricier non-camera; then price, quantity, sku", () => {
  const pricyCard = product("p-pricy", "sd-1tb", null, 400);
  const c: Catalog = { ...catalog, byId: new Map([...catalog.byId, [pricyCard.id, pricyCard]]) };
  assert.equal(heroOf([{ productId: pricyCard.id, quantity: 1 }, { productId: WIFI.id, quantity: 1 }], c), WIFI.id);
  assert.equal(heroOf([{ productId: WIFI.id, quantity: 1 }, { productId: SOLAR.id, quantity: 1 }], c), SOLAR.id);
  const twin = product("p-twin", "a-twin", "solar", 250);
  const c2: Catalog = { ...catalog, byId: new Map([...catalog.byId, [twin.id, twin]]) };
  assert.equal(heroOf([{ productId: SOLAR.id, quantity: 1 }, { productId: twin.id, quantity: 2 }], c2), twin.id);
  assert.equal(heroOf([{ productId: SOLAR.id, quantity: 1 }, { productId: twin.id, quantity: 1 }], c2), twin.id); // sku a < s
  assert.equal(heroOf([{ productId: "p-unknown", quantity: 5 }, { productId: CARD.id, quantity: 1 }], c), CARD.id);
  assert.equal(heroOf([], c), null);
});

test("physical units match stock's own expansion", () => {
  const units = physicalUnitsOf({ lines: [line(SOLAR_KIT.id, 2, 250), line(SOLAR.id, 1, 250), line(OLD_KIT.id, 1, 249)] }, catalog);
  assert.deepEqual(Object.fromEntries(units), { [CARD.id]: 2, [SOLAR.id]: 3 });
});

test("goods cost: card cost lands on the camera's row; unknown cost is counted, never 0", () => {
  const { units } = expandOrder({ lines: [line(SOLAR_KIT.id, 3, 250), line(WIFI.id, 1, 150), line(OLD_KIT.id, 1, 249)] }, catalog);
  const cogs = cogsOf(
    units,
    new Map([
      [SOLAR.id, { gel: 62.31 }],
      [CARD.id, { gel: 17.8 }],
      [WIFI.id, { gel: null }],
    ]),
  );
  assert.equal(cogs.gel, 240.33); // 3 × 62.31 + 3 × 17.80, no float drift
  assert.equal(cogs.unknownUnits, 2); // the wifi camera and the unexpanded old kit
  assert.deepEqual(cogs.unknownProductIds, [OLD_KIT.id, WIFI.id].sort());
  assert.deepEqual(cogs.byHero.get(SOLAR.id), { gel: 240.33, addonGel: 53.4, unknownUnits: 0 });
  assert.deepEqual(cogs.byHero.get(WIFI.id), { gel: 0, addonGel: 0, unknownUnits: 1 });
});

test("a cost of exactly 0 is a known cost (a free gift)", () => {
  const { units } = expandOrder({ lines: [line(CARD.id, 2, 0)] }, catalog);
  const cogs = cogsOf(units, new Map([[CARD.id, { gel: 0 }]]));
  assert.equal(cogs.gel, 0);
  assert.equal(cogs.unknownUnits, 0);
});
