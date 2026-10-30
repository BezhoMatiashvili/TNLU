import { HOME_LABELS, KA_MONTHS_LONG, KA_MONTHS_SHORT } from "./labels";
import { TBILISI_OFFSET_MS, isDayKey, tbilisiDayKey } from "./tbilisi";

/**
 * Number and date formatting for the Home dashboard: GEL with a "₾" suffix and en-US digit
 * grouping (the owner's own convention, "1,234 ₾"), Georgian dates and units. Pure and
 * TZ-independent: dates are placed on the Tbilisi calendar by offset arithmetic, and month
 * names come from labels.ts rather than Intl's "ka" data, which differs between ICU builds.
 *
 * Unknown is never zero: null, undefined and NaN all render as "—", so a missing cost or a
 * missing exchange rate can't masquerade as "0 ₾". The three older formatGel helpers
 * elsewhere in the app are left alone; this one is the dashboard's.
 */

/** Non-breaking space between a number and its unit: "1,234 ₾" never wraps apart on a phone. */
export const NBSP = " ";
export const GEL_SIGN = "₾";
export const DASH = "—";
/** A real minus sign: the hyphen-minus reads as a dash next to "₾". */
const MINUS = "−";

const INT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const TWO = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const FOUR = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 });
const COMPACT = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

function isNum(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * The digits of a money amount, unsigned: whole units from 100 up (a dashboard reads
 * "248 ₾", not "248.33 ₾"), cents below that so rate-card figures like 5.50 survive.
 */
function moneyDigits(abs: number): { text: string; isZero: boolean } {
  if (abs >= 100) return { text: INT.format(Math.round(abs)), isZero: false };
  const rounded = round2(abs);
  return { text: Number.isInteger(rounded) ? INT.format(rounded) : TWO.format(rounded), isZero: rounded === 0 };
}

function withSign(text: string, negative: boolean, plus = false): string {
  if (negative) return MINUS + text;
  return plus ? `+${text}` : text;
}

/** "1,234 ₾", "250 ₾", "5.50 ₾", "−180 ₾"; "—" when unknown. */
export function formatGel(amount: number | null | undefined): string {
  if (!isNum(amount)) return DASH;
  const { text, isZero } = moneyDigits(Math.abs(amount));
  return `${withSign(text, amount < 0 && !isZero)}${NBSP}${GEL_SIGN}`;
}

/** Like formatGel but always signed: "+1,234 ₾" / "−180 ₾" / "0 ₾". For waterfall steps and changes. */
export function formatSignedGel(amount: number | null | undefined): string {
  if (!isNum(amount)) return DASH;
  const { text, isZero } = moneyDigits(Math.abs(amount));
  return `${withSign(text, amount < 0 && !isZero, amount > 0 && !isZero)}${NBSP}${GEL_SIGN}`;
}

/** Chart ticks: "850 ₾", "1.2K ₾", "−3K ₾". */
export function formatGelCompact(amount: number | null | undefined): string {
  if (!isNum(amount)) return DASH;
  const text = COMPACT.format(Math.abs(amount));
  return `${withSign(text, amount < 0 && text !== "0")}${NBSP}${GEL_SIGN}`;
}

/** Ad spend in the ad account's own currency: "$30.37", "$1,043", "−$5.00". */
export function formatUsd(amount: number | null | undefined): string {
  if (!isNum(amount)) return DASH;
  const abs = Math.abs(amount);
  const text = abs >= 100 ? INT.format(Math.round(abs)) : TWO.format(round2(abs));
  return withSign(`$${text}`, amount < 0 && Number(text.replace(/,/g, "")) !== 0);
}

/** Any currency: GEL and USD get the dashboard's formats, anything else Intl's narrow symbol. */
export function formatMoney(amount: number | null | undefined, currency: string): string {
  if (!isNum(amount)) return DASH;
  const code = currency.toUpperCase();
  if (code === "GEL") return formatGel(amount);
  if (code === "USD") return formatUsd(amount);
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: code,
      currencyDisplay: "narrowSymbol",
      maximumFractionDigits: Math.abs(amount) >= 100 ? 0 : 2,
    })
      .format(amount)
      .replace("-", MINUS);
  } catch {
    // An ad account currency Intl doesn't know: still show the amount, never hide spend.
    return `${withSign(TWO.format(Math.abs(amount)), amount < 0)}${NBSP}${code}`;
  }
}

/** An exchange rate as published (NBG gives 4 decimals): "2.5957 ₾". */
export function formatRate(gelPerUnit: number | null | undefined): string {
  if (!isNum(gelPerUnit)) return DASH;
  return `${FOUR.format(gelPerUnit)}${NBSP}${GEL_SIGN}`;
}

