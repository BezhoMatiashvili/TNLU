import { test } from "node:test";
import assert from "node:assert/strict";
import { buildUnitCosts, costSourcesFromLines, resolveUnitCost, type CostLine } from "./costs";
import { parseManualUnitCosts, type ManualUnitCost } from "./unitCostStore";

const manual = (gel: number, note: string | null = null): ManualUnitCost => ({ gel, note, setAt: "2026-10-30T09:00:00.000Z" });

function line(over: Partial<CostLine> & Pick<CostLine, "productId">): CostLine {
  return {
    quantity: 1,
    lineTotalGel: 0,
    allocatedCostGel: 0,
    landedUnitCostGel: 0,
    poNumber: 1,
    poStatus: "received",
    orderedAt: new Date("2026-09-01T00:00:00Z"),
    createdAt: new Date("2026-09-01T00:00:00Z"),
    ...over,
  };
}

test("a received batch beats the manual cost, which beats an unreceived batch", () => {
  const received = { gel: 62.31, units: 20 };
  const batch = { gel: 70, poNumber: 9, poStatus: "ordered" };
  assert.deepEqual(resolveUnitCost("cam", { received, manual: manual(60), latestBatch: batch }), {
    productId: "cam",
    gel: 62.31,
    rule: "received_avg",
    receivedUnits: 20,
    poNumber: null,
    poStatus: null,
    note: null,
    setAt: null,
  });
  const fromManual = resolveUnitCost("cam", { manual: manual(60, "PO #8, without the card"), latestBatch: batch });
  assert.equal(fromManual.rule, "manual");
  assert.equal(fromManual.gel, 60);
  assert.equal(fromManual.note, "PO #8, without the card");
  assert.equal(fromManual.setAt, "2026-10-30T09:00:00.000Z");
  const fromBatch = resolveUnitCost("cam", { latestBatch: batch });
  assert.equal(fromBatch.rule, "latest_batch");
  assert.equal(fromBatch.gel, 70);
  assert.equal(fromBatch.poNumber, 9);
  assert.equal(fromBatch.poStatus, "ordered");
});

test("nothing on record is unknown (null), never 0", () => {
  const none = resolveUnitCost("cam", {});
  assert.equal(none.rule, "none");
  assert.equal(none.gel, null);
});

test("a manual 0 is a real cost of 0; an unreceived batch's 0 is a price not filled in", () => {
  const free = resolveUnitCost("gift", { manual: manual(0) });
  assert.equal(free.rule, "manual");
  assert.equal(free.gel, 0);
  const placeholder = resolveUnitCost("cam", { latestBatch: { gel: 0, poNumber: 9, poStatus: "draft" } });
  assert.equal(placeholder.rule, "none");
  assert.equal(placeholder.gel, null);
});

test("a received batch with no units falls through to the manual cost", () => {
  const r = resolveUnitCost("cam", { received: { gel: 0, units: 0 }, manual: manual(61) });
  assert.equal(r.rule, "manual");
  assert.equal(r.gel, 61);
});

test("the received average is weighted by units and includes each line's share of extras", () => {
  const sources = costSourcesFromLines([
    line({ productId: "cam", quantity: 10, lineTotalGel: 1000, allocatedCostGel: 200, poNumber: 7 }),
    line({ productId: "cam", quantity: 5, lineTotalGel: 400, allocatedCostGel: 50, poNumber: 8 }),
    // Not received yet, and cancelled: neither is in the average.
    line({ productId: "cam", quantity: 50, lineTotalGel: 100, poStatus: "shipped", poNumber: 9 }),
    line({ productId: "cam", quantity: 50, lineTotalGel: 100, poStatus: "cancelled", poNumber: 10 }),
  ]);
  // (1000 + 200 + 400 + 50) / 15
  assert.deepEqual(sources.get("cam")?.received, { gel: 110, units: 15 });
});

test("the latest batch is the newest by order date (undated last), then by creation; cancelled never", () => {
  const sources = costSourcesFromLines([
    line({ productId: "cam", poNumber: 7, poStatus: "received", landedUnitCostGel: 60, orderedAt: new Date("2026-08-01T00:00:00Z") }),
    line({ productId: "cam", poNumber: 9, poStatus: "ordered", landedUnitCostGel: 66, orderedAt: new Date("2026-10-01T00:00:00Z") }),
    line({
      productId: "cam",
      poNumber: 10,
      poStatus: "draft",
      landedUnitCostGel: 99,
      orderedAt: null,
      createdAt: new Date("2026-10-20T00:00:00Z"),
    }),
    line({ productId: "cam", poNumber: 11, poStatus: "cancelled", landedUnitCostGel: 1, orderedAt: new Date("2026-10-25T00:00:00Z") }),
    line({ productId: "card", poNumber: 10, poStatus: "draft", landedUnitCostGel: 12, orderedAt: null }),
  ]);
  assert.deepEqual(sources.get("cam")?.latestBatch, { gel: 66, poNumber: 9, poStatus: "ordered" });
  assert.deepEqual(sources.get("card")?.latestBatch, { gel: 12, poNumber: 10, poStatus: "draft" });
  assert.equal(sources.get("card")?.received, null);
});

test("every item gets an entry, and the rules combine per item", () => {
  const costs = buildUnitCosts(
    ["solar", "card", "wifi", "4g"],
    [
      line({ productId: "solar", quantity: 4, lineTotalGel: 240, allocatedCostGel: 9.24 }),
      line({ productId: "card", poStatus: "ordered", landedUnitCostGel: 17.8, poNumber: 9 }),
    ],
    { solar: manual(70), wifi: manual(45), ghost: manual(5) },
  );
  assert.deepEqual([...costs.keys()], ["solar", "card", "wifi", "4g"]);
  assert.deepEqual(
    [...costs.values()].map((c) => [c.productId, c.rule, c.gel]),
    [
      ["solar", "received_avg", 62.31],
      ["card", "latest_batch", 17.8],
      ["wifi", "manual", 45],
      ["4g", "none", null],
    ],
  );
});

test("stored manual costs are read entry by entry, dropping only the bad ones", () => {
  assert.deepEqual(parseManualUnitCosts(null), {});
  assert.deepEqual(parseManualUnitCosts([1, 2]), {});
  assert.deepEqual(
    parseManualUnitCosts({
      solar: { gel: 62.31, note: "  PO #8  ", setAt: "2026-10-30T09:00:00.000Z" },
      gift: { gel: 0, note: "", setAt: "2026-10-30T09:00:00.000Z" },
      negative: { gel: -1, note: null, setAt: "2026-10-30T09:00:00.000Z" },
      huge: { gel: 100_001, note: null, setAt: "2026-10-30T09:00:00.000Z" },
      text: { gel: "62.31", note: null, setAt: "2026-10-30T09:00:00.000Z" },
      undated: { gel: 5, note: null },
      notADate: { gel: 5, note: null, setAt: "yesterday" },
    }),
    {
      solar: { gel: 62.31, note: "PO #8", setAt: "2026-10-30T09:00:00.000Z" },
      gift: { gel: 0, note: null, setAt: "2026-10-30T09:00:00.000Z" },
    },
  );
});
