import { test } from "node:test";
import assert from "node:assert/strict";
import {
  accountAdsRecent,
  AD_LIST_TTL_MS,
  MetaOutcomeUnknown,
  MetaRefusal,
  MetaTimeout,
  postOutcome,
  readAccountAds,
  readPages,
  summarizeInsightRows,
  tnluCampaignSet,
} from "@/lib/meta/adsManage";
import { textResult } from "../../../mcp-server/src/result";

// Fakes only: nothing here may reach Meta, whatever .env an import chain loaded (adsManage reads
// these at call time, so setting them after the import is enough).
process.env.META_SYSTEM_USER_TOKEN = "test-token";
process.env.META_GRAPH_API_VERSION = "v0.0";
process.env.META_PAGE_ID = "111";
process.env.META_DEDICATED_AD_ACCOUNT_ID = "act_999";
globalThis.fetch = (async (input: unknown) => {
  throw new Error(`a test tried to reach the network: ${String(input).split("?")[0]}`);
}) as typeof fetch;

const reset = () => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) });
const refused = () => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
const timeout = () => Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });

function failure(outcome: ReturnType<typeof postOutcome>): Error {
  assert.equal(outcome.kind, "failed");
  return (outcome as { error: Error }).error;
}

test("a write whose answer never fully arrived is 'outcome unknown', never 'Meta refused'", () => {
  const cases = [
    { kind: "threw", error: reset() },
    { kind: "body_failed", status: 200, error: new TypeError("terminated") },
    { kind: "answered", status: 502, ok: false, text: "<html>Bad Gateway</html>" },
    { kind: "answered", status: 200, ok: true, text: '{"id":"12' },
    { kind: "answered", status: 200, ok: true, text: "" },
  ] as const;
  for (const attempt of cases) {
    const error = failure(postOutcome("act_999/campaigns", "apply", attempt, true));
    assert.ok(error instanceof MetaOutcomeUnknown, `${attempt.kind}: ${error.message}`);
    // set_ads_status re-reads the live status for every MetaTimeout: the new class must be one.
    assert.ok(error instanceof MetaTimeout);
    assert.match(error.message, /may or may not have been applied/);
    assert.match(error.message, /get_delivery_status or inspect_campaign before calling again/);
    assert.ok(!(error instanceof MetaRefusal));

    const check = failure(postOutcome("act_999/campaigns", "validate", attempt, true));
    assert.match(check.message, /Nothing was changed/, `${attempt.kind} in a preview`);
    assert.doesNotMatch(check.message, /may or may not/);
  }
});

test("a timeout, while connecting or while reading the reply, is a MetaTimeout", () => {
  for (const attempt of [
    { kind: "threw", error: timeout() },
    { kind: "body_failed", status: 200, error: timeout() },
  ] as const) {
    const error = failure(postOutcome("123", "apply", attempt, true));
    assert.ok(error instanceof MetaTimeout && !(error instanceof MetaOutcomeUnknown), error.message);
    assert.match(error.message, /did not answer 123 within 90 s/);
    assert.match(failure(postOutcome("123", "validate", attempt, true)).message, /Nothing was changed; try again/);
  }
});

test("a connection that never came up changed nothing, even when applying", () => {
  const error = failure(postOutcome("123", "apply", { kind: "threw", error: refused() }, true));
  assert.ok(!(error instanceof MetaTimeout));
  assert.match(error.message, /never left this server, so nothing was changed/);
});

test("Graph's own JSON errors are refusals with Meta's explanation; codes 1 and 2 too", () => {
  const refusal = failure(
    postOutcome(
      "act_999/ads",
      "apply",
      {
        kind: "answered",
        status: 400,
        ok: false,
        text: JSON.stringify({ error: { message: "Invalid parameter", code: 100, error_subcode: 1885183, error_user_title: "Bad text", error_user_msg: "Too long" } }),
      },
      true,
    ),
  );
  assert.ok(refusal instanceof MetaRefusal);
  assert.equal(refusal.message, "Meta refused this change: Bad text: Too long [Invalid parameter, code 100/1885183]");
  assert.equal((refusal as InstanceType<typeof MetaRefusal>).code, 100);

  for (const code of [1, 2]) {
    const unknownError = failure(
      postOutcome("123", "apply", { kind: "answered", status: 500, ok: false, text: JSON.stringify({ error: { message: "temporarily unavailable", code } }) }, true),
    );
    assert.ok(unknownError instanceof MetaRefusal, `code ${code} is Meta's answer: nothing was applied`);
  }

  const page = failure(postOutcome("123", "validate", { kind: "answered", status: 413, ok: false, text: "<html>too large</html>" }, true));
  assert.ok(page instanceof MetaRefusal);
  assert.equal(page.message, "Meta refused this check (nothing was changed): HTTP 413");
});

