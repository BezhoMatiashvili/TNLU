import { test } from "node:test";
import assert from "node:assert/strict";
import { daysBetweenKeys } from "@/lib/dashboard/tbilisi";
import { GraphNetworkError, MetaApiError } from "@/lib/meta/client";
import {
  dateOnly,
  dayKeyInTimeZone,
  INSIGHTS_WINDOW_DAYS,
  insightsDateParams,
  insightsTimeRange,
  readAdAccounts,
  sameAdAccount,
  type FailedAdAccount,
} from "./adsSync";

// The insights window is pure date arithmetic, and the account reads run against a scripted fake;
// nothing here calls Meta.

const TNLU = "act_571239905341637";
const SHARED = "act_100200300";

/** Account reads that answer from a script: an Error is thrown, anything else is the account. */
function scriptedReads(script: Record<string, { name: string } | Error>) {
  const reads: string[] = [];
  const read = async (id: string) => {
    reads.push(id);
    const outcome = script[id];
    if (outcome instanceof Error) throw outcome;
    return outcome;
  };
  return { read, reads };
}

async function rejection(promise: Promise<unknown>) {
  const err = await promise.then(
    () => assert.fail("the read should have failed the run"),
    (e: unknown) => e,
  );
  assert.ok(err instanceof Error);
  return err as Error & { rawLog?: { failedAccounts: FailedAdAccount[] } };
}

const notFound = (id: string) =>
  new MetaApiError(`Unsupported get request. Object with ID '${id}' does not exist, cannot be loaded due to missing permissions`, 100, 33);

test("a read-only account that can't be read is listed with Meta's reason, and the TNLU account still syncs", async () => {
  const { read, reads } = scriptedReads({ [SHARED]: notFound(SHARED), [TNLU]: { name: "TNLU" } });
  const { accounts, failedAccounts } = await readAdAccounts([SHARED, TNLU], TNLU, read);
  assert.deepEqual(reads, [SHARED, TNLU]);
  assert.deepEqual(accounts, [{ adAccountId: TNLU, account: { name: "TNLU" } }]);
  assert.equal(failedAccounts.length, 1);
  assert.deepEqual(
    failedAccounts.map(({ id, kind, code, subcode }) => ({ id, kind, code, subcode })),
    [{ id: SHARED, kind: "not_found", code: 100, subcode: 33 }],
  );
  assert.match(failedAccounts[0].error, /does not exist/);
});

test("the TNLU account failing fails the run with Meta's reason in the message, whatever the error", async () => {
  const cases: { error: Error; kind: FailedAdAccount["kind"] }[] = [
    { error: new MetaApiError("Error validating access token: Session has expired on Monday, 02-Nov-26", 190, 463, "OAuthException"), kind: "auth" },
    { error: new MetaApiError("(#17) User request limit reached", 17), kind: "rate_limit" },
    { error: new MetaApiError("(#80004) There have been too many calls to this ad-account.", 80004), kind: "rate_limit" },
    { error: notFound(TNLU), kind: "not_found" },
    { error: new GraphNetworkError(`Graph GET ${TNLU} failed after 4 attempts: fetch failed ← read ECONNRESET`, 4), kind: "transient" },
  ];
  for (const { error, kind } of cases) {
    const { read, reads } = scriptedReads({ [TNLU]: error, [SHARED]: { name: "Shared" } });
    const err = await rejection(readAdAccounts([TNLU, SHARED], TNLU, read));
    // The message alone carries the reason: sync_ads_now reports err.message, runJob the cause chain.
    assert.equal(err.message, `the TNLU ad account ${TNLU} could not be read: ${error.message}`, kind);
    assert.equal(err.cause, error, kind);
    assert.deepEqual(err.rawLog?.failedAccounts.map((f) => ({ id: f.id, kind: f.kind })), [{ id: TNLU, kind }], kind);
    assert.deepEqual(reads, [TNLU], `${kind}: nothing more is read once the run has failed`);
  }
});

test("a dead token can't hide behind a read-only account: both fail, and the run fails with the TNLU account's error", async () => {
  const expired = () => new MetaApiError("Error validating access token: The session has been invalidated", 190, 460, "OAuthException");
  const { read } = scriptedReads({ [SHARED]: expired(), [TNLU]: expired() });
  const err = await rejection(readAdAccounts([SHARED, TNLU], TNLU, read));
  assert.match(err.message, new RegExp(`^the TNLU ad account ${TNLU} could not be read: Error validating access token`));
  assert.deepEqual(err.rawLog?.failedAccounts.map((f) => f.id), [SHARED, TNLU]);
});

