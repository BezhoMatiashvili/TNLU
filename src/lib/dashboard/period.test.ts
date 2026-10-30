import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_TRACKING_START_KEY,
  PERIOD_KEYS,
  monthBuckets,
  parsePeriodParam,
  parseTrackingStartSetting,
  resolvePeriod,
  trackingStartFromSetting,
  type Window,
} from "./period";
import { dayStartFromKey, tbilisiDayKey } from "./tbilisi";

const iso = (d: Date) => d.toISOString();
const span = (w: Window) => w.lt.getTime() - w.gte.getTime();
const H = 3_600_000;
const D = 24 * H;

// 2026-10-30 14:00 in Tbilisi — the day the dashboard was planned.
const NOW = new Date("2026-10-30T10:00:00Z");
const TRACKING = dayStartFromKey(DEFAULT_TRACKING_START_KEY); // 2026-10-23T20:00Z

test("?p= wins, legacy ?range= maps 7/30/90, anything else is 30 days", () => {
  assert.equal(parsePeriodParam(undefined), "30d");
  assert.equal(parsePeriodParam("7d"), "7d");
  assert.equal(parsePeriodParam("MTD"), "mtd");
  assert.equal(parsePeriodParam(["today", "90d"]), "today");
  assert.equal(parsePeriodParam("garbage"), "30d");
  assert.equal(parsePeriodParam(undefined, "7"), "7d");
  assert.equal(parsePeriodParam(undefined, "90"), "90d");
  assert.equal(parsePeriodParam(undefined, "14"), "30d"); // the retired option
  assert.equal(parsePeriodParam(undefined, "constructor"), "30d"); // no prototype lookups
  assert.equal(parsePeriodParam("90d", "7"), "90d");
  assert.equal(parsePeriodParam("nope", "7"), "7d");
  assert.equal(parsePeriodParam(null, null), "30d");
});

test("event windows are equal length, current and prior, for every fixed period", () => {
  for (const key of PERIOD_KEYS) {
    if (key === "mtd") continue;
    const p = resolvePeriod(key, NOW);
    assert.equal(span(p.event.current), span(p.event.prior), key);
    assert.equal(iso(p.event.current.lt), iso(NOW), key);
    assert.equal(p.event.prior.lt.getTime(), p.event.current.gte.getTime() + span(p.event.current) - p.days * D, key);
  }
});

test("today compares with yesterday up to the same hour, and hides day-family deltas", () => {
  const p = resolvePeriod("today", NOW);
  assert.equal(iso(p.event.current.gte), "2026-10-29T20:00:00.000Z");
  assert.equal(iso(p.event.prior.gte), "2026-10-28T20:00:00.000Z");
  assert.equal(iso(p.event.prior.lt), "2026-10-29T10:00:00.000Z");
  assert.equal(p.showDayDelta, false);
  assert.equal(p.days, 1);
  assert.deepEqual(p.day.adDays.current, { from: "2026-10-30", toExclusive: "2026-10-31", days: 1 });
  assert.deepEqual(p.day.adDays.prior, { from: "2026-10-29", toExclusive: "2026-10-30", days: 1 });
});

test("7d and 30d: start N-1 days before today; the day prior is N whole days", () => {
  const week = resolvePeriod("7d", NOW);
  assert.equal(week.startKey, "2026-10-24");
  assert.equal(week.days, 7);
  assert.equal(week.showDayDelta, true);
  assert.deepEqual(week.day.adDays.current, { from: "2026-10-24", toExclusive: "2026-10-31", days: 7 });
  assert.deepEqual(week.day.adDays.prior, { from: "2026-10-17", toExclusive: "2026-10-24", days: 7 });
  assert.equal(iso(week.day.prior.lt), iso(week.start));

  const month = resolvePeriod("30d", NOW);
  assert.equal(month.startKey, "2026-10-01");
  assert.equal(month.days, 30);
  assert.equal(month.day.adDays.prior.days, 30);
});