test("Meta's 'too many calls' is retried once (it did nothing), then reported", () => {
  const limited = { kind: "answered", status: 400, ok: false, text: JSON.stringify({ error: { message: "Too many calls", code: 613 } }) } as const;
  assert.deepEqual(postOutcome("123", "apply", limited, true), { kind: "rate_limited" });
  const second = failure(postOutcome("123", "apply", limited, false));
  assert.ok(second instanceof MetaRefusal);
  assert.match(second.message, /Too many calls/);
});

test("a complete JSON answer without an error is the result", () => {
  assert.deepEqual(postOutcome("act_999/campaigns", "apply", { kind: "answered", status: 200, ok: true, text: '{"id":"120"}' }, true), {
    kind: "ok",
    json: { id: "120" },
  });
  // A 200 whose JSON carries an error is still Meta's refusal.
  const error = failure(postOutcome("123", "apply", { kind: "answered", status: 200, ok: true, text: '{"error":{"message":"nope","code":100}}' }, true));
  assert.ok(error instanceof MetaRefusal);
});

// --- Live reads: paging, totals, whose campaign is whose ----------------------------------------

type Page = { data: { n: number }[]; paging?: { next?: string; cursors?: { after?: string } } };

test("pages are followed by their cursors to the end, and a capped read says it is incomplete", async () => {
  const afters: (string | undefined)[] = [];
  const three = await readPages<{ n: number }>(async (after) => {
    afters.push(after);
    const page = after === undefined ? 0 : Number(after.slice(1));
    return page < 2 ? { data: [{ n: page }], paging: { next: "https://next", cursors: { after: `c${page + 1}` } } } : { data: [{ n: page }] };
  });
  assert.deepEqual(three, { rows: [{ n: 0 }, { n: 1 }, { n: 2 }], truncated: false });
  assert.deepEqual(afters, [undefined, "c1", "c2"]);

  let calls = 0;
  const endless = await readPages<{ n: number }>(async () => {
    calls += 1;
    return { data: [{ n: calls }], paging: { next: "https://next", cursors: { after: `c${calls}` } } } satisfies Page;
  });
  assert.equal(calls, 10, "at most 10 pages");
  assert.equal(endless.rows.length, 10);
  assert.equal(endless.truncated, true);

  // A next page that can't be followed is reported, not silently dropped.
  assert.equal((await readPages<{ n: number }>(async () => ({ data: [{ n: 1 }], paging: { next: "https://next" } }))).truncated, true);
  // An empty page ends the list even if Meta still sends a next link.
  assert.equal((await readPages<{ n: number }>(async () => ({ data: [], paging: { next: "https://next", cursors: { after: "x" } } }))).truncated, false);
});

const insightRow = (campaign: string, spend: number, chats: number) => ({
  campaign_id: campaign,
  spend: String(spend),
  impressions: "100",
  clicks: "5",
  actions: [{ action_type: "onsite_conversion.messaging_conversation_started_7d", value: String(chats) }],
});

test("live results: totals over every row read, other businesses as one number, a capped read flagged in total", () => {
  const rows = [insightRow("A", 1.25, 1), insightRow("B", 4, 9), insightRow("A", 2.5, 2), insightRow("G", 0.25, 0)];
  const result = summarizeInsightRows(rows, new Set(["A", "G"]), { datePreset: "last_30d", truncated: false });
  assert.deepEqual(result.total, { spendUsd: 4, impressions: 300, clicks: 15, ctrPct: 5, chats: 3, costPerChatUsd: 1.33, replies: 0 });
  assert.equal(result.otherBusinessesSpendUsd, 4);
  assert.equal(result.rows.length, 3);
  assert.ok(!("note" in result));

  const one = summarizeInsightRows([insightRow("X", 1, 0)], null, { datePreset: "today", truncated: false });
  assert.equal(one.total.spendUsd, 1);
  assert.ok(!("otherBusinessesSpendUsd" in one), "one object asked for: no account split");
});

