import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SOURCES,
  badgeFor,
  classifyProbe,
  classifyScanRun,
  classifyToken,
  parseUsage,
  redact,
  sourceDef,
  statusForError,
  summaryFor,
  usableFromRow,
  usageAction,
  type CapabilityRowLike,
  type ProbeOutcome,
} from "./sources";

// Real Graph answers from the 2026-09-28 read-only probe (research_meta.md; "#n" is the call number).
const PPMA_TEXT =
  "(#10) This endpoint requires the 'pages_read_engagement' permission or the 'Page Public Content Access' feature or the 'Page Public Metadata Access' feature. Refer to https://developers.facebook.com/docs/apps/review/login-permissions#manage-pages, https://developers.facebook.com/docs/apps/review/feature#reference-PAGES_ACCESS and https://developers.facebook.com/docs/apps/review/feature#page-public-metadata-access for details.";
const PPCA_TEXT =
  "(#10) This endpoint requires the 'pages_read_engagement' permission or the 'Page Public Content Access' feature. Refer to https://developers.facebook.com/docs/apps/review/login-permissions#manage-pages and https://developers.facebook.com/docs/apps/review/feature#reference-PAGES_ACCESS for details.";

const failure = (httpStatus: number, error: Record<string, unknown>): ProbeOutcome => ({ kind: "response", httpStatus, body: { error } });
const success = (body: unknown): ProbeOutcome => ({ kind: "response", httpStatus: 200, body });
const NODE = { fields: [] as string[], listEdge: false };
const LIST = { fields: [] as string[], listEdge: true };

test("#31 competitor page metadata: a PPMA feature error, even though it also names a permission", () => {
  const c = classifyProbe(failure(400, { code: 10, type: "OAuthException", message: PPMA_TEXT, fbtrace_id: "A8s" }), NODE);
  assert.equal(c.status, "needs_feature");
  assert.deepEqual(c.needs.sort(), ["Page Public Content Access", "Page Public Metadata Access"]);
  assert.equal(c.code, 10);
  assert.equal(c.fbtraceId, "A8s");
});

test("#32 competitor /posts: the PPCA feature", () => {
  const c = classifyProbe(failure(400, { code: 10, message: PPCA_TEXT }), LIST);
  assert.equal(c.status, "needs_feature");
  assert.deepEqual(c.needs, ["Page Public Content Access"]);
});

test("#27 ads_archive: code 10 / 2332002 is Ad Library auth, not a plain permission", () => {
  const c = classifyProbe(
    failure(400, {
      code: 10,
      error_subcode: 2332002,
      message: "Application does not have permission for this action",
      error_user_title: "Authorization and login needed",
    }),
    LIST,
  );
  assert.equal(c.status, "ad_library_auth");
  assert.equal(c.subcode, 2332002);
});

test("#25 code 210 means the wrong kind of token", () => {
  const c = classifyProbe(failure(403, { code: 210, message: "(#210) A page access token is required to request this resource." }), LIST);
  assert.equal(c.status, "wrong_token");
});

test("#26 code 200 mentioning Two Factor Authentication is needs_2fa, before the generic permission rule", () => {
  const c = classifyProbe(
    failure(403, {
      code: 200,
      message:
        "(#200) User does not have sufficient administrative permission for this action on this page. If the page business requires Two Factor Authentication, the user also needs to enable Two Factor Authentication.",
    }),
    LIST,
  );
  assert.equal(c.status, "needs_2fa");
});

test("#44 video_insights: code 200 names the missing read_insights permission", () => {
  const c = classifyProbe(
    failure(403, {
      code: 200,
      message: "(#200) read_insights permission missing (https://developers.facebook.com/docs/permissions/reference/read_insights)",
    }),
    LIST,
  );
  assert.equal(c.status, "needs_permission");
  assert.deepEqual(c.needs, ["read_insights"]);
});