test("mtd on Mar 31 compares against all of February, never spilling into March", () => {
  for (const [nowIso, febDays] of [
    ["2026-03-31T11:00:00Z", 28],
    ["2028-03-31T11:00:00Z", 29],
  ] as const) {
    const p = resolvePeriod("mtd", new Date(nowIso));
    assert.equal(p.startKey, nowIso.slice(0, 8) + "01");
    assert.equal(p.days, 31);
    const feb1 = dayStartFromKey(`${nowIso.slice(0, 4)}-02-01`);
    assert.equal(iso(p.event.prior.gte), iso(feb1));
    assert.equal(iso(p.event.prior.lt), iso(p.start)); // clamped to 1 Mar
    assert.equal(p.day.adDays.prior.days, febDays);
    assert.equal(p.day.adDays.prior.toExclusive, `${nowIso.slice(0, 4)}-03-01`);
  }
  // Early in the month the prior is last month up to the same point.
  const early = resolvePeriod("mtd", new Date("2026-11-03T08:00:00Z")); // 12:00 on 3 Nov
  assert.equal(span(early.event.current), span(early.event.prior));
  assert.equal(iso(early.event.prior.gte), "2026-09-30T20:00:00.000Z");
});

test("the Tbilisi midnight boundary decides which day 'today' is", () => {
  const before = resolvePeriod("today", new Date("2026-10-29T19:59:59Z"));
  const after = resolvePeriod("today", new Date("2026-10-29T20:00:00Z"));
  assert.equal(before.todayKey, "2026-10-29");
  assert.equal(after.todayKey, "2026-10-30");
  assert.equal(span(after.event.current), 0); // a window can be empty, never inverted
});

test("tracking start (24 Oct): 7d starts exactly on it but its prior is hidden", () => {
  const p = resolvePeriod("7d", NOW, TRACKING);
  assert.equal(p.clipped, false);
  assert.equal(p.priorClipped, true);
  assert.equal(iso(p.event.current.gte), iso(TRACKING));
  // The clipped prior collapses to an empty window at the tracking start.
  assert.equal(span(p.event.prior), 0);
  assert.equal(p.day.adDays.prior.days, 0);
});

test("tracking start: 30d is clipped (orders and both sides of mixed figures), prior hidden", () => {
  const p = resolvePeriod("30d", NOW, TRACKING);
  assert.equal(p.clipped, true);
  assert.equal(p.priorClipped, true);
  assert.equal(iso(p.event.current.gte), "2026-10-23T20:00:00.000Z");
  assert.equal(iso(p.day.current.gte), "2026-10-23T20:00:00.000Z");
  assert.deepEqual(p.day.adDays.current, { from: "2026-10-24", toExclusive: "2026-10-31", days: 7 });
  // Raw windows stay available for figures that never touch orders.
  assert.equal(p.unclipped.day.adDays.current.from, "2026-10-01");
  assert.equal(iso(p.unclipped.event.current.gte), "2026-09-30T20:00:00.000Z");
  assert.equal(p.trackingStartKey, "2026-10-24");
});

test("tracking start: today vs yesterday stays visible; a week later 7d deltas come back", () => {
  const today = resolvePeriod("today", NOW, TRACKING);
  assert.equal(today.clipped, false);
  assert.equal(today.priorClipped, false);

  const later = resolvePeriod("7d", new Date("2026-11-06T10:00:00Z"), TRACKING);
  assert.equal(later.startKey, "2026-10-31");
  assert.equal(later.day.adDays.prior.from, "2026-10-24");
  assert.equal(later.priorClipped, false);
});

test("tracking start is floored to its Tbilisi day and never later than today", () => {
  // 01:00 Tbilisi on the 24th is 21:00Z on the 23rd: still the 24th.
  const p = resolvePeriod("30d", NOW, new Date("2026-10-23T21:00:00Z"));
  assert.equal(p.trackingStartKey, "2026-10-24");
  const future = resolvePeriod("30d", NOW, new Date("2027-01-01T00:00:00Z"));
  assert.equal(future.trackingStartKey, "2026-10-30");
  assert.ok(future.event.current.gte.getTime() <= future.event.current.lt.getTime());
  const none = resolvePeriod("30d", NOW, null);
  assert.equal(none.clipped, false);
  assert.equal(none.priorClipped, false);
  assert.equal(none.trackingStart, null);
});

