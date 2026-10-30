import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DASH,
  NBSP,
  formatAgeShort,
  formatAgo,
  formatCount,
  formatDateTime,
  formatDays,
  formatGel,
  formatGelCompact,
  formatMoney,
  formatMonthLong,
  formatMonthShort,
  formatPct,
  formatRate,
  formatShortDate,
  formatSignedGel,
  formatTime,
  formatUsd,
} from "./format";
import { KA_MONTHS_SHORT } from "./labels";

/** Tests read NBSP as a plain space so expectations stay legible. */
const plain = (s: string) => s.replaceAll(NBSP, " ");

test("GEL: grouped, ₾ after, cents only under 100, a real minus sign", () => {
  assert.equal(plain(formatGel(1234)), "1,234 ₾");
  assert.equal(plain(formatGel(1234.56)), "1,235 ₾");
  assert.equal(plain(formatGel(250)), "250 ₾");
  assert.equal(plain(formatGel(5.5)), "5.50 ₾");
  assert.equal(plain(formatGel(30)), "30 ₾");
  assert.equal(plain(formatGel(-180)), "−180 ₾");
  assert.equal(plain(formatGel(-0.001)), "0 ₾", "no minus on a rounded zero");
  assert.equal(formatGel(1234).includes(NBSP), true, "number and ₾ never wrap apart");
});

test("unknown is never zero", () => {
  for (const f of [formatGel, formatSignedGel, formatGelCompact, formatUsd, formatCount, formatPct, formatDays, formatRate]) {
    assert.equal(f(null), DASH, f.name);
    assert.equal(f(undefined), DASH, f.name);
    assert.equal(f(Number.NaN), DASH, f.name);
  }
  assert.equal(formatMoney(null, "USD"), DASH);
  assert.equal(formatShortDate(null), DASH);
  assert.equal(formatShortDate("not a date"), DASH);
  assert.equal(formatTime(undefined), DASH);
  assert.equal(formatDateTime(null), DASH);
});

test("signed and compact GEL", () => {
  assert.equal(plain(formatSignedGel(1234)), "+1,234 ₾");
  assert.equal(plain(formatSignedGel(-7.5)), "−7.50 ₾");
  assert.equal(plain(formatSignedGel(0)), "0 ₾");
  assert.equal(plain(formatGelCompact(1200)), "1.2K ₾");
  assert.equal(plain(formatGelCompact(850)), "850 ₾");
  assert.equal(plain(formatGelCompact(0)), "0 ₾");
  assert.equal(plain(formatGelCompact(-3000)), "−3K ₾");
});

test("USD and other ad currencies", () => {
  assert.equal(formatUsd(30.37), "$30.37");
  assert.equal(formatUsd(1042.58), "$1,043");
  assert.equal(formatUsd(-5), "−$5.00");
  assert.equal(formatUsd(-0.001), "$0.00");
  assert.equal(formatMoney(30.37, "usd"), "$30.37");
  assert.equal(plain(formatMoney(250, "GEL")), "250 ₾");
  assert.equal(formatMoney(12, "EUR"), "€12.00");
  assert.equal(plain(formatMoney(12, "XYZ1")), "12.00 XYZ1", "an unknown code still shows the amount");
  assert.equal(plain(formatRate(2.5957)), "2.5957 ₾");
  assert.equal(plain(formatRate(2.7)), "2.70 ₾");
});

test("counts and percentages", () => {
  assert.equal(formatCount(1234.4), "1,234");
  assert.equal(formatCount(-3), "−3");
  assert.equal(formatPct(0.375), "38%");
  assert.equal(formatPct(0.042), "4.2%");
  assert.equal(formatPct(0.05), "5%");
  assert.equal(formatPct(0), "0%");
  assert.equal(formatPct(-0.12), "−12%");
  assert.equal(formatPct(1 / 3, 2), "33.33%");
  assert.equal(formatPct(-0.0001), "0%");
});

test("days and ages in Georgian", () => {
  assert.equal(plain(formatDays(11)), "11 დღე");
  assert.equal(plain(formatDays(2.5)), "2.5 დღე");
  assert.equal(plain(formatDays(2)), "2 დღე");
  assert.equal(plain(formatDays(0.01)), "0 დღე");
  const MIN = 60_000;
  assert.equal(plain(formatAgeShort(15 * MIN)), "15 წთ");
  assert.equal(plain(formatAgeShort(26 * 60 * MIN)), "26 სთ");
  assert.equal(plain(formatAgeShort(72 * 60 * MIN)), "3 დღე");
  assert.equal(formatAgo(10_000), "ახლახან");
  assert.equal(formatAgo(15 * MIN), "15 წთ-ის წინ");
  assert.equal(formatAgo(3 * 60 * MIN), "3 სთ-ის წინ");
  assert.equal(formatAgo(50 * 60 * MIN), "2 დღის წინ", "დღე takes the genitive დღის");
});

test("Georgian short dates on the Tbilisi calendar", () => {
  assert.equal(plain(formatShortDate("2026-10-30")), "30 ოქტ");
  assert.equal(plain(formatShortDate(new Date("2026-10-29T20:00:00Z"))), "30 ოქტ", "Tbilisi midnight is already the 30th");
  assert.equal(plain(formatShortDate(new Date("2026-10-29T19:59:59Z"))), "29 ოქტ");
  assert.equal(plain(formatShortDate("2026-10-29T20:00:00.000Z")), "30 ოქტ", "ISO strings from view models");
  assert.equal(plain(formatShortDate("2026-01-05", { withYear: true })), "5 იან 2026");
  for (let m = 1; m <= 12; m++) {
    const key = `2026-${String(m).padStart(2, "0")}-01`;
    assert.equal(plain(formatShortDate(key)), `1 ${KA_MONTHS_SHORT[m - 1]}`);
  }
  assert.equal(formatMonthShort("2026-10"), "ოქტ");
  assert.equal(formatMonthShort("2026-10", { withYear: true }), "ოქტ 2026");
  assert.equal(formatMonthLong("2026-11"), "ნოემბერი 2026");
  assert.equal(formatMonthShort("2026-13"), DASH);
});

test("time of day is Tbilisi wall-clock, whatever the server's TZ", () => {
  assert.equal(formatTime(new Date("2026-10-30T10:05:00Z")), "14:05");
  assert.equal(formatTime("2026-10-29T20:00:00.000Z"), "00:00");
  assert.equal(plain(formatDateTime(new Date("2026-10-30T10:05:00Z"))), "30 ოქტ, 14:05");
});
