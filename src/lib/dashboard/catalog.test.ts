import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCatalog, displayName, type DashProduct } from "./catalog";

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

test("items in a live offer are known, even when inactive on their own; dead offers don't count", () => {
  const catalog = buildCatalog(
    [
      product({ id: "solar", category: "solar", isCamera: true, salePriceGel: 250 }),
      product({ id: "card", isActive: false, salePriceGel: 30 }),
      product({ id: "wifi", category: "wifi", isCamera: true }),
      product({ id: "kit", kind: "bundle", isBundle: true, salePriceGel: 250 }),
      product({ id: "old-kit", kind: "bundle", isBundle: true, archived: true, isActive: false }),
    ],
    new Map([
      ["kit", [{ productId: "solar", quantity: 1 }, { productId: "card", quantity: 1 }]],
      ["old-kit", [{ productId: "wifi", quantity: 1 }]],
    ]),
  );
  assert.deepEqual([...catalog.inLiveOffers].sort(), ["card", "solar"]);
  assert.equal(catalog.expand.byId.get("card")?.salePriceGel, 30, "inactive items stay expandable");
  assert.equal(catalog.expand.byId.get("old-kit")?.kind, "bundle", "archived offers stay expandable");
  assert.equal(catalog.byId.get("solar")?.isCamera, true);
});

test("the owner reads Georgian names when there are some", () => {
  assert.equal(displayName({ name: "Solar 4G", nameKa: "მზის 4G კამერა" }), "მზის 4G კამერა");
  assert.equal(displayName({ name: "Solar 4G", nameKa: "  " }), "Solar 4G");
  assert.equal(displayName(undefined, "sku"), "sku");
});
