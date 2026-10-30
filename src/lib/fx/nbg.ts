import { z } from "zod";
import { isDayKey, isPlausibleRate, normalizeCurrency, type ParsedRate } from "./core";

/**
 * The National Bank of Georgia's official GEL rates — the rate Georgian accounting uses, so a
 * dollar of ad spend is valued the way the books would value it. One GET per currency per day:
 *
 *   GET https://nbg.gov.ge/gw/api/ct/monetarypolicy/currencies/en/json/?currencies=USD&date=2026-10-29
 *   → [{"date":"2026-10-29T00:00:00.000Z","currencies":[{"code":"USD","quantity":1,"rate":2.5957,
 *       "validFromDate":"2026-10-29T00:00:00.000Z", …}]}]
 *
 * `rate` is GEL per `quantity` units (1 for USD, but 100 or more for some currencies). The day a
 * rate belongs to is the date part of `validFromDate` (or of the entry's `date` when that is
 * absent): NBG writes the calendar day as UTC midnight, so it is read as text, never converted
 * through a timezone.
 *
 * Parsing is strict: a reply that doesn't have this shape throws instead of yielding a guess.
 * A wrong rate would silently skew every lari figure on Home; a thrown error shows up in Settings.
 */

export const NBG_RATES_URL = "https://nbg.gov.ge/gw/api/ct/monetarypolicy/currencies/en/json/";
const TIMEOUT_MS = 15_000;

export class NbgError extends Error {
  constructor(
    message: string,
    /** "network": no answer (incl. the timeout). "http"/"unreadable": an answer that isn't the API's JSON. "format": JSON of the wrong shape or an implausible rate. */
    readonly kind: "network" | "http" | "unreadable" | "format",
  ) {
    super(message);
    this.name = "NbgError";
  }
}

export type NbgRate = ParsedRate;

const currencySchema = z.object({
  code: z.string(),
  quantity: z.number().int().positive(),
  rate: z.number().positive(),
  validFromDate: z.string().optional(),
});

const replySchema = z.array(
  z.object({
    date: z.string(),
    currencies: z.array(currencySchema),
  }),
);

/** "2026-10-29T00:00:00.000Z" or "2026-10-29" → "2026-10-29"; null for anything else. */
function dayOf(iso: string): string | null {
  const day = iso.slice(0, 10);
  if (!isDayKey(day)) return null;
  return iso.length === 10 || iso[10] === "T" ? day : null;
}

/**
 * The rates for `currencies` in an NBG reply, as GEL per ONE unit. Other currencies in the reply
 * are ignored. An empty `currencies` list (no rate that day) is a valid answer: [].
 */
export function parseNbgResponse(json: unknown, currencies: readonly string[]): NbgRate[] {
  const parsed = replySchema.safeParse(json);
  if (!parsed.success) throw new NbgError("NBG's reply didn't have the expected shape.", "format");

  const wanted = new Set(currencies.map((c) => normalizeCurrency(c)).filter((c): c is string => c != null));
  const byKey = new Map<string, NbgRate>();
  for (const entry of parsed.data) {
    for (const item of entry.currencies) {
      const code = normalizeCurrency(item.code);
      if (!code || !wanted.has(code)) continue;
      const validFrom = dayOf(item.validFromDate ?? entry.date);
      if (!validFrom) {
        throw new NbgError(`NBG's ${code} rate has an unreadable date (${item.validFromDate ?? entry.date}).`, "format");
      }
      const gelPerUnit = item.rate / item.quantity;
      if (!isPlausibleRate(gelPerUnit)) {
        throw new NbgError(`NBG's ${code} rate ${item.rate} per ${item.quantity} is outside the plausible range.`, "format");
      }
      const key = `${code}|${validFrom}`;
      const seen = byKey.get(key);
      if (seen && seen.gelPerUnit !== gelPerUnit) {
        throw new NbgError(`NBG's reply has two different ${code} rates for ${validFrom}.`, "format");
      }
      byKey.set(key, { currency: code, gelPerUnit, validFrom });
    }
  }
  return [...byKey.values()].sort((a, b) =>
    a.currency < b.currency ? -1 : a.currency > b.currency ? 1 : a.validFrom < b.validFrom ? -1 : a.validFrom > b.validFrom ? 1 : 0,
  );
}

function describeFetchError(err: unknown): string {
  if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
    return `no answer within ${TIMEOUT_MS / 1000} s`;
  }
  return err instanceof Error ? err.message : String(err);
}

/** The official rate(s) for one currency on one day. [] when NBG has none for that day. */
export async function fetchNbgRates(day: string, currency: string): Promise<NbgRate[]> {
  const code = normalizeCurrency(currency);
  if (!isDayKey(day) || !code) throw new Error(`fetchNbgRates needs a day key and a currency code, got ${day} / ${currency}.`);
  const url = `${NBG_RATES_URL}?${new URLSearchParams({ currencies: code, date: day })}`;

  let res: Response;
  let text: string;
  try {
    res = await fetch(url, {
      headers: { Accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    text = await res.text();
  } catch (err) {
    throw new NbgError(`Couldn't reach NBG: ${describeFetchError(err)}.`, "network");
  }
  if (!res.ok) throw new NbgError(`NBG returned HTTP ${res.status}.`, "http");

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new NbgError(`NBG sent a non-JSON reply (HTTP ${res.status}).`, "unreadable");
  }
  return parseNbgResponse(json, [code]);
}
