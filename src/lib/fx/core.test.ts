import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_NBG_STALE_DAYS,
  addDays,
  buildFxBook,
  convertDaily,
  daysBetween,
  fxCoverage,
  isDayKey,
  parseFxRatesDoc,
  parseFxSettingsDoc,
  parseFxStatusDoc,
  planFxFetches,
  rateFor,
  ratesFromAnswer,
  tbilisiDayKey,
} from "./core";

// 2026-10-30 is a Friday; 31 Oct / 1 Nov the weekend.
const book = (rates: Record<string, Record<string, number>>, manual: Record<string, number> = {}) =>
  buildFxBook(rates, manual);

test("day keys: Tbilisi midnight is 20:00 UTC, and arithmetic crosses months and years", () => {
  assert.equal(tbilisiDayKey(new Date("2026-10-29T19:59:59.999Z")), "2026-10-29");
  assert.equal(tbilisiDayKey(new Date("2026-10-29T20:00:00.000Z")), "2026-10-30");
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(addDays("2026-03-01", -1), "2026-02-28");
  assert.equal(daysBetween("2026-10-24", "2026-10-30"), 6);
  assert.equal(daysBetween("2026-10-30", "2026-10-24"), -6);
  assert.equal(isDayKey("2026-02-29"), false);
  assert.equal(isDayKey("2028-02-29"), true);
  assert.equal(isDayKey("2026-10-30T00:00:00Z"), false);
});

test("GEL needs no rate, in any letter case", () => {
  const empty = book({});
  assert.deepEqual(rateFor(empty, "GEL", "2026-10-30"), { gelPerUnit: 1, source: "identity", rateDay: null, staleDays: null });
  assert.equal(rateFor(empty, " gel ", "2026-10-30").gelPerUnit, 1);
});

test("a day uses its own NBG rate, and the weekend carries Friday's", () => {
  const b = book({ USD: { "2026-10-29": 2.5957, "2026-10-30": 2.6012 } });
  assert.deepEqual(rateFor(b, "USD", "2026-10-30"), { gelPerUnit: 2.6012, source: "nbg", rateDay: "2026-10-30", staleDays: 0 });
  assert.deepEqual(rateFor(b, "usd", "2026-11-01"), { gelPerUnit: 2.6012, source: "nbg", rateDay: "2026-10-30", staleDays: 2 });
  assert.equal(rateFor(b, "USD", "2026-10-29").gelPerUnit, 2.5957);
});

test("never a rate from a later day: no look-ahead", () => {
  const b = book({ USD: { "2026-10-31": 2.61 } });
  const r = rateFor(b, "USD", "2026-10-30");
  assert.equal(r.gelPerUnit, null);
  assert.equal(r.source, null);
});

test("NBG more than 7 days old gives way to a manual rate; exactly 7 does not", () => {
  const rates = { USD: { "2026-10-20": 2.55 } };
  const withManual = book(rates, { USD: 2.7 });
  assert.equal(rateFor(withManual, "USD", addDays("2026-10-20", MAX_NBG_STALE_DAYS)).source, "nbg");
  assert.deepEqual(rateFor(withManual, "USD", "2026-10-30"), { gelPerUnit: 2.7, source: "manual", rateDay: null, staleDays: null });
});

test("a stale NBG rate with no manual rate is still used, and says how stale it is", () => {
  const r = rateFor(book({ USD: { "2026-10-20": 2.55 } }), "USD", "2026-10-30");
  assert.deepEqual(r, { gelPerUnit: 2.55, source: "nbg", rateDay: "2026-10-20", staleDays: 10 });
});

test("before the first NBG rate the manual rate applies; with neither the day is missing", () => {
  const b = book({ USD: { "2026-10-29": 2.5957 } }, { USD: 2.7 });
  assert.equal(rateFor(b, "USD", "2025-01-15").source, "manual");
  assert.equal(rateFor(book({}), "USD", "2026-10-30").gelPerUnit, null);
  assert.equal(rateFor(b, "EUR", "2026-10-30").gelPerUnit, null);
  assert.equal(rateFor(b, "USD", "30/10/2026").gelPerUnit, null);
});

test("the book drops malformed entries and sorts days", () => {
  const b = buildFxBook(
    { usd: { "2026-10-30": 2.6, "2026-10-28": 2.59, "2026-13-01": 2.6, "2026-10-29": 0 }, US: { "2026-10-30": 2.6 } },
    { usd: 2.7, GEL: 1, EUR: 500 },
  );
  assert.deepEqual(b.nbg, {
    USD: [
      { day: "2026-10-28", gelPerUnit: 2.59 },
      { day: "2026-10-30", gelPerUnit: 2.6 },
    ],
  });
  assert.deepEqual(b.manual, { USD: 2.7 });
});

