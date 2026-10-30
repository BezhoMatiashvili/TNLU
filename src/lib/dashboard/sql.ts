import { Prisma } from "@prisma/client";
import { TEST_CONVERSATION_PREFIXES } from "./filters";
import { TBILISI_TZ, isDayKey } from "./tbilisi";

/**
 * Raw-SQL fragments for the dashboard's aggregate queries (message, ad_insight_daily and
 * bot_reply_attempt are too big to load and count in JS).
 *
 * Every Prisma DateTime is a TIMESTAMP(3) WITHOUT time zone holding UTC wall-clock time
 * (prisma/migrations/20260902183930_add_sales_stock_orders). Two mistakes follow easily:
 * - Bucketing: `"col" AT TIME ZONE 'Asia/Tbilisi'` reads the UTC value AS Tbilisi time and
 *   converts the wrong way. The column must first be declared UTC, then moved to Tbilisi:
 *   ((col AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Tbilisi')::date.
 * - Bounds: a bare parameter is read in the DB session's time zone. utcTs pins it to UTC.
 *
 * Constants (time zones, prefixes) are inlined as literals rather than bound as
 * parameters: Postgres can't tell that SELECT's $1 and GROUP BY's $2 hold the same zone,
 * and rejects the grouping. Values that come from data are always bound.
 */

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Characters allowed in an inlined constant — enough for zones and id prefixes, never a quote. */
const CONSTANT_RE = /^[A-Za-z0-9_:/+\- ]*$/;

function literal(value: string): Prisma.Sql {
  if (!CONSTANT_RE.test(value)) throw new Error(`Refusing to inline SQL constant ${JSON.stringify(value)}`);
  return Prisma.raw(`'${value}'`);
}

const UTC = literal("UTC");
const TBILISI = literal(TBILISI_TZ);

/** A quoted identifier path from trusted names: ident("m", "createdTime") -> "m"."createdTime". */
export function ident(...parts: string[]): Prisma.Sql {
  if (parts.length === 0) throw new Error("ident() needs at least one name");
  for (const part of parts) {
    if (!IDENT_RE.test(part)) throw new Error(`Unsafe SQL identifier ${JSON.stringify(part)}`);
  }
  return Prisma.raw(parts.map((part) => `"${part}"`).join("."));
}

/** An instant as a value comparable with a TIMESTAMP(3)-holding-UTC column. */
export function utcTs(at: Date): Prisma.Sql {
  if (Number.isNaN(at.getTime())) throw new Error("utcTs: invalid Date");
  return Prisma.sql`(${at.toISOString()}::timestamptz AT TIME ZONE ${UTC})`;
}

/** The Tbilisi calendar day (DATE) of a TIMESTAMP(3)-holding-UTC column. */
export function tbilisiDaySql(col: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`((${col} AT TIME ZONE ${UTC}) AT TIME ZONE ${TBILISI})::date`;
}

/** The same day as a "YYYY-MM-DD" key, matching tbilisiDayKey() in TS. */
export function tbilisiDayKeySql(col: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`to_char(${tbilisiDaySql(col)}, 'YYYY-MM-DD')`;
}

/**
 * A timestamp read back as epoch milliseconds (float8), sidestepping how the driver would
 * parse a zone-less timestamp. extract(epoch) of a zone-less value treats it as UTC — right here.
 */
export function epochMsSql(expr: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`(extract(epoch FROM ${expr}) * 1000)::float8`;
}

/** col in [w.gte, w.lt). */
export function inWindowSql(col: Prisma.Sql, window: { gte: Date; lt: Date }): Prisma.Sql {
  return Prisma.sql`(${col} >= ${utcTs(window.gte)} AND ${col} < ${utcTs(window.lt)})`;
}

/** A day key as a DATE, for DATE columns such as ad_insight_daily."date". */
export function dateSql(dayKey: string): Prisma.Sql {
  if (!isDayKey(dayKey)) throw new Error(`dateSql: not a day key ${JSON.stringify(dayKey)}`);
  return Prisma.sql`(${dayKey}::date)`;
}

/**
 * Keep a row unless its conversation is a test one (filters.ts rules). A NULL conversation
 * is kept: phone and walk-in orders have none. Prefixes are matched with left(), not LIKE,
 * where "_" would be a wildcard.
 */
export function notTestConversationSql(col: Prisma.Sql, excludedIds: readonly string[] = []): Prisma.Sql {
  const checks = TEST_CONVERSATION_PREFIXES.map(
    (prefix) => Prisma.sql`left(${col}, ${Prisma.raw(String(prefix.length))}) <> ${literal(prefix)}`,
  );
  const ids = [...new Set(excludedIds.map((id) => id.trim()).filter(Boolean))];
  // Prisma.join throws on an empty list, and "NOT IN ()" isn't SQL: no ids, no clause.
  if (ids.length > 0) checks.push(Prisma.sql`${col} NOT IN (${Prisma.join(ids)})`);
  return Prisma.sql`(${col} IS NULL OR (${Prisma.join(checks, " AND ")}))`;
}