test("every account failing fails the run, also when none of them is the TNLU account", async () => {
  const other = "act_999";
  const { read } = scriptedReads({ [SHARED]: notFound(SHARED), [other]: new MetaApiError("(#200) Requires ads_read permission", 200) });
  const err = await rejection(readAdAccounts([SHARED, other], TNLU, read));
  assert.match(err.message, new RegExp(`^all 2 ad account\\(s\\) failed — first, ${SHARED}: Unsupported get request`));
  assert.deepEqual(err.rawLog?.failedAccounts.map((f) => ({ id: f.id, kind: f.kind })), [
    { id: SHARED, kind: "not_found" },
    { id: other, kind: "auth" },
  ]);
});

test("the TNLU account is recognised with or without the act_ prefix", async () => {
  assert.ok(sameAdAccount("act_571239905341637", "571239905341637"));
  assert.ok(sameAdAccount(" 571239905341637", "act_571239905341637"));
  assert.ok(!sameAdAccount("act_571239905341637", "act_100200300"));

  // Written without the prefix, it must still fail the run rather than pass as a read-only extra.
  const { read } = scriptedReads({ [TNLU]: new MetaApiError("(#17) User request limit reached", 17), [SHARED]: { name: "Shared" } });
  const err = await rejection(readAdAccounts([TNLU, SHARED], TNLU.replace(/^act_/, ""), read));
  assert.match(err.message, /^the TNLU ad account act_571239905341637 could not be read: \(#17\)/);
});

test("every account readable: nothing listed as failed, accounts in configured order", async () => {
  const { read } = scriptedReads({ [TNLU]: { name: "TNLU" }, [SHARED]: { name: "Shared" } });
  const { accounts, failedAccounts } = await readAdAccounts([TNLU, SHARED], TNLU, read);
  assert.deepEqual(accounts.map((a) => a.adAccountId), [TNLU, SHARED]);
  assert.deepEqual(failedAccounts, []);
});

test("the insights window ends TODAY in Tbilisi, flipping at Tbilisi midnight (20:00 UTC)", () => {
  assert.deepEqual(insightsTimeRange("Asia/Tbilisi", new Date("2026-11-02T19:59:59.000Z")), { since: "2026-10-04", until: "2026-11-02" });
  assert.deepEqual(insightsTimeRange("Asia/Tbilisi", new Date("2026-11-02T20:00:00.000Z")), { since: "2026-10-05", until: "2026-11-03" });
  // A UTC clock alone would still say Nov 2 for the next four hours — the droplet runs on UTC.
  assert.deepEqual(insightsTimeRange("Asia/Tbilisi", new Date("2026-11-02T23:59:00.000Z")).until, "2026-11-03");
});

test("the window is 30 days, today included (last_30d was 30 days ending yesterday)", () => {
  const { since, until } = insightsTimeRange("Asia/Tbilisi", new Date("2026-03-01T08:00:00.000Z"));
  assert.equal(daysBetweenKeys(since, until), INSIGHTS_WINDOW_DAYS - 1);
  assert.deepEqual({ since, until }, { since: "2026-01-31", until: "2026-03-01" });
});

test("the account's own timezone decides the day, daylight saving included", () => {
  // US DST ended 1 Nov 2026: Los Angeles is UTC-8, so 07:59 UTC on Nov 3 is still Nov 2 there.
  assert.equal(insightsTimeRange("America/Los_Angeles", new Date("2026-11-03T07:59:59.000Z")).until, "2026-11-02");
  assert.equal(insightsTimeRange("America/Los_Angeles", new Date("2026-11-03T08:00:00.000Z")).until, "2026-11-03");
  assert.equal(dayKeyInTimeZone(new Date("2026-11-02T20:30:00.000Z"), "Asia/Tbilisi"), "2026-11-03");
});

test("an unknown or missing timezone falls back to Tbilisi, TNLU's account timezone", () => {
  const at = new Date("2026-11-02T21:00:00.000Z"); // 01:00 on Nov 3 in Tbilisi, still Nov 2 in UTC
  assert.equal(insightsTimeRange("Not/AZone", at).until, "2026-11-03");
  assert.equal(insightsTimeRange(null, at).until, "2026-11-03");
  assert.equal(insightsTimeRange("", at).until, "2026-11-03");
});

test("insightsDateParams: a JSON time_range by default, an explicit preset (--full-history) passes through", () => {
  const at = new Date("2026-11-03T08:00:00.000Z");
  const rolling = insightsDateParams(undefined, "Asia/Tbilisi", at);
  assert.deepEqual(rolling, { time_range: '{"since":"2026-10-05","until":"2026-11-03"}' });
  assert.ok(!("date_preset" in rolling));
  assert.deepEqual(insightsDateParams("maximum", "Asia/Tbilisi", at), { date_preset: "maximum" });
});

test("a Meta day maps to one @db.Date key, so today's row is upserted in place each refresh", () => {
  assert.deepEqual(dateOnly("2026-11-03"), new Date("2026-11-03T00:00:00.000Z"));
  assert.equal(dateOnly("2026-11-03").getTime(), dateOnly("2026-11-03").getTime());
});