test("convertDaily adds lari day by day, sums repeated rows, keeps currencies apart", () => {
  const b = book({ USD: { "2026-10-29": 2.6, "2026-10-30": 2.7 }, EUR: { "2026-10-29": 3 } });
  const r = convertDaily(
    [
      { day: "2026-10-29", currency: "USD", amount: 10 },
      { day: "2026-10-29", currency: "usd", amount: 5 },
      { day: "2026-10-30", currency: "USD", amount: 2 },
      { day: "2026-10-29", currency: "EUR", amount: 1 },
      { day: "2026-10-30", currency: "GEL", amount: 4 },
    ],
    b,
  );
  // 15×2.6 + 2×2.7 + 1×3 + 4 = 39 + 5.4 + 3 + 4
  assert.equal(r.gel, 51.4);
  assert.deepEqual(r.native, { EUR: 1, USD: 17, GEL: 4 });
  assert.deepEqual(
    r.days.map((d) => [d.day, d.currency, d.amount, d.gel, d.source]),
    [
      ["2026-10-29", "EUR", 1, 3, "nbg"],
      ["2026-10-29", "USD", 15, 39, "nbg"],
      ["2026-10-30", "GEL", 4, 4, "identity"],
      ["2026-10-30", "USD", 2, 5.4, "nbg"],
    ],
  );
  assert.deepEqual(r.quality.missing, []);
  assert.deepEqual(r.days[3], {
    day: "2026-10-30",
    currency: "USD",
    amount: 2,
    gel: 5.4,
    source: "nbg",
    rateDay: "2026-10-30",
    staleDays: 0,
  });
  // GEL converts at 1 but is never "the latest rate" the caption shows.
  assert.deepEqual(r.quality.latestRate, { day: "2026-10-30", currency: "USD", gelPerUnit: 2.7, source: "nbg", rateDay: "2026-10-30" });
  assert.equal(convertDaily([{ day: "2026-10-30", currency: "GEL", amount: 4 }], b).quality.latestRate, null);
});

test("one day without a rate makes the lari total unknown — never 0 — but keeps the dollars", () => {
  const r = convertDaily(
    [
      { day: "2026-10-28", currency: "USD", amount: 3 },
      { day: "2026-10-30", currency: "USD", amount: 2 },
    ],
    book({ USD: { "2026-10-30": 2.7 } }),
  );
  assert.equal(r.gel, null);
  assert.deepEqual(r.native, { USD: 5 });
  assert.deepEqual(r.quality.missing, [{ day: "2026-10-28", currency: "USD" }]);
  assert.equal(r.days[0].gel, null);
  assert.equal(r.days[1].gel, 5.4);
});

test("a day with no spend needs no rate", () => {
  const r = convertDaily(
    [
      { day: "2026-09-01", currency: "USD", amount: 0 },
      { day: "2026-10-30", currency: "USD", amount: 2 },
    ],
    book({ USD: { "2026-10-30": 2.7 } }),
  );
  assert.equal(r.gel, 5.4);
  assert.deepEqual(r.quality.missing, []);
  assert.equal(r.days[0].gel, 0);
});

test("quality counts manual and stale days and remembers the latest rate", () => {
  const b = book({ USD: { "2026-10-01": 2.5, "2026-10-20": 2.6 } }, {});
  const r = convertDaily(
    [
      { day: "2026-10-21", currency: "USD", amount: 1 },
      { day: "2026-10-30", currency: "USD", amount: 1 },
    ],
    b,
  );
  assert.equal(r.quality.maxStaleDays, 10);
  assert.equal(r.quality.staleNbgDays, 1);
  assert.equal(r.quality.manualDays, 0);
  assert.deepEqual(r.quality.latestRate, { day: "2026-10-30", currency: "USD", gelPerUnit: 2.6, source: "nbg", rateDay: "2026-10-20" });

  const m = convertDaily([{ day: "2026-10-30", currency: "USD", amount: 1 }], book({ USD: { "2026-10-20": 2.6 } }, { USD: 2.7 }));
  assert.equal(m.quality.manualDays, 1);
  assert.equal(m.gel, 2.7);
});

test("a non-finite amount is an unknown day, not a zero", () => {
  const r = convertDaily([{ day: "2026-10-30", currency: "USD", amount: Number.NaN }], book({ USD: { "2026-10-30": 2.7 } }));
  assert.equal(r.gel, null);
  assert.equal(r.quality.missing.length, 1);
});

test("coverage sorts spend days by how they convert", () => {
  const b = book({ USD: { "2026-10-01": 2.5, "2026-10-28": 2.6 } });
  assert.deepEqual(fxCoverage(b, "USD", ["2026-09-01", "2026-10-15", "2026-10-29", "2026-10-29"]), {
    spendDays: 3,
    nbg: 1,
    staleNbg: 1,
    manual: 0,
    missing: 1,
  });
  assert.equal(fxCoverage(book({}, { USD: 2.7 }), "USD", ["2026-10-29"]).manual, 1);
});

test("the fetch plan: days with spend plus today, newest first, nothing already stored", () => {
  const plan = planFxFetches({
    currencies: ["USD", "GEL", "usd"],
    spendDays: { USD: ["2026-10-28", "2026-10-29", "2025-01-01", "2026-10-31"] },
    rates: { USD: { "2026-10-29": 2.6 } },
    noRate: {},
    fromDay: "2026-07-01",
    today: "2026-10-30",
    now: new Date("2026-10-30T08:00:00Z"),
  });
  assert.deepEqual(plan, [
    { currency: "USD", day: "2026-10-30" },
    { currency: "USD", day: "2026-10-28" },
  ]);
});