test("#58 code 100 / subcode 33 is not_accessible; #55 code 100 alone is a plain error", () => {
  const notAccessible = classifyProbe(
    failure(400, {
      code: 100,
      error_subcode: 33,
      type: "GraphMethodException",
      message: "Unsupported get request. Object with ID '17841468843762556' does not exist, cannot be loaded due to missing permissions, or does not support this operation.",
    }),
    NODE,
  );
  assert.equal(notAccessible.status, "not_accessible");
  const badField = classifyProbe(failure(400, { code: 100, message: "(#100) Tried accessing nonexisting field (username)" }), NODE);
  assert.equal(badField.status, "error");
});

test("#45 / #52 insights answering 200 with data: [] is empty — unknown, never zero", () => {
  const c = classifyProbe(success({ data: [], paging: { next: "https://graph.facebook.com/v26.0/x?access_token=<REDACTED>" } }), {
    fields: ["name", "values"],
    listEdge: true,
  });
  assert.equal(c.status, "empty");
  assert.equal(c.rows, 0);
  assert.deepEqual(c.fieldsMissing, []);
});

test("#7 our page without instagram_business_account is partial with the missing field", () => {
  const c = classifyProbe(success({ name: "TNLU Security", id: "104913285172189" }), { fields: ["instagram_business_account"], listEdge: false });
  assert.equal(c.status, "partial");
  assert.deepEqual(c.fieldsMissing, ["instagram_business_account"]);
});

test("#43 the video node with every expected field is ok", () => {
  const c = classifyProbe(
    success({ length: 36, source: "https://scontent…mp4", picture: "https://scontent…jpg", created_time: "2025-04-01T20:10:53+0000", id: "1741378856792438" }),
    { fields: ["length", "source", "picture"], listEdge: false },
  );
  assert.equal(c.status, "ok");
  assert.ok(c.returned.includes("length"));
});

test("#36 list edge: the retention curve silently left out on the ad edge is partial", () => {
  const c = classifyProbe(
    success({ data: [{ video_15_sec_watched_actions: [], inline_post_engagement: "463", date_start: "2026-09-09" }] }),
    { fields: ["video_play_curve_actions", "video_15_sec_watched_actions"], listEdge: true },
  );
  assert.equal(c.status, "partial");
  assert.deepEqual(c.fieldsMissing, ["video_play_curve_actions"]);
});

test("list edge: a field counts as present when any row has it (image ads lack video fields)", () => {
  const c = classifyProbe(success({ data: [{ ad_id: "1" }, { ad_id: "2", video_play_actions: [] }] }), {
    fields: ["ad_id", "video_play_actions"],
    listEdge: true,
  });
  assert.equal(c.status, "ok");
  assert.equal(c.rows, 2);
});

test("network failures and unreadable answers are errors", () => {
  assert.equal(classifyProbe({ kind: "network", message: "Meta did not answer within 10 s." }, NODE).status, "error");
  assert.equal(classifyProbe({ kind: "response", httpStatus: 502, body: null }, NODE).status, "error");
  assert.equal(classifyProbe(success({ unexpected: true }), LIST).status, "error");
});

test("statusForError: a code-10 message naming only a permission is needs_permission", () => {
  assert.deepEqual(statusForError(10, null, "(#10) This endpoint requires the 'pages_read_engagement' permission."), {
    status: "needs_permission",
    needs: ["pages_read_engagement"],
  });
  assert.equal(statusForError(190, null, "Error validating access token").status, "error");
});

