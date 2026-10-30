import { test } from "node:test";
import assert from "node:assert/strict";
import {
  TBILISI_TZ,
  addDaysToKey,
  addMonthsToKey,
  dayKeysInRange,
  dayOfMonth,
  dayStartFromKey,
  daysBetweenKeys,
  isDayKey,
  isoWeekKey,
  monthStartFromKey,
  tbilisiDayKey,
  tbilisiDayStart,
  tbilisiMonthKey,
  tbilisiMonthStart,
} from "./tbilisi";

test("a Tbilisi day starts at 20:00Z the evening before", () => {
  assert.equal(tbilisiDayKey(new Date("2026-10-29T19:59:59.999Z")), "2026-10-29");
  assert.equal(tbilisiDayKey(new Date("2026-10-29T20:00:00.000Z")), "2026-10-30");
  assert.equal(tbilisiDayStart(new Date("2026-10-30T10:00:00Z")).toISOString(), "2026-10-29T20:00:00.000Z");
  assert.equal(tbilisiDayStart(new Date("2026-10-29T20:00:00Z")).toISOString(), "2026-10-29T20:00:00.000Z");
  assert.equal(dayStartFromKey("2026-10-24").toISOString(), "2026-10-23T20:00:00.000Z");
});

test("matches the platform tz database for 500 instants since Georgia went UTC+4 for good (2005)", () => {
  // Seeded (mulberry32) so a failure reproduces.
  let seed = 0x7e1e;
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: TBILISI_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  });
  const from = Date.UTC(2006, 0, 1);
  const to = Date.UTC(2035, 0, 1);
  for (let i = 0; i < 500; i++) {
    const at = new Date(from + Math.floor(random() * (to - from)));
    const parts = Object.fromEntries(fmt.formatToParts(at).map((p) => [p.type, p.value]));
    assert.equal(tbilisiDayKey(at), `${parts.year}-${parts.month}-${parts.day}`, at.toISOString());
    // Same wall-clock hour too: proves the offset, not just the date, is right.
    assert.equal(Number(parts.hour), (at.getUTCHours() + 4) % 24, at.toISOString());
  }
});

test("day keys: validation, arithmetic, ranges", () => {
  assert.ok(isDayKey("2028-02-29"));
  assert.ok(!isDayKey("2026-02-29"));
  assert.ok(!isDayKey("2026-13-01"));
  assert.ok(!isDayKey("2026-1-01"));
  assert.ok(!isDayKey(null));
  assert.throws(() => dayStartFromKey("2026-02-30"));
  assert.throws(() => dayStartFromKey("yesterday"));

  assert.equal(addDaysToKey("2026-10-30", 2), "2026-11-01");
  assert.equal(addDaysToKey("2026-01-01", -1), "2025-12-31");
  assert.equal(addDaysToKey("2028-02-28", 1), "2028-02-29");
  assert.equal(daysBetweenKeys("2026-10-24", "2026-10-31"), 7);
  assert.equal(daysBetweenKeys("2026-10-31", "2026-10-24"), -7);
  assert.deepEqual(dayKeysInRange("2026-10-30", "2026-11-02"), ["2026-10-30", "2026-10-31", "2026-11-01"]);
  assert.deepEqual(dayKeysInRange("2026-10-30", "2026-10-30"), []);
  assert.equal(dayOfMonth("2026-10-30"), 30);
});

test("months: key, start, months back across a year boundary", () => {
  const now = new Date("2026-10-31T21:30:00Z"); // 01:30 on 1 Nov in Tbilisi
  assert.equal(tbilisiMonthKey(now), "2026-11");
  assert.equal(tbilisiMonthStart(now).toISOString(), "2026-10-31T20:00:00.000Z");
  assert.equal(tbilisiMonthStart(now, 1).toISOString(), "2026-09-30T20:00:00.000Z");
  assert.equal(tbilisiMonthStart(new Date("2026-01-15T12:00:00Z"), 2).toISOString(), "2025-10-31T20:00:00.000Z");
  assert.equal(monthStartFromKey("2026-03").toISOString(), "2026-02-28T20:00:00.000Z");
  assert.throws(() => monthStartFromKey("2026-13"));
  assert.equal(addMonthsToKey("2026-11", 2), "2027-01");
  assert.equal(addMonthsToKey("2026-01", -1), "2025-12");
});

test("ISO weeks are named by their Monday", () => {
  assert.equal(isoWeekKey("2026-10-26"), "2026-10-26"); // Monday
  assert.equal(isoWeekKey("2026-10-30"), "2026-10-26"); // Friday
  assert.equal(isoWeekKey("2026-11-01"), "2026-10-26"); // Sunday belongs to the week before
  assert.equal(isoWeekKey("2026-01-01"), "2025-12-29"); // across a year boundary
});