test("daily chart: max(period, 14) days ending today; today partial; context days flagged", () => {
  const week = resolvePeriod("7d", NOW, TRACKING);
  assert.equal(week.chart.unit, "day");
  assert.equal(week.chart.buckets.length, 14);
  const last = week.chart.buckets.at(-1)!;
  assert.equal(last.key, "2026-10-30");
  assert.equal(last.partial, true);
  assert.equal(iso(last.lt), iso(NOW));
  assert.equal(last.label, "30 ოქტ");
  assert.equal(week.chart.buckets.filter((b) => b.inPeriod).length, 7);
  assert.equal(week.chart.buckets.filter((b) => b.partial).length, 1);
  // 17-23 Oct are before tracking: no orders can exist there.
  assert.deepEqual(
    week.chart.buckets.filter((b) => b.beforeTracking).map((b) => b.key),
    ["2026-10-17", "2026-10-18", "2026-10-19", "2026-10-20", "2026-10-21", "2026-10-22", "2026-10-23"],
  );

  const today = resolvePeriod("today", NOW);
  assert.equal(today.chart.buckets.length, 14);
  assert.equal(today.chart.buckets.filter((b) => b.inPeriod).length, 1);
  assert.equal(resolvePeriod("30d", NOW).chart.buckets.length, 30);
});

test("90d charts ISO weeks: first cut at the period start, last cut at now", () => {
  const p = resolvePeriod("90d", NOW, TRACKING);
  assert.equal(p.chart.unit, "week");
  const { buckets } = p.chart;
  assert.equal(p.startKey, "2026-08-02"); // a Sunday
  assert.equal(buckets[0].key, "2026-07-27");
  assert.equal(iso(buckets[0].gte), iso(p.start));
  assert.equal(buckets[0].partial, true);
  assert.equal(buckets.at(-1)!.key, "2026-10-26");
  assert.equal(iso(buckets.at(-1)!.lt), iso(NOW));
  assert.equal(buckets.at(-1)!.partial, true);
  for (let i = 1; i < buckets.length; i++) {
    assert.equal(iso(buckets[i].gte), iso(buckets[i - 1].lt), "weeks tile the period without gaps");
  }
  assert.ok(buckets.every((b) => b.inPeriod));
  // The week of 19 Oct straddles the 24 Oct start: it is NOT before tracking; the one before is.
  assert.equal(buckets.find((b) => b.key === "2026-10-19")!.beforeTracking, false);
  assert.equal(buckets.find((b) => b.key === "2026-10-12")!.beforeTracking, true);
  assert.equal(tbilisiDayKey(buckets[0].gte), "2026-08-02");
});

test("monthly buckets start in the tracking month, at the tracking day", () => {
  assert.deepEqual(
    monthBuckets(NOW, 6, TRACKING).map((b) => [b.key, iso(b.gte), iso(b.lt), b.partial]),
    [["2026-10", "2026-10-23T20:00:00.000Z", iso(NOW), true]],
  );
  const later = monthBuckets(new Date("2027-01-15T10:00:00Z"), 6, TRACKING);
  assert.deepEqual(
    later.map((b) => b.key),
    ["2026-10", "2026-11", "2026-12", "2027-01"],
  );
  assert.deepEqual(
    later.map((b) => b.partial),
    [true, false, false, true],
  );
  assert.equal(later[1].label, "ნოე");
  assert.equal(later[1].longLabel, "ნოემბერი 2026");
  assert.equal(monthBuckets(new Date("2027-06-15T10:00:00Z"), 3, TRACKING).length, 3);
  assert.equal(monthBuckets(NOW, 3, null).length, 3);
});

test("the tracking-start setting is read tolerantly, defaulting to the 24 Oct cutover", () => {
  assert.equal(parseTrackingStartSetting("2026-10-24"), "2026-10-24");
  assert.equal(parseTrackingStartSetting("2026-10-23T21:00:00.000Z"), "2026-10-24");
  assert.equal(parseTrackingStartSetting({ start: "2026-11-01" }), "2026-11-01");
  assert.equal(parseTrackingStartSetting("2026-02-30"), null);
  assert.equal(parseTrackingStartSetting("soon"), null);
  assert.equal(parseTrackingStartSetting(42), null);
  assert.equal(iso(trackingStartFromSetting(undefined)), "2026-10-23T20:00:00.000Z");
  assert.equal(iso(trackingStartFromSetting("2026-11-01")), "2026-10-31T20:00:00.000Z");
});