/** Counts: "1,234". */
export function formatCount(value: number | null | undefined): string {
  if (!isNum(value)) return DASH;
  const rounded = Math.round(value);
  return withSign(INT.format(Math.abs(rounded)), rounded < 0);
}

/**
 * A ratio as a percentage: 0.375 -> "38%", 0.042 -> "4.2%", 0 -> "0%". One decimal below
 * 10% (where it carries information at this business's volumes), none above.
 */
export function formatPct(ratio: number | null | undefined, digits?: number): string {
  if (!isNum(ratio)) return DASH;
  const pct = ratio * 100;
  let text = Math.abs(pct).toFixed(digits ?? (Math.abs(pct) < 10 ? 1 : 0));
  if (text.includes(".")) text = text.replace(/\.?0+$/, "");
  return `${withSign(text, pct < 0 && Number(text) !== 0)}%`;
}

/** "11 დღე", "2.5 დღე" (one decimal under ten days). */
export function formatDays(days: number | null | undefined): string {
  if (!isNum(days)) return DASH;
  let text = Math.abs(days) < 10 ? Math.abs(days).toFixed(1).replace(/\.0$/, "") : INT.format(Math.round(Math.abs(days)));
  if (Number(text) === 0) text = "0";
  return `${withSign(text, days < 0 && text !== "0")}${NBSP}${HOME_LABELS.units.days}`;
}

/** A short age for list rows: "15 წთ", "26 სთ" (under two days), then "3 დღე". */
export function formatAgeShort(ms: number | null | undefined): string {
  if (!isNum(ms)) return DASH;
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  const { units } = HOME_LABELS;
  if (minutes < 60) return `${minutes}${NBSP}${units.minutes}`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}${NBSP}${units.hours}`;
  return `${Math.floor(hours / 24)}${NBSP}${units.days}`;
}

/** "15 წთ-ის წინ", "3 სთ-ის წინ", "2 დღის წინ", or "ახლახან" under a minute. */
export function formatAgo(ms: number | null | undefined): string {
  if (!isNum(ms)) return DASH;
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  const { ago } = HOME_LABELS;
  if (minutes < 1) return ago.justNow;
  if (minutes < 60) return ago.minutes(minutes);
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return ago.hours(hours);
  return ago.days(Math.floor(hours / 24));
}

/**
 * The Tbilisi day key of a Date, a day key, or an ISO timestamp (the shape dates take in
 * view models); null when it is none of those.
 */
function dayKeyOf(value: Date | string): string | null {
  if (typeof value === "string") {
    if (isDayKey(value)) return value;
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : tbilisiDayKey(parsed);
  }
  return Number.isNaN(value.getTime()) ? null : tbilisiDayKey(value);
}

/** "30 ოქტ" (Tbilisi calendar), or "30 ოქტ 2026" with the year. */
export function formatShortDate(value: Date | string | null | undefined, opts: { withYear?: boolean } = {}): string {
  if (value == null) return DASH;
  const key = dayKeyOf(value);
  if (!key) return DASH;
  const [year, month, day] = key.split("-").map(Number);
  const text = `${day}${NBSP}${KA_MONTHS_SHORT[month - 1]}`;
  return opts.withYear ? `${text} ${year}` : text;
}

/** "ოქტ" for "2026-10" (or "ოქტ 2026" with the year). */
export function formatMonthShort(monthKey: string, opts: { withYear?: boolean } = {}): string {
  const m = /^(\d{4})-(\d{2})$/.exec(monthKey);
  const index = m ? Number(m[2]) - 1 : -1;
  if (!m || index < 0 || index > 11) return DASH;
  return opts.withYear ? `${KA_MONTHS_SHORT[index]} ${m[1]}` : KA_MONTHS_SHORT[index];
}

/** "ოქტომბერი 2026" for "2026-10". */
export function formatMonthLong(monthKey: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(monthKey);
  const index = m ? Number(m[2]) - 1 : -1;
  if (!m || index < 0 || index > 11) return DASH;
  return `${KA_MONTHS_LONG[index]} ${m[1]}`;
}

/** Tbilisi wall-clock time, 24-hour: "14:05". */
export function formatTime(value: Date | string | null | undefined): string {
  if (value == null) return DASH;
  const at = typeof value === "string" ? new Date(value) : value;
  if (Number.isNaN(at.getTime())) return DASH;
  const local = new Date(at.getTime() + TBILISI_OFFSET_MS);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}`;
}

/** "30 ოქტ, 14:05". */
export function formatDateTime(value: Date | string | null | undefined): string {
  const date = formatShortDate(value);
  return date === DASH ? DASH : `${date}, ${formatTime(value)}`;
}