test("a capped read keeps its flag and note even when the reply is cut to fit", () => {
  const many = Array.from({ length: 2_000 }, (_, i) => ({ ...insightRow("A", 0.5, 1), date_start: `2026-${String((i % 12) + 1).padStart(2, "0")}-01`, age: "25-34", gender: "female" }));
  const result = summarizeInsightRows(many, new Set(["A"]), { datePreset: "maximum", truncated: true });
  assert.equal(result.total.spendUsd, 1000);
  assert.equal(result.total.truncated, true);
  const reply = JSON.parse(textResult(result).content[0].text) as Record<string, unknown> & { total: { truncated?: boolean; spendUsd: number } };
  assert.equal(reply.total.truncated, true, "the flag survives result.ts cutting the rows");
  assert.equal(reply.total.spendUsd, 1000);
  assert.match(String(reply.note), /more rows than one call reads \(2000\): total covers only those/);
  assert.ok((reply.rows as unknown[]).length < 2_000, "the rows were cut to fit");
});

/** A stand-in for graph.facebook.com that answers the /ads edge; records each request's query. */
function fakeGraph(answer: (query: URLSearchParams) => { status: number; body: unknown }) {
  const requests: URLSearchParams[] = [];
  globalThis.fetch = (async (input: unknown) => {
    const url = new URL(String(input));
    assert.equal(url.pathname, "/v0.0/act_999/ads", "only the account's ads are read");
    requests.push(url.searchParams);
    const { status, body } = answer(url.searchParams);
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return requests;
}

const AD = { id: "1", name: "solar", status: "ARCHIVED", effective_status: "ARCHIVED", campaign_id: "C1", creative: { effective_object_story_id: "111_5" } };

test("a dead token on the ads read is thrown, not hidden behind the fallback", async () => {
  const requests = fakeGraph(() => ({ status: 400, body: { error: { message: "Error validating access token", code: 190 } } }));
  await assert.rejects(readAccountAds(), /Error validating access token/);
  assert.equal(requests.length, 1);
});

test("the account's ads are read with archived and deleted ones, and the default edge if Meta refuses that filter", async () => {
  const requests = fakeGraph((query) =>
    query.has("effective_status")
      ? { status: 400, body: { error: { message: "(#100) Param effective_status[2] must be one of {ACTIVE, PAUSED}", code: 100 } } }
      : { status: 200, body: { data: [AD] } },
  );
  const read = await readAccountAds();
  assert.deepEqual(read, {
    ads: [{ id: "1", name: "solar", status: "ARCHIVED", effectiveStatus: "ARCHIVED", campaignId: "C1", story: "111_5" }],
    truncated: false,
  });
  assert.equal(requests.length, 2);
  const statuses = JSON.parse(requests[0].get("effective_status") ?? "[]") as string[];
  assert.ok(statuses.includes("ARCHIVED") && statuses.includes("DELETED") && statuses.includes("ACTIVE") && statuses.includes("WITH_ISSUES"));
  assert.equal(requests[0].get("limit"), "200");
  // The refusal is remembered: a later read doesn't pay for it again.
  await readAccountAds();
  assert.equal(requests.length, 3);
  assert.equal(requests[2].has("effective_status"), false);
});

test("whose campaign is whose comes from a read at most 5 minutes old; delivery always reads fresh", async () => {
  const requests = fakeGraph(() => ({ status: 200, body: { data: [AD] } }));
  await readAccountAds();
  assert.equal(requests.length, 1);
  await accountAdsRecent(Date.now() + 60_000);
  assert.equal(requests.length, 1, "a minute later: from the memo");
  await accountAdsRecent(Date.now() + AD_LIST_TTL_MS + 1_000);
  assert.equal(requests.length, 2, "after 5 minutes: read again");
  await readAccountAds();
  assert.equal(requests.length, 3, "a fresh read never uses the memo");
});

test("TNLU's campaigns: override first, else no ad for another Page; synced ads for campaigns Meta no longer lists", () => {
  const scope = {
    overrides: new Map<string, boolean | null>([["E", true], ["F", false]]),
    mirrorAds: [
      { campaignId: "G", story: "111_7" },
      { campaignId: "H", story: null },
      { campaignId: "K", story: "222_1" },
    ],
    pageId: "111",
  };
  const live = [
    { campaignId: "A", story: "111_1" },
    { campaignId: "C", story: "111_3" },
    { campaignId: "C", story: "222_4" },
    { campaignId: "E", story: "222_5" },
    { campaignId: "F", story: "111_6" },
  ];
  assert.deepEqual([...tnluCampaignSet(live, scope)].sort(), ["A", "E", "G"]);
});