test("a past day NBG had no rate for waits a week; today is always asked again", () => {
  const now = new Date("2026-10-30T08:00:00Z");
  const input = {
    currencies: ["USD"],
    spendDays: { USD: ["2026-10-25", "2026-10-30"] },
    rates: {},
    fromDay: "2026-07-01",
    today: "2026-10-30",
    now,
  };
  const recently = planFxFetches({
    ...input,
    noRate: { USD: { "2026-10-25": "2026-10-28T08:00:00Z", "2026-10-30": "2026-10-30T02:00:00Z" } },
  });
  assert.deepEqual(recently, [{ currency: "USD", day: "2026-10-30" }]);
  const weekAgo = planFxFetches({ ...input, noRate: { USD: { "2026-10-25": "2026-10-22T08:00:00Z" } } });
  assert.deepEqual(weekAgo.map((t) => t.day), ["2026-10-30", "2026-10-25"]);
});

test("an answer for a past weekend day covers that day and records the rate's own day", () => {
  const r = ratesFromAnswer(
    { currency: "USD", day: "2026-11-01" },
    [{ currency: "USD", gelPerUnit: 2.61, validFrom: "2026-10-31" }],
    "2026-11-03",
  );
  assert.equal(r.covered, true);
  assert.deepEqual(r.entries, [
    { currency: "USD", day: "2026-10-31", gelPerUnit: 2.61 },
    { currency: "USD", day: "2026-11-01", gelPerUnit: 2.61 },
  ]);
});

test("today is covered only by today's own rate — yesterday's answer is not frozen in", () => {
  const early = ratesFromAnswer(
    { currency: "USD", day: "2026-10-30" },
    [{ currency: "USD", gelPerUnit: 2.6, validFrom: "2026-10-29" }],
    "2026-10-30",
  );
  assert.equal(early.covered, false);
  assert.deepEqual(early.entries, [{ currency: "USD", day: "2026-10-29", gelPerUnit: 2.6 }]);

  const published = ratesFromAnswer(
    { currency: "USD", day: "2026-10-30" },
    [{ currency: "USD", gelPerUnit: 2.62, validFrom: "2026-10-30" }],
    "2026-10-30",
  );
  assert.equal(published.covered, true);
  assert.deepEqual(published.entries, [{ currency: "USD", day: "2026-10-30", gelPerUnit: 2.62 }]);
});

test("a rate valid only from a later day never covers an earlier one, nor lands in the future", () => {
  const later = ratesFromAnswer(
    { currency: "USD", day: "2026-10-20" },
    [{ currency: "USD", gelPerUnit: 2.6, validFrom: "2026-10-21" }],
    "2026-10-30",
  );
  assert.equal(later.covered, false);
  assert.deepEqual(later.entries, [{ currency: "USD", day: "2026-10-21", gelPerUnit: 2.6 }]);

  const future = ratesFromAnswer(
    { currency: "USD", day: "2026-10-30" },
    [
      { currency: "USD", gelPerUnit: 2.63, validFrom: "2026-10-31" },
      { currency: "EUR", gelPerUnit: 3.1, validFrom: "2026-10-30" },
    ],
    "2026-10-30",
  );
  assert.equal(future.covered, false);
  assert.deepEqual(future.entries, []);
});

test("stored documents are read entry by entry, dropping only the bad ones", () => {
  assert.deepEqual(parseFxRatesDoc(null), { v: 1, rates: {} });
  assert.deepEqual(
    parseFxRatesDoc({ v: 1, rates: { usd: { "2026-10-30": 2.6, "2026-10-31": "2.6", x: 2.6 }, EURO: { "2026-10-30": 3 } } }),
    { v: 1, rates: { USD: { "2026-10-30": 2.6 } } },
  );
  assert.deepEqual(parseFxSettingsDoc({ manualGelPerUnit: { USD: 2.7, GEL: 1, EUR: 0.01 }, updatedAt: "2026-10-30T10:00:00Z" }), {
    manualGelPerUnit: { USD: 2.7 },
    updatedAt: "2026-10-30T10:00:00Z",
  });
  const status = parseFxStatusDoc({
    lastSuccessAt: "2026-10-30T10:00:00Z",
    lastErrorKind: "bogus",
    lastRun: { requested: 3, stored: -1 },
    noRate: { USD: { "2026-10-25": "2026-10-28T08:00:00Z", bad: "2026-10-28T08:00:00Z", "2026-10-26": "never" } },
  });
  assert.equal(status.lastSuccessAt, "2026-10-30T10:00:00Z");
  assert.equal(status.lastAttemptAt, null);
  assert.equal(status.lastErrorKind, null);
  assert.deepEqual(status.lastRun, { requested: 3, stored: 0, noRate: 0, failed: 0 });
  assert.deepEqual(status.noRate, { USD: { "2026-10-25": "2026-10-28T08:00:00Z" } });
});