// #2: debug_token of the system-user token.
const SYSTEM_TOKEN = {
  app_id: "2010578350331161",
  type: "SYSTEM_USER",
  application: "TNLU Security",
  data_access_expires_at: 0,
  expires_at: 0,
  is_valid: true,
  issued_at: 1788644010,
  scopes: [
    "pages_show_list",
    "ads_management",
    "business_management",
    "pages_messaging",
    "leads_retrieval",
    "pages_read_engagement",
    "pages_manage_metadata",
    "pages_read_user_content",
    "pages_manage_ads",
    "pages_manage_engagement",
    "public_profile",
  ],
  granular_scopes: [{ scope: "pages_show_list" }, { scope: "ads_management" }],
  user_id: "122098272165467258",
};
const NOW = new Date("2026-09-28T00:00:00Z");

test("token: valid and never expiring, but missing the insights/Instagram scopes → partial", () => {
  const t = classifyToken(SYSTEM_TOKEN, NOW);
  assert.equal(t.status, "partial");
  assert.deepEqual(t.fieldsMissing, ["read_insights", "instagram_basic", "instagram_manage_insights"]);
  assert.equal(t.detail?.expiresAt, "never");
  assert.equal(t.detail?.scopes.length, 11);
  assert.deepEqual(t.detail?.scopedToAssets, []);
});

test("token: all wanted scopes → ok; invalid → error; expiring within a week → partial", () => {
  const full = { ...SYSTEM_TOKEN, scopes: [...SYSTEM_TOKEN.scopes, "read_insights", "instagram_basic", "instagram_manage_insights"] };
  assert.equal(classifyToken(full, NOW).status, "ok");
  assert.equal(classifyToken({ ...full, is_valid: false }, NOW).status, "error");
  const soon = classifyToken({ ...full, expires_at: NOW.getTime() / 1000 + 3 * 86_400 }, NOW);
  assert.equal(soon.status, "partial");
  assert.match(soon.message ?? "", /Expires on 2026-10-01/);
  assert.equal(classifyToken("not an object", NOW).status, "error");
});

test("usage headers: the highest utilisation across headers, tier and regain time", () => {
  const headers: Record<string, string> = {
    "facebook-api-version": "v26.0",
    "x-business-use-case-usage":
      '{"995337865380471":[{"type":"ads_management","call_count":35,"total_cputime":4,"total_time":7,"estimated_time_to_regain_access":0,"ads_api_access_tier":"development_access"}]}',
    "x-fb-ads-insights-throttle": '{"app_id_util_pct":0.01,"acc_id_util_pct":0,"ads_api_access_tier":"development_access"}',
  };
  const u = parseUsage((name) => headers[name]);
  assert.equal(u.apiVersion, "v26.0");
  assert.equal(u.maxPct, 35);
  assert.equal(u.regainMinutes, 0);
  assert.equal(u.tier, "development_access");
  assert.equal(parseUsage(() => null).maxPct, null);
  const waiting = parseUsage((name) => (name === "x-business-use-case-usage" ? '{"1":[{"call_count":20,"estimated_time_to_regain_access":5}]}' : null));
  assert.equal(waiting.maxPct, 20);
  assert.equal(waiting.regainMinutes, 5);
});

test("usage action: slow down from 75 %, stop from 90 % or when Meta asks to wait", () => {
  assert.equal(usageAction(null, 0), "go");
  assert.equal(usageAction(74.9, 0), "go");
  assert.equal(usageAction(75, 0), "slow");
  assert.equal(usageAction(90, 0), "stop");
  assert.equal(usageAction(3, 2), "stop");
});

test("redact strips tokens from any text that might be stored", () => {
  const text = "GET https://graph.facebook.com/v26.0/debug_token?input_token=EAAabcdefghijklmnopqrstuvwxyz0123&access_token=2010578350331161|abcdefabcdefabcdefabcdef";
  const out = redact(text);
  assert.doesNotMatch(out, /EAA[A-Za-z0-9]{20}/);
  assert.doesNotMatch(out, /abcdefabcdefabcdef/);
  assert.match(out, /input_token=<redacted>/);
});

