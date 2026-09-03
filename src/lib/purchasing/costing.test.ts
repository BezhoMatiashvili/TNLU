import { test } from "node:test";
import assert from "node:assert/strict";
import {
  allocateProportionally,
  computeCosting,
  gelToTetri,
  microToGelString,
  tetriToGelString,
} from "./costing";

test("single line takes all extra costs", () => {
  const r = computeCosting({
    lines: [{ key: "a", quantity: 10, unitCostTetri: 12_050 }],
    shippingTetri: 10_000,
    customsTetri: 3_333,
    otherTetri: 0,
  });
  assert.equal(r.goodsTotalTetri, 120_500);
  assert.equal(r.extraTotalTetri, 13_333);
  assert.equal(r.landedTotalTetri, 133_833);
  assert.equal(r.lines[0].allocatedTetri, 13_333);
  assert.equal(r.lines[0].landedUnitCostMicro, Math.round((133_833 * 100) / 10));
});

test("allocations sum exactly even when naive rounding would not", () => {
  // 100.00 GEL of freight over three equal lines: 33.33 + 33.33 + 33.33 = 99.99 naively.
  const r = computeCosting({
    lines: [
      { key: "a", quantity: 1, unitCostTetri: 1000 },
      { key: "b", quantity: 1, unitCostTetri: 1000 },
      { key: "c", quantity: 1, unitCostTetri: 1000 },
    ],
    shippingTetri: 10_000,
    customsTetri: 0,
    otherTetri: 0,
  });
  const allocated = r.lines.map((l) => l.allocatedTetri);
  assert.equal(allocated.reduce((a, b) => a + b, 0), 10_000);
  assert.deepEqual(allocated, [3334, 3333, 3333]);
});

test("plan example: 1340 goods, 133.33 extras", () => {
  const r = computeCosting({
    lines: [
      { key: "cam4g", quantity: 10, unitCostTetri: 12_050 },
      { key: "wifi", quantity: 3, unitCostTetri: 4_500 },
    ],
    shippingTetri: 10_000,
    customsTetri: 3_333,
    otherTetri: 0,
  });
  assert.equal(tetriToGelString(r.goodsTotalTetri), "1340.00");
  assert.equal(tetriToGelString(r.landedTotalTetri), "1473.33");
  assert.equal(r.lines[0].allocatedTetri + r.lines[1].allocatedTetri, 13_333);
});

test("zero goods total with extras weights by quantity", () => {
  const r = computeCosting({
    lines: [
      { key: "a", quantity: 3, unitCostTetri: 0 },
      { key: "b", quantity: 1, unitCostTetri: 0 },
    ],
    shippingTetri: 400,
    customsTetri: 0,
    otherTetri: 0,
  });
  assert.deepEqual(
    r.lines.map((l) => l.allocatedTetri),
    [300, 100],
  );
});

test("no lines: extras stay on the header", () => {
  const r = computeCosting({ lines: [], shippingTetri: 500, customsTetri: 0, otherTetri: 0 });
  assert.equal(r.goodsTotalTetri, 0);
  assert.equal(r.landedTotalTetri, 500);
  assert.deepEqual(r.lines, []);
});

test("large values do not lose precision", () => {
  // 50,000 GEL freight over a 200,000 GEL line plus a 1 GEL line.
  const weights = [20_000_000, 100];
  const parts = allocateProportionally(5_000_000, weights);
  assert.equal(parts[0] + parts[1], 5_000_000);
  const oracle = Number((BigInt(5_000_000) * BigInt(100)) / BigInt(20_000_100));
  assert.ok(Math.abs(parts[1] - oracle) <= 1);
});

test("money string helpers", () => {
  assert.equal(tetriToGelString(123_456), "1234.56");
  assert.equal(tetriToGelString(5), "0.05");
  assert.equal(tetriToGelString(-5), "-0.05");
  assert.equal(tetriToGelString(0), "0.00");
  assert.equal(microToGelString(1_234_567), "123.4567");
  assert.equal(microToGelString(7), "0.0007");
  assert.equal(gelToTetri("12.5"), 1250);
  assert.equal(gelToTetri(0.1 + 0.2), 30);
  assert.equal(gelToTetri("abc"), 0);
});
