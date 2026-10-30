import { test } from "node:test";
import assert from "node:assert/strict";
import { waterfallGeometry, type WaterfallStep } from "./waterfall";

const step = (key: string, kind: WaterfallStep["kind"], amountGel: number | null): WaterfallStep => ({ key, kind, amountGel });

test("a profitable period: every bar inside 0-100, costs step down from revenue", () => {
  const g = waterfallGeometry([
    step("revenue", "start", 1000),
    step("goods", "subtract", 400),
    step("ads", "subtract", 100),
    step("profit", "total", 500),
  ]);
  assert.equal(g.zeroPct, 0);
  assert.deepEqual(
    g.bars.map((b) => [b.key, b.leftPct, b.widthPct, b.fromGel, b.toGel, b.negative]),
    [
      ["revenue", 0, 100, 0, 1000, false],
      ["goods", 60, 40, 1000, 600, false],
      ["ads", 50, 10, 600, 500, false],
      ["profit", 0, 50, 0, 500, false],
    ],
  );
  assert.deepEqual(g.bars.map((b) => b.pctOfRevenue), [1, 0.4, 0.1, 0.5]);
});

test("a loss draws left of a visible zero line", () => {
  // 250 revenue, 180 goods, 8.50 delivery, 7.50 COD fee, storage unknown, 80 ads -> -26.
  const g = waterfallGeometry([
    step("revenue", "start", 250),
    step("goods", "subtract", 180),
    step("delivery", "subtract", 8.5),
    step("cod_fee", "subtract", 7.5),
    step("storage", "subtract", null),
    step("ads", "subtract", 80),
    step("profit", "total", -26),
  ]);
  assert.equal(g.minGel, -26);
  assert.equal(g.maxGel, 250);
  assert.equal(g.zeroPct, 9.42);
  const profit = g.bars.at(-1)!;
  assert.equal(profit.negative, true);
  assert.equal(profit.leftPct, 0);
  assert.equal(profit.widthPct, 9.42);
  const ads = g.bars.find((b) => b.key === "ads")!;
  assert.deepEqual([ads.fromGel, ads.toGel], [54, -26]);
  assert.equal(ads.negative, false, "only a result bar is a loss; a cost crossing zero is just a cost");
  for (const bar of g.bars) {
    assert.ok(bar.leftPct >= 0 && bar.leftPct + bar.widthPct <= 100.0001, `${bar.key} stays on the track`);
  }
});

test("an unknown step draws nothing and leaves the running total alone", () => {
  const g = waterfallGeometry([step("revenue", "start", 100), step("storage", "subtract", null), step("ads", "subtract", 20)]);
  const storage = g.bars[1];
  assert.deepEqual([storage.missing, storage.widthPct, storage.fromGel, storage.amountGel], [true, 0, null, null]);
  assert.deepEqual([g.bars[2].fromGel, g.bars[2].toGel], [100, 80]);
});

test("tiny but real amounts get the minimum width; zero stays zero", () => {
  const g = waterfallGeometry([step("revenue", "start", 10_000), step("fee", "subtract", 5), step("zero", "subtract", 0)], {
    minWidthPct: 2,
  });
  assert.equal(g.bars[1].widthPct, 2);
  assert.ok(g.bars[1].leftPct + g.bars[1].widthPct <= 100);
  assert.equal(g.bars[2].widthPct, 0);
});

test("no revenue: no division by zero, no share of revenue", () => {
  const g = waterfallGeometry([step("revenue", "start", 0), step("ads", "subtract", 30), step("profit", "total", -30)]);
  assert.equal(g.zeroPct, 100);
  assert.ok(g.bars.every((b) => b.pctOfRevenue === null));
  assert.equal(g.bars[2].negative, true);
  const empty = waterfallGeometry([step("revenue", "start", 0)]);
  assert.equal(empty.bars[0].widthPct, 0);
  assert.equal(empty.zeroPct, 0);
});