test("usable: never checked, ok and transient errors are usable; a fresh block is not; an old block is retried", () => {
  assert.equal(usableFromRow(null, NOW), true);
  assert.equal(usableFromRow({ status: "ok", checkedAt: NOW }, NOW), true);
  assert.equal(usableFromRow({ status: "error", checkedAt: NOW }, NOW), true);
  assert.equal(usableFromRow({ status: "needs_permission", checkedAt: NOW }, NOW), false);
  assert.equal(usableFromRow({ status: "needs_permission", checkedAt: new Date(NOW.getTime() - 4 * 86_400_000) }, NOW), true);
});

test("the Ad Library web page's status comes from the latest finished scan", () => {
  const run = { startedAt: NOW, finishedAt: NOW, requests: 29, trigger: "manual", error: null };
  assert.equal(classifyScanRun(null).status, "empty");
  assert.equal(classifyScanRun({ ...run, status: "success" }).status, "ok");
  const partial = classifyScanRun({ ...run, status: "partial", error: "Ad Library still refused the request after its challenge." });
  assert.equal(partial.status, "partial");
  assert.match(partial.message ?? "", /refused/);
  assert.equal(classifyScanRun({ ...run, status: "error", error: "boom" }).status, "error");
});

const row = (status: string, extra: Partial<CapabilityRowLike> = {}): CapabilityRowLike => ({
  status,
  code: null,
  subcode: null,
  message: null,
  fbtraceId: null,
  apiVersionServed: "v26.0",
  fieldsMissing: [],
  detail: null,
  checkedAt: NOW,
  ...extra,
});

test("owner badges: blocked → needs setup, the Ad Library API → not available, a missing IG link → needs setup", () => {
  assert.equal(badgeFor(sourceDef("own_video_retention"), "needs_permission"), "needs_setup");
  assert.equal(badgeFor(sourceDef("competitor_posts"), "needs_feature"), "needs_setup");
  assert.equal(badgeFor(sourceDef("ad_library_api"), "ad_library_auth"), "not_available");
  assert.equal(badgeFor(sourceDef("our_instagram_link"), "partial"), "needs_setup");
  assert.equal(badgeFor(sourceDef("own_ad_video_funnel"), "partial"), "partial");
  assert.equal(badgeFor(sourceDef("own_ad_insights"), "ok"), "ok");
  assert.equal(badgeFor(sourceDef("own_ad_insights"), null), "unchecked");
});

test("owner summaries say what is missing in plain words", () => {
  assert.equal(
    summaryFor(sourceDef("own_video_retention"), row("needs_permission", { code: 200, detail: { needs: ["read_insights"] } })),
    "Needs the read_insights permission.",
  );
  assert.match(summaryFor(sourceDef("own_ad_video_funnel"), row("partial", { fieldsMissing: ["video_play_curve_actions"] })), /video_play_curve_actions/);
  assert.match(summaryFor(sourceDef("our_instagram_link"), row("partial", { fieldsMissing: ["instagram_business_account"] })), /no linked Instagram/);
  assert.match(summaryFor(sourceDef("own_post_insights"), row("empty")), /unknown, not zero/);
  assert.match(
    summaryFor(sourceDef("token_system"), row("partial", { fieldsMissing: ["read_insights"], detail: { expiresAt: "never", scopes: [] } })),
    /never expires, but missing read_insights/,
  );
  assert.match(summaryFor(sourceDef("own_ad_insights"), null), /Not checked yet/);
});

test("registry: unique ids, owner texts everywhere, unlock steps wherever setup can help", () => {
  const ids = SOURCES.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.length >= 13);
  for (const s of SOURCES) {
    assert.ok(s.label && s.whatItGives, s.id);
    if (s.probe.kind === "graph" && !s.notAvailableReason) assert.ok(s.howToUnlock.length > 0, `${s.id} has no unlock steps`);
  }
  assert.equal(sourceDef("ad_library_web").token, null);
  assert.ok(sourceDef("ad_library_api").notAvailableReason?.includes("Georgia"));
});
