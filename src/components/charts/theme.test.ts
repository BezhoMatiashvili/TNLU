import { test } from "node:test";
import assert from "node:assert/strict";
import { isValidElement } from "react";
import {
  CHART_BOX,
  OUTCOME_KEYS,
  OUTCOME_TONE,
  TONE_COLOR,
  countTick,
  edgeTick,
  gelText,
  gelTick,
  nativeText,
  pickTicks,
} from "./theme";

const days = (n: number) => Array.from({ length: n }, (_, i) => `d${i}`);

test("pickTicks returns every key when they already fit", () => {
  assert.deepEqual(pickTicks(days(5)), days(5));
  assert.deepEqual(pickTicks(days(3), 5), days(3));
});

test("pickTicks caps at max and keeps the first and the last key", () => {
  const picked = pickTicks(days(30));
  assert.equal(picked.length, 5);
  assert.equal(picked[0], "d0");
  assert.equal(picked.at(-1), "d29");
  assert.deepEqual(picked, ["d0", "d7", "d15", "d22", "d29"]);
});

test("pickTicks keeps keys in order and without repeats", () => {
  for (const n of [6, 7, 13, 14, 31, 90]) {
    const picked = pickTicks(days(n));
    assert.ok(picked.length <= 5, `n=${n}`);
    const indices = picked.map((k) => Number(k.slice(1)));
    assert.deepEqual([...indices].sort((a, b) => a - b), indices, `n=${n} ascending`);
    assert.equal(new Set(indices).size, indices.length, `n=${n} unique`);
  }
});

test("pickTicks edge cases: empty input, max of one", () => {
  assert.deepEqual(pickTicks([]), []);
  assert.deepEqual(pickTicks(days(10), 1), ["d9"]);
});

test("gelTick is compact with the lari sign in front", () => {
  assert.equal(gelTick(0), "₾0");
  assert.equal(gelTick(950), "₾950");
  assert.equal(gelTick(1200), "₾1.2K");
  assert.equal(gelTick(12000), "₾12K");
  assert.equal(gelTick(-200), "-₾200");
});

test("countTick is compact and whole", () => {
  assert.equal(countTick(0), "0");
  assert.equal(countTick(12), "12");
  assert.equal(countTick(1200), "1.2K");
});

test("gelText shows cents only when there are any", () => {
  assert.equal(gelText(250), "250 ₾");
  assert.equal(gelText(1250), "1,250 ₾");
  assert.equal(gelText(7.5), "7.50 ₾");
  assert.equal(gelText(-120), "-120 ₾");
});

test("nativeText formats the ad account's currency and survives a code Intl rejects", () => {
  assert.equal(nativeText(12.3, "USD"), "$12.30");
  assert.equal(nativeText(1234, "USD", true), "$1.2K");
  assert.equal(nativeText(12.3, "NOT-A-CODE"), "12.30 NOT-A-CODE");
});

test("outcome tones use only the three hues that pass every pairing, plus grey", () => {
  assert.deepEqual([...OUTCOME_KEYS], ["delivered", "pending", "lost", "cancelled"]);
  const used = new Set(OUTCOME_KEYS.map((k) => TONE_COLOR[OUTCOME_TONE[k]]));
  assert.equal(used.size, 4);
  for (const c of Object.values(TONE_COLOR)) {
    // Status tokens mean state; a chart series must never wear them.
    assert.doesNotMatch(c, /--(success|warning|critical)/);
    assert.doesNotMatch(c, /--chart-[45]/);
  }
  assert.match(TONE_COLOR.muted, /var\(--surface\)/, "muted is mixed with the surface, so it is opaque");
});

test("chart boxes are the agreed fixed heights", () => {
  assert.equal(CHART_BOX.main, "h-[200px] lg:h-[240px]");
  assert.equal(CHART_BOX.small, "h-[110px]");
});

test("edgeTick anchors the outer labels inside the plot", () => {
  const Tick = edgeTick(new Map([["2026-10-30", "30 ოქტ"]]));
  const base = { x: 10, y: 20, visibleTicksCount: 3, payload: { value: "2026-10-30" } };
  const first = Tick({ ...base, index: 0 });
  const middle = Tick({ ...base, index: 1 });
  const last = Tick({ ...base, index: 2 });
  assert.ok(isValidElement(first));
  const props = (el: unknown) => (el as { props: { textAnchor: string; children: string } }).props;
  assert.equal(props(first).textAnchor, "start");
  assert.equal(props(middle).textAnchor, "middle");
  assert.equal(props(last).textAnchor, "end");
  assert.equal(props(last).children, "30 ოქტ");
  assert.equal(props(Tick({ ...base, index: 1, payload: { value: "unknown" } })).children, "unknown");
});
