import { test } from "node:test";
import assert from "node:assert/strict";
import { Prisma } from "@prisma/client";
import { dateSql, epochMsSql, ident, inWindowSql, notTestConversationSql, tbilisiDayKeySql, tbilisiDaySql, utcTs } from "./sql";

// Building fragments only — nothing here talks to a database.

test("bounds are pinned to UTC; buckets convert UTC -> Tbilisi in that order", () => {
  const ts = utcTs(new Date("2026-10-23T20:00:00Z"));
  assert.equal(ts.text, "($1::timestamptz AT TIME ZONE 'UTC')");
  assert.deepEqual(ts.values, ["2026-10-23T20:00:00.000Z"]);

  const day = tbilisiDaySql(ident("m", "createdTime"));
  assert.equal(day.text, `(("m"."createdTime" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Tbilisi')::date`);
  assert.deepEqual(day.values, [], "constants are inlined so SELECT and GROUP BY match");
  assert.equal(
    tbilisiDayKeySql(ident("createdAt")).text,
    `to_char((("createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Tbilisi')::date, 'YYYY-MM-DD')`,
  );
});

test("window, epoch and date helpers", () => {
  const w = inWindowSql(ident("o", "createdAt"), {
    gte: new Date("2026-10-23T20:00:00Z"),
    lt: new Date("2026-10-30T10:00:00Z"),
  });
  assert.equal(
    w.text,
    `("o"."createdAt" >= ($1::timestamptz AT TIME ZONE 'UTC') AND "o"."createdAt" < ($2::timestamptz AT TIME ZONE 'UTC'))`,
  );
  assert.deepEqual(w.values, ["2026-10-23T20:00:00.000Z", "2026-10-30T10:00:00.000Z"]);
  assert.equal(epochMsSql(Prisma.sql`min(${ident("createdTime")})`).text, `(extract(epoch FROM min("createdTime")) * 1000)::float8`);
  const d = dateSql("2026-10-24");
  assert.equal(d.text, "($1::date)");
  assert.deepEqual(d.values, ["2026-10-24"]);
  assert.throws(() => dateSql("2026-10-24'; DROP TABLE x; --"));
  assert.throws(() => utcTs(new Date("nope")));
});

test("identifiers refuse anything that isn't a plain name", () => {
  assert.equal(ident("ad_insight_daily", "spend").text, `"ad_insight_daily"."spend"`);
  assert.throws(() => ident(`x"; DROP TABLE y; --`));
  assert.throws(() => ident());
});

test("test-conversation filter keeps NULL rows, matches prefixes literally, binds excluded ids", () => {
  const col = ident("m", "conversationId");
  const bare = notTestConversationSql(col);
  assert.equal(
    bare.text,
    `("m"."conversationId" IS NULL OR (left("m"."conversationId", 7) <> 'verify-' AND left("m"."conversationId", 7) <> 'verify:' AND left("m"."conversationId", 11) <> 'web:verify-'))`,
  );
  assert.deepEqual(bare.values, []);

  const withIds = notTestConversationSql(col, ["t_owner", " t_owner ", "", "t_two"]);
  assert.match(withIds.text, /AND "m"\."conversationId" NOT IN \(\$1,\$2\)\)\)$/);
  assert.deepEqual(withIds.values, ["t_owner", "t_two"]);
});
