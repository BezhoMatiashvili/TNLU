import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { MetaApiError, getPageAccessToken } from "@/lib/meta/client";

/**
 * Meta data sources: everything the Graph API could tell us about our ads, our page, Instagram and
 * competitors, a cheap probe that checks which of them our tokens can read right now, and the owner
 * steps that unlock the rest.
 *
 * Why probe instead of trusting the docs: Meta fails differently per source. It may return an error
 * naming a missing permission or an App-Review "feature", silently leave a requested field out, or
 * answer HTTP 200 with `data: []` where it means "not allowed", not "zero". Each case was observed on
 * 2026-09-28 (58 read-only calls) and `classifyProbe` maps them to one status. Sync jobs ask
 * `isSourceUsable(id)` and skip a blocked source instead of failing on it every run.
 *
 * Everything here is a read-only GET. Tokens never leave this module: responses are reduced to field
 * names, counts and Meta's error text before anything is stored.
 */

// ─── Status vocabulary ───────────────────────────────────────────────────────────────────

export const CAPABILITY_STATUSES = [
  "ok",
  "partial",
  "empty",
  "needs_permission",
  "needs_feature",
  "needs_2fa",
  "wrong_token",
  "not_accessible",
  "ad_library_auth",
  "error",
] as const;
export type CapabilityStatus = (typeof CAPABILITY_STATUSES)[number];

/** "Our login can't read this" — syncs skip these. `error` is not here: it may be transient. */
const BLOCKED = new Set<CapabilityStatus>([
  "needs_permission",
  "needs_feature",
  "needs_2fa",
  "wrong_token",
  "not_accessible",
  "ad_library_auth",
]);

export function isCapabilityStatus(value: string): value is CapabilityStatus {
  return (CAPABILITY_STATUSES as readonly string[]).includes(value);
}

export function isBlockedStatus(status: string): boolean {
  return isCapabilityStatus(status) && BLOCKED.has(status);
}

// ─── Graph transport that keeps the response headers ─────────────────────────────────────
// client.ts's graphRequest drops headers, and headers are where Meta reports the API version it
// actually served and how close we are to its rate limits. Same env and version as graphRequest.

const GRAPH_HOST = "https://graph.facebook.com";
/** Rate-limit / transient codes (same set as client.ts). Retried at most `retries` times. */
const RETRYABLE_CODES = new Set([1, 2, 4, 17, 32, 613, 80004]);
const MAX_PAGES = 30;

function graphEnv(): { token: string; version: string } {
  const token = process.env.META_SYSTEM_USER_TOKEN;
  const version = process.env.META_GRAPH_API_VERSION;
  if (!token) {
    throw new MetaApiError(
      "META_SYSTEM_USER_TOKEN is not set — complete the manual Meta setup steps in README.md and fill in .env.",
    );
  }
  if (!version) throw new MetaApiError("META_GRAPH_API_VERSION is not set in .env.");
  return { token, version };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const GraphErrorSchema = z.object({
  message: z.string().optional(),
  type: z.string().optional(),
  code: z.number().optional(),
  error_subcode: z.number().optional(),
  fbtrace_id: z.string().optional(),
  error_user_title: z.string().optional(),
  error_user_msg: z.string().optional(),
});
export type GraphError = z.infer<typeof GraphErrorSchema>;

export function graphErrorOf(body: unknown): GraphError | null {
  if (!body || typeof body !== "object" || !("error" in body)) return null;
  const parsed = GraphErrorSchema.safeParse((body as { error: unknown }).error);
  return parsed.success ? parsed.data : { message: "Meta sent an error in an unexpected shape." };
}

/** Meta's error text never carries our tokens, but a network error could echo a URL — strip anything token-like. */
export function redact(text: string): string {
  return text
    .replace(/(access_token|input_token|appsecret_proof)=[^&\s"']+/gi, "$1=<redacted>")
    .replace(/EAA[A-Za-z0-9]{20,}/g, "<redacted>")
    .replace(/\b\d{6,}\|[A-Za-z0-9_-]{16,}/g, "<redacted>");
}

export type MetaUsage = {
  /** The `facebook-api-version` Meta actually served (it silently upgrades retired versions). */
  apiVersion: string | null;
  /** Highest utilisation % across the usage headers (app, business use case, ad account, insights throttle). */
  maxPct: number | null;
  /** Minutes Meta says to wait before calling again; 0 = none. */
  regainMinutes: number;
  /** e.g. "development_access". */
  tier: string | null;
  /** The usage headers as Meta sent them, parsed — they hold percentages and ids, never tokens. */
  headers: Record<string, unknown>;
};

const USAGE_HEADERS = [
  "x-app-usage",
  "x-business-use-case-usage",
  "x-ad-account-usage",
  "x-fb-ads-insights-throttle",
  "x-page-usage",
] as const;
/** Numeric keys inside the usage headers that are not utilisation percentages. */
const NOT_A_PERCENT = new Set(["estimated_time_to_regain_access", "reset_time_duration"]);

export function parseUsage(get: (name: string) => string | null | undefined): MetaUsage {
  const acc = { maxPct: null as number | null, regainMinutes: 0, tier: null as string | null };
  const headers: Record<string, unknown> = {};
  const walk = (value: unknown, key: string | null): void => {
    if (typeof value === "number") {
      if (key === "estimated_time_to_regain_access") acc.regainMinutes = Math.max(acc.regainMinutes, value);
      else if (key === null || !NOT_A_PERCENT.has(key)) acc.maxPct = Math.max(acc.maxPct ?? 0, value);
      return;
    }
    if (typeof value === "string") {
      if (key === "ads_api_access_tier") acc.tier = value;
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item, key);
      return;
    }
    if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) walk(v, k);
    }
  };
  for (const name of USAGE_HEADERS) {
    const raw = get(name);
    if (!raw) continue;
    try {
      const parsed: unknown = JSON.parse(raw);
      headers[name] = parsed;
      walk(parsed, null);
    } catch {
      headers[name] = raw;
    }
  }
  return { apiVersion: get("facebook-api-version") ?? null, ...acc, headers };
}

export type UsageAction = "go" | "slow" | "stop";

/** Back off near Meta's limits: slow down from 75 %, stop from 90 % or whenever Meta asks us to wait. */
export function usageAction(maxPct: number | null, regainMinutes: number): UsageAction {
  if (regainMinutes > 0 || (maxPct ?? 0) >= 90) return "stop";
  if ((maxPct ?? 0) >= 75) return "slow";
  return "go";
}

export class MetaThrottled extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MetaThrottled";
  }
}

/** Watches the usage headers of a run's calls; pauses above ~75 %, throws MetaThrottled when Meta wants us to stop. */
export function createUsageGovernor(options: { slowMs?: number; maxSlowdowns?: number } = {}) {
  const slowMs = options.slowMs ?? 15_000;
  const maxSlowdowns = options.maxSlowdowns ?? 4;
  let slowdowns = 0;
  let peak: number | null = null;
  return {
    get peakPct() {
      return peak;
    },
    async observe(usage: MetaUsage): Promise<void> {
      if (usage.maxPct !== null) peak = Math.max(peak ?? 0, usage.maxPct);
      const action = usageAction(usage.maxPct, usage.regainMinutes);
      const where = `Meta usage at ${usage.maxPct ?? "?"}%${usage.regainMinutes ? `, asked to wait ${usage.regainMinutes} min` : ""}`;
      if (action === "stop") throw new MetaThrottled(`${where} — stopped early`);
      if (action === "slow") {
        slowdowns += 1;
        if (slowdowns > maxSlowdowns) throw new MetaThrottled(`${where} for too long — stopped early`);
        await sleep(slowMs);
      }
    },
  };
}

export type GraphResponse =
  | { kind: "response"; httpStatus: number; body: unknown; usage: MetaUsage }
  | { kind: "network"; message: string };

type GetOptions = {
  params?: Record<string, string | number | undefined>;
  /** Defaults to the system-user token. */
  accessToken?: string;
  timeoutMs?: number;
  /** Retries on rate-limit codes; every retry is a real call, so probes and batch reads use 0–1. */
  retries?: number;
};

/**
 * One GET that never throws on a Graph error — the caller classifies it. `pathOrUrl` is a relative
 * Graph path, or a `paging.next` URL (which already carries its token and params).
 */
export async function graphGetRaw(pathOrUrl: string, options: GetOptions = {}): Promise<GraphResponse> {
  const { token, version } = graphEnv();
  const { params = {}, accessToken = token, timeoutMs = 20_000, retries = 1 } = options;
  let url: string;
  if (pathOrUrl.startsWith(`${GRAPH_HOST}/`)) {
    url = pathOrUrl;
  } else {
    const built = new URL(`${GRAPH_HOST}/${version}/${pathOrUrl.replace(/^\/+/, "")}`);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) built.searchParams.set(key, String(value));
    }
    built.searchParams.set("access_token", accessToken);
    url = built.toString();
  }

  for (let attempt = 0; ; attempt++) {
    let response: Response;
    try {
      response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      return {
        kind: "network",
        message: timedOut
          ? `Meta did not answer within ${Math.round(timeoutMs / 1000)} s.`
          : redact(err instanceof Error ? err.message : String(err)),
      };
    }
    const body: unknown = await response.json().catch(() => null);
    const usage = parseUsage((name) => response.headers.get(name));
    const code = graphErrorOf(body)?.code;
    if (code !== undefined && RETRYABLE_CODES.has(code) && attempt < retries) {
      await sleep(1_000 * 2 ** attempt + Math.random() * 250);
      continue;
    }
    return { kind: "response", httpStatus: response.status, body, usage };
  }
}

/** graphGetRaw that throws MetaApiError (client.ts's class) on any failure. */
export async function graphGet<T>(pathOrUrl: string, options: GetOptions = {}): Promise<{ data: T; usage: MetaUsage }> {
  const res = await graphGetRaw(pathOrUrl, options);
  if (res.kind === "network") throw new MetaApiError(res.message);
  const error = graphErrorOf(res.body);
  if (error || res.httpStatus >= 400 || res.body === null || typeof res.body !== "object") {
    throw new MetaApiError(
      redact(error?.message ?? `Graph API request failed with HTTP ${res.httpStatus}`),
      error?.code,
      error?.error_subcode,
      error?.type,
      error?.fbtrace_id,
    );
  }
  return { data: res.body as T, usage: res.usage };
}

/** Every page of a list edge, following `paging.next`. Yields each page's rows with its usage. */
export async function* graphPages<T>(
  path: string,
  options: GetOptions = {},
): AsyncGenerator<{ rows: T[]; usage: MetaUsage }, void, void> {
  type Page = { data?: T[]; paging?: { next?: string } };
  let next: string | null = path;
  for (let page = 0; next !== null && page < MAX_PAGES; page++) {
    const url: string = next;
    const res: { data: Page; usage: MetaUsage } = await graphGet<Page>(url, page === 0 ? options : { ...options, params: undefined });
    const rows: T[] = Array.isArray(res.data.data) ? res.data.data : [];
    yield { rows, usage: res.usage };
    next = rows.length > 0 ? (res.data.paging?.next ?? null) : null;
  }
}

/** Reads that all fail the same way before any succeeds mean a systematic block, not bad ids. */
const SYSTEMATIC_AFTER = 3;

/**
 * Several nodes, one `GET /{id}?fields=…` each, 3 at a time. Meta retired the `?ids=a,b` multi-id
 * read in v26 ("The ids query parameter is deprecated in v26.0+", HTTP 500, seen 2026-09-28) and
 * serves v26 whatever version we ask for; the Batch API is a POST, which is not allowed here. So
 * callers keep the id lists short (only new or recently delivering items), `maxCalls` caps a run,
 * and when the first reads all fail the rest are not tried. `stopped` is set when the usage
 * governor asked to stop — whatever was read before that is still returned.
 */
export async function graphGetMany<T>(
  ids: (string | null | undefined)[],
  options: {
    fields: string;
    accessToken?: string;
    maxCalls?: number;
    onUsage?: (usage: MetaUsage) => Promise<void>;
  },
): Promise<{ found: Map<string, T>; failed: Map<string, string>; calls: number; stopped: string | null }> {
  const queue = [...new Set(ids.filter((id): id is string => Boolean(id)))];
  const found = new Map<string, T>();
  const failed = new Map<string, string>();
  const maxCalls = options.maxCalls ?? 10;
  let calls = 0;
  let stopped: string | null = null;
  let systematic: string | null = null;
  const worker = async () => {
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      const skip = stopped ?? systematic ?? (calls >= maxCalls ? "the call budget for this run is used up" : null);
      if (skip) {
        failed.set(id, `not tried: ${skip}`);
        continue;
      }
      calls += 1;
      try {
        const { data, usage } = await graphGet<T>(id, { params: { fields: options.fields }, accessToken: options.accessToken, retries: 0 });
        found.set(id, data);
        await options.onUsage?.(usage);
      } catch (err) {
        if (err instanceof MetaThrottled) {
          stopped = err.message;
          continue;
        }
        const message = err instanceof Error ? err.message : String(err);
        failed.set(id, message);
        if (found.size === 0 && failed.size >= SYSTEMATIC_AFTER) systematic = `every read failed (${message})`;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, queue.length) }, worker));
  return { found, failed, calls, stopped };
}

// ─── Classification (pure) ───────────────────────────────────────────────────────────────

export type ProbeClassification = {
  status: CapabilityStatus;
  code: number | null;
  subcode: number | null;
  message: string | null;
  fbtraceId: string | null;
  /** Requested fields Meta left out (it omits fields silently rather than erroring). */
  fieldsMissing: string[];
  /** Field names Meta did return — for a list edge, across all rows. */
  returned: string[];
  rows: number | null;
  /** Permissions or App-Review features Meta named as missing. */
  needs: string[];
};

export type ProbeOutcome =
  | { kind: "response"; httpStatus: number; body: unknown }
  | { kind: "network"; message: string };

const FEATURE_RE = /'(Page Public (?:Metadata|Content) Access)' feature/gi;
const QUOTED_PERMISSION_RE = /'([a-z_]+)' permission/gi;
const NAMED_MISSING_RE = /\b([a-z_]+) permission missing/i;

/** Status for a Graph error. Order matters: specific code+subcode pairs first, features before permissions (the PPMA text names both). */
export function statusForError(
  code: number | null,
  subcode: number | null,
  message: string,
): { status: CapabilityStatus; needs: string[] } {
  if (code === 10 && subcode === 2332002) return { status: "ad_library_auth", needs: [] };
  if (code === 210) return { status: "wrong_token", needs: [] };
  if (code === 100 && subcode === 33) return { status: "not_accessible", needs: [] };
  if (code === 200 && /two[- ]factor authentication/i.test(message)) return { status: "needs_2fa", needs: [] };
  const features = [...message.matchAll(FEATURE_RE)].map((m) => m[1]!);
  if (code === 10 && features.length) return { status: "needs_feature", needs: [...new Set(features)] };
  const permissions = [...message.matchAll(QUOTED_PERMISSION_RE)].map((m) => m[1]!);
  const named = NAMED_MISSING_RE.exec(message)?.[1];
  if (named) permissions.push(named);
  if ((code === 200 || code === 10) && (permissions.length || /permission/i.test(message))) {
    return { status: "needs_permission", needs: [...new Set(permissions)] };
  }
  return { status: "error", needs: [] };
}

/**
 * The research §6 rules: ok (all expected fields), partial (some left out), empty (200 with
 * `data: []` — unknown, never zero), then one status per observed error family.
 */
export function classifyProbe(
  outcome: ProbeOutcome,
  expect: { fields: string[]; listEdge: boolean },
): ProbeClassification {
  const base: ProbeClassification = {
    status: "error",
    code: null,
    subcode: null,
    message: null,
    fbtraceId: null,
    fieldsMissing: [],
    returned: [],
    rows: null,
    needs: [],
  };
  if (outcome.kind === "network") return { ...base, message: outcome.message };

  const error = graphErrorOf(outcome.body);
  if (error || outcome.httpStatus >= 400 || !outcome.body || typeof outcome.body !== "object") {
    const code = error?.code ?? null;
    const subcode = error?.error_subcode ?? null;
    const message = error?.message ?? `HTTP ${outcome.httpStatus} without an error body.`;
    return {
      ...base,
      ...statusForError(code, subcode, message),
      code,
      subcode,
      message,
      fbtraceId: error?.fbtrace_id ?? null,
    };
  }

  const body = outcome.body as Record<string, unknown>;
  const present = new Set<string>();
  let rows: number | null = null;
  if (expect.listEdge) {
    if (!Array.isArray(body.data)) return { ...base, message: "Meta answered without a data list." };
    rows = body.data.length;
    if (rows === 0) return { ...base, status: "empty", rows };
    for (const row of body.data) {
      if (row && typeof row === "object") for (const key of Object.keys(row)) present.add(key);
    }
  } else {
    for (const key of Object.keys(body)) present.add(key);
  }
  const fieldsMissing = expect.fields.filter((field) => !present.has(field));
  return {
    ...base,
    status: fieldsMissing.length ? "partial" : "ok",
    fieldsMissing,
    returned: [...present].sort(),
    rows,
  };
}

/** Scopes that unlock the rest of this registry (research §5.1) — flagged before any sync fails on them. */
export const WANTED_SCOPES = ["read_insights", "instagram_basic", "instagram_manage_insights"] as const;
const EXPIRY_WARNING_DAYS = 7;

const DebugTokenSchema = z.object({
  app_id: z.string().optional(),
  type: z.string().optional(),
  application: z.string().optional(),
  is_valid: z.boolean().optional(),
  expires_at: z.number().optional(),
  data_access_expires_at: z.number().optional(),
  issued_at: z.number().optional(),
  scopes: z.array(z.string()).optional(),
  granular_scopes: z.array(z.object({ scope: z.string(), target_ids: z.array(z.string()).optional() })).optional(),
  user_id: z.string().optional(),
  profile_id: z.string().optional(),
  error: z.object({ message: z.string().optional(), code: z.number().optional() }).optional(),
});

export type TokenDetail = {
  type: string | null;
  application: string | null;
  appId: string | null;
  isValid: boolean;
  /** ISO date, or "never". */
  expiresAt: string | null;
  dataAccessExpiresAt: string | null;
  issuedAt: string | null;
  scopes: string[];
  missingScopes: string[];
  /** Scopes limited to specific assets (empty = each scope covers every asset assigned to the user). */
  scopedToAssets: string[];
  userId: string | null;
  profileId: string | null;
};

const epoch = (seconds: number | undefined): string | null =>
  seconds === undefined ? null : seconds === 0 ? "never" : new Date(seconds * 1000).toISOString();

/** A `debug_token` answer → status. Never sees the token itself, only Meta's description of it. */
export function classifyToken(
  data: unknown,
  now: Date,
): { status: CapabilityStatus; message: string | null; fieldsMissing: string[]; detail: TokenDetail | null } {
  const parsed = DebugTokenSchema.safeParse(data);
  if (!parsed.success) {
    return { status: "error", message: "Meta's token check answered in an unexpected shape.", fieldsMissing: [], detail: null };
  }
  const t = parsed.data;
  const scopes = t.scopes ?? [];
  const missingScopes = WANTED_SCOPES.filter((s) => !scopes.includes(s));
  const detail: TokenDetail = {
    type: t.type ?? null,
    application: t.application ?? null,
    appId: t.app_id ?? null,
    isValid: t.is_valid === true,
    expiresAt: epoch(t.expires_at),
    dataAccessExpiresAt: epoch(t.data_access_expires_at),
    issuedAt: epoch(t.issued_at),
    scopes,
    missingScopes,
    scopedToAssets: (t.granular_scopes ?? []).filter((g) => g.target_ids?.length).map((g) => g.scope),
    userId: t.user_id ?? null,
    profileId: t.profile_id ?? null,
  };
  if (t.is_valid !== true) {
    return {
      status: "error",
      message: t.error?.message ?? "Meta says this login is no longer valid — generate a new token.",
      fieldsMissing: [],
      detail,
    };
  }
  const soonest = [t.expires_at, t.data_access_expires_at]
    .filter((s): s is number => typeof s === "number" && s > 0)
    .sort((a, b) => a - b)[0];
  if (soonest !== undefined && soonest * 1000 - now.getTime() < EXPIRY_WARNING_DAYS * 86_400_000) {
    return {
      status: "partial",
      message: `Expires on ${new Date(soonest * 1000).toISOString().slice(0, 10)} — generate a new token before then.`,
      fieldsMissing: missingScopes,
      detail,
    };
  }
  if (missingScopes.length) {
    return { status: "partial", message: `Missing permissions: ${missingScopes.join(", ")}.`, fieldsMissing: missingScopes, detail };
  }
  return { status: "ok", message: null, fieldsMissing: [], detail };
}

export type ScanRunLike = {
  status: string;
  startedAt: Date;
  finishedAt: Date | null;
  error: string | null;
  requests: number;
  trigger: string;
};

/** The Ad Library web page is read by the competitor scan, not the Graph API: its health is the last finished scan's. */
export function classifyScanRun(last: ScanRunLike | null): { status: CapabilityStatus; message: string | null } {
  if (!last) return { status: "empty", message: "No competitor scan has finished yet." };
  if (last.status === "success") return { status: "ok", message: null };
  if (last.status === "partial") {
    return { status: "partial", message: last.error ?? "The last scan read only part of the Ad Library." };
  }
  return { status: "error", message: last.error ?? `The last scan ended with status "${last.status}".` };
}

// ─── Registry ────────────────────────────────────────────────────────────────────────────

export type SourceId =
  | "own_ad_insights"
  | "own_ad_video_funnel"
  | "own_ad_placements"
  | "page_video_files"
  | "own_video_retention"
  | "own_post_insights"
  | "our_instagram_link"
  | "our_ig_media"
  | "ig_business_discovery"
  | "ad_library_web"
  | "competitor_page_metadata"
  | "competitor_posts"
  | "ad_library_api"
  | "token_system"
  | "token_page";

export type SourceGroup = "our_ads" | "our_page" | "instagram" | "competitors" | "access";

const GROUP_LABELS: Record<SourceGroup, string> = {
  our_ads: "Our ads — real performance",
  our_page: "Our page and videos",
  instagram: "Instagram",
  competitors: "Competitors",
  access: "Meta logins",
};

/** Samples the probes test against — our ids from the DB, so no call is spent finding them. */
type ProbeContext = {
  pageId: string;
  adAccountId: string | null;
  videoAdId: string | null;
  videoId: string | null;
  postId: string | null;
  igMediaId: string | null;
  igUserId: string | null;
  igHandle: string | null;
  competitorPageId: string | null;
};

type ProbeRequest = { path: string; params: Record<string, string> };
type ProbeSkip = { skip: { status: CapabilityStatus; message: string } };
type GraphProbe = {
  kind: "graph";
  token: "system" | "page";
  listEdge: boolean;
  expectFields: string[];
  build: (ctx: ProbeContext) => ProbeRequest | ProbeSkip;
};
type SourceProbe = GraphProbe | { kind: "debug_token"; which: "system" | "page" } | { kind: "scan_run" };

export type SourceDef = {
  id: SourceId;
  label: string;
  group: SourceGroup;
  /** Which login reads it; null = no Meta login (the Ad Library web page). */
  token: "system" | "page" | null;
  /** Owner-facing: what this source tells us, in plain English. */
  whatItGives: string;
  /** Owner steps that unlock it when it is blocked; [] when there is nothing to do. */
  howToUnlock: string[];
  /** Set when no setup can help us (the reason is shown instead of steps). */
  notAvailableReason?: string;
  /** When Meta answers but leaves the data out, this means setup is missing rather than "partly working". */
  missingMeansSetup?: boolean;
  /** Owner-facing text for a partial answer, instead of listing the missing field names. */
  missingText?: string;
  probe: SourceProbe;
};

const skip = (status: CapabilityStatus, message: string): ProbeSkip => ({ skip: { status, message } });

const STEPS_SCOPES = [
  "Business settings → Accounts → Instagram accounts: check whether @tnlusecurity is listed. If it is, assign it to the syncbot system user. If not, switch it to a Professional (Business) account, link it to the TNLU Security page (Page settings → Linked accounts → Instagram), add it to the business, then assign it to syncbot.",
  "developers.facebook.com → TNLU Security app: add the permissions read_insights, instagram_basic and instagram_manage_insights.",
  "Business settings → Users → System users → syncbot → Generate new token: tick those three and keep the 11 it already has. One new token unlocks every insights and Instagram source here — do it once, not per source.",
  "Put the new token in META_SYSTEM_USER_TOKEN on this computer and on the droplet, restart the app, then press Re-check.",
  "If Meta then asks for Two-Factor Authentication, turn it on for the admins of the page and the business.",
];
const STEPS_ADS_ACCESS = [
  "Business settings → Users → System users → syncbot → Assigned assets: make sure the ad account is assigned with permission to manage campaigns (ads_management).",
  "Press Re-check.",
];
const STEPS_PAGE_ACCESS = [
  "Business settings → Users → System users → syncbot → Assigned assets: make sure the TNLU Security page is assigned with full control (content, messages and insights).",
  "Press Re-check.",
];
const STEPS_PPMA = [
  "Finish Business Verification for the business (resubmitted on 27 Sep).",
  "developers.facebook.com → TNLU Security app → App Review → Permissions and Features: request Advanced Access to 'Page Public Metadata Access'.",
  "Attach a screencast of the competitor pages in this dashboard and a short note on the use case (market research on camera sellers in Georgia), then wait for Meta's review.",
  "Low priority: the Ad Library scan already has competitors' names, likes, categories and pictures.",
];
const STEPS_PPCA = [
  "Finish Business Verification for the business (resubmitted on 27 Sep).",
  "developers.facebook.com → TNLU Security app → App Review → Permissions and Features: request Advanced Access to 'Page Public Content Access'. Its review is stricter than PPMA's and approval is not guaranteed.",
  "Attach a screencast and a short note on the use case (comparing competitors' post engagement), then wait for Meta's review.",
];

const VIDEO_FUNNEL_FIELDS = [
  "video_play_actions",
  "video_p25_watched_actions",
  "video_p100_watched_actions",
  "video_thruplay_watched_actions",
  "video_avg_time_watched_actions",
  "video_play_curve_actions",
];

/** Narrow an account-edge insights probe to one known video ad (a random first row may be an image ad). */
function oneAd(adId: string | null): Record<string, string> {
  return adId ? { filtering: JSON.stringify([{ field: "ad.id", operator: "IN", value: [adId] }]) } : { limit: "50" };
}

export const SOURCES: readonly SourceDef[] = [
  {
    id: "own_ad_insights",
    group: "our_ads",
    token: "system",
    label: "Spend and results of our ads",
    whatItGives:
      "Spend, reach, frequency, clicks and Messenger conversations for every ad we have run — the real cost per result that says which of our ads work.",
    howToUnlock: STEPS_ADS_ACCESS,
    probe: {
      kind: "graph",
      token: "system",
      listEdge: true,
      expectFields: ["ad_id", "impressions", "reach", "frequency", "spend"],
      build: (c) =>
        c.adAccountId
          ? {
              path: `${c.adAccountId}/insights`,
              params: { level: "ad", date_preset: "maximum", limit: "1", fields: "ad_id,impressions,reach,frequency,spend,clicks,actions" },
            }
          : skip("error", "META_AD_ACCOUNT_IDS is not set."),
    },
  },
  {
    id: "own_ad_video_funnel",
    group: "our_ads",
    token: "system",
    label: "Video hook, hold and retention of our ads",
    whatItGives:
      "For every video ad: how many people stopped scrolling (hook = 3-second views ÷ impressions), how many kept watching (hold = ThruPlays ÷ 3-second views), average watch time, 25–100 % completion and Meta's second-by-second retention curve.",
    howToUnlock: STEPS_ADS_ACCESS,
    probe: {
      kind: "graph",
      token: "system",
      listEdge: true,
      expectFields: VIDEO_FUNNEL_FIELDS,
      // The retention curve only comes back on the account edge with level=ad (never on /{ad}/insights).
      build: (c) =>
        c.adAccountId
          ? {
              path: `${c.adAccountId}/insights`,
              params: { level: "ad", date_preset: "maximum", ...oneAd(c.videoAdId), fields: ["ad_id", ...VIDEO_FUNNEL_FIELDS].join(",") },
            }
          : skip("error", "META_AD_ACCOUNT_IDS is not set."),
    },
  },
  {
    id: "own_ad_placements",
    group: "our_ads",
    token: "system",
    label: "Results of our ads by placement",
    whatItGives:
      "The same video funnel and conversations split by placement — Facebook Feed, Reels, Stories, Instagram — so we can see where each video works.",
    howToUnlock: STEPS_ADS_ACCESS,
    probe: {
      kind: "graph",
      token: "system",
      listEdge: true,
      expectFields: ["publisher_platform", "platform_position", "impressions", "spend"],
      build: (c) =>
        c.adAccountId
          ? {
              path: `${c.adAccountId}/insights`,
              params: {
                level: "ad",
                date_preset: "maximum",
                breakdowns: "publisher_platform,platform_position",
                ...oneAd(c.videoAdId),
                fields: "ad_id,impressions,spend,video_thruplay_watched_actions,actions",
              },
            }
          : skip("error", "META_AD_ACCOUNT_IDS is not set."),
    },
  },
  {
    id: "page_video_files",
    group: "our_page",
    token: "page",
    label: "Our page's video files",
    whatItGives:
      "Each ad video's length, poster and a playable file — turns average watch time into \"% of the video watched\" and lets Gemini watch our own ads.",
    howToUnlock: STEPS_PAGE_ACCESS,
    probe: {
      kind: "graph",
      token: "page",
      listEdge: false,
      expectFields: ["length", "source", "picture"],
      build: (c) =>
        c.videoId
          ? { path: c.videoId, params: { fields: "length,source,picture,created_time,permalink_url" } }
          : skip("empty", "None of our ads has a video to test with yet."),
    },
  },
  {
    id: "own_video_retention",
    group: "our_page",
    token: "page",
    label: "Retention graph of our videos (organic + paid)",
    whatItGives:
      "Meta's retention graph and average watch time for each page video, across every ad and post that reuses it. It mixes organic and paid views, so it is kept apart from the per-ad numbers.",
    howToUnlock: STEPS_SCOPES,
    probe: {
      kind: "graph",
      token: "page",
      listEdge: true,
      expectFields: ["name", "values"],
      build: (c) =>
        c.videoId
          ? { path: `${c.videoId}/video_insights`, params: { metric: "total_video_retention_graph,total_video_avg_time_watched" } }
          : skip("empty", "None of our ads has a video to test with yet."),
    },
  },
  {
    id: "own_post_insights",
    group: "our_page",
    token: "page",
    label: "Insights of our page posts",
    whatItGives:
      "Views and watch time of each page post, organic and paid together. Meta currently answers with no data, which is expected to change with read_insights (not yet confirmed).",
    howToUnlock: STEPS_SCOPES,
    missingMeansSetup: true,
    probe: {
      kind: "graph",
      token: "page",
      listEdge: true,
      expectFields: ["name", "values"],
      build: (c) =>
        c.postId
          ? { path: `${c.postId}/insights`, params: { metric: "post_video_views,post_video_avg_time_watched" } }
          : skip("empty", "No post of ours to test with yet."),
    },
  },
  {
    id: "our_instagram_link",
    group: "instagram",
    token: "system",
    label: "Our Instagram account link",
    whatItGives:
      "Which Instagram business account is linked to the TNLU page. Our own Instagram insights and competitor lookups on Instagram both start from it.",
    howToUnlock: STEPS_SCOPES,
    missingMeansSetup: true,
    missingText: "Meta returns no linked Instagram account — either none is linked, or our login lacks instagram_basic.",
    probe: {
      kind: "graph",
      token: "system",
      listEdge: false,
      expectFields: ["instagram_business_account"],
      build: (c) => ({ path: c.pageId, params: { fields: "instagram_business_account,connected_instagram_account" } }),
    },
  },
  {
    id: "our_ig_media",
    group: "instagram",
    token: "system",
    label: "Instagram side of our ads",
    whatItGives: "Likes and comments on the Instagram posts behind our ads.",
    howToUnlock: STEPS_SCOPES,
    probe: {
      kind: "graph",
      token: "system",
      listEdge: false,
      expectFields: ["like_count", "comments_count"],
      build: (c) =>
        c.igMediaId
          ? { path: c.igMediaId, params: { fields: "like_count,comments_count,media_type,permalink,timestamp,username" } }
          : skip("empty", "None of our ads has an Instagram post to test with yet."),
    },
  },
  {
    id: "ig_business_discovery",
    group: "instagram",
    token: "system",
    label: "Competitors' Instagram (Business Discovery)",
    whatItGives:
      "Followers, post count and recent posts' likes and comments of any public business Instagram account, looked up by username — for example a competitor's.",
    howToUnlock: [
      ...STEPS_SCOPES,
      "Competitors' Instagram usernames are needed too: the scan picks them up from the Ad Library where it can; others have to be added by hand.",
    ],
    probe: {
      kind: "graph",
      token: "system",
      listEdge: false,
      expectFields: ["business_discovery"],
      build: (c) => {
        if (!c.igUserId) return skip("not_accessible", "No Instagram business account is linked to the page, and Business Discovery needs one.");
        if (!c.igHandle) return skip("empty", "No Instagram username to look up yet.");
        return { path: c.igUserId, params: { fields: `business_discovery.username(${c.igHandle}){followers_count,media_count}` } };
      },
    },
  },
  {
    id: "ad_library_web",
    group: "competitors",
    token: null,
    label: "Ad Library web page (competitor ads)",
    whatItGives:
      "Every live competitor ad in Georgia — creative, text, start date, placements and how many copies run — read by the competitor scan without a Meta login. Meta shows no spend or impressions for Georgian ads.",
    howToUnlock: [],
    probe: { kind: "scan_run" },
  },
  {
    id: "competitor_page_metadata",
    group: "competitors",
    token: "system",
    label: "Competitors' page facts (PPMA)",
    whatItGives: "Competitors' follower counts, category, contact details and rating straight from Meta, plus searching pages by keyword.",
    howToUnlock: STEPS_PPMA,
    probe: {
      kind: "graph",
      token: "system",
      listEdge: false,
      expectFields: ["name", "fan_count", "followers_count", "category"],
      build: (c) =>
        c.competitorPageId
          ? { path: c.competitorPageId, params: { fields: "id,name,fan_count,followers_count,category" } }
          : skip("empty", "No competitor page found yet — run a competitor scan first."),
    },
  },
  {
    id: "competitor_posts",
    group: "competitors",
    token: "system",
    label: "Competitors' posts and engagement (PPCA)",
    whatItGives: "Competitors' organic posts with their reaction, comment and share counts — the most valuable competitor signal Meta has.",
    howToUnlock: STEPS_PPCA,
    probe: {
      kind: "graph",
      token: "system",
      listEdge: true,
      expectFields: ["created_time"],
      build: (c) =>
        c.competitorPageId
          ? { path: `${c.competitorPageId}/posts`, params: { fields: "message,created_time", limit: "1" } }
          : skip("empty", "No competitor page found yet — run a competitor scan first."),
    },
  },
  {
    id: "ad_library_api",
    group: "competitors",
    token: "system",
    label: "Official Ad Library API",
    whatItGives: "Meta's official, documented ad archive.",
    howToUnlock: [],
    notAvailableReason:
      "Not available for Georgia: the API only returns ads shown in the EU and ads about politics or social issues, so Georgian camera ads never appear in it, even with access. The Ad Library web page is our competitor source instead.",
    probe: {
      kind: "graph",
      token: "system",
      listEdge: true,
      expectFields: ["id"],
      build: () => ({
        path: "ads_archive",
        params: {
          search_terms: "camera",
          ad_reached_countries: '["GE"]',
          ad_type: "ALL",
          ad_active_status: "ALL",
          fields: "id,page_id",
          limit: "1",
        },
      }),
    },
  },
  {
    id: "token_system",
    group: "access",
    token: "system",
    label: "App login (syncbot system user)",
    whatItGives: "The long-lived login the app uses for ads, the page and Instagram. The check reads which permissions it carries and when it expires.",
    howToUnlock: STEPS_SCOPES,
    probe: { kind: "debug_token", which: "system" },
  },
  {
    id: "token_page",
    group: "access",
    token: "page",
    label: "Page login (TNLU Security)",
    whatItGives: "Derived from the app login; reads the page's own videos, posts and insights. Its permissions are the app login's.",
    howToUnlock: [...STEPS_PAGE_ACCESS.slice(0, 1), "Missing permissions come from the app login — follow the steps under \"App login\"."],
    probe: { kind: "debug_token", which: "page" },
  },
];

const SOURCE_BY_ID = new Map(SOURCES.map((s) => [s.id, s]));

export function sourceDef(id: SourceId): SourceDef {
  return SOURCE_BY_ID.get(id)!;
}

// ─── Owner-facing view (pure) ────────────────────────────────────────────────────────────

export type CapabilityBadge = "ok" | "partial" | "needs_setup" | "not_available" | "error" | "unchecked";

export type CapabilityView = {
  id: SourceId;
  label: string;
  group: SourceGroup;
  groupLabel: string;
  token: "system" | "page" | null;
  whatItGives: string;
  howToUnlock: string[];
  notAvailableReason: string | null;
  /** null = never checked. */
  status: CapabilityStatus | null;
  badge: CapabilityBadge;
  /** One plain-English line on the current state. */
  summary: string;
  code: number | null;
  subcode: number | null;
  /** Meta's own wording, when it answered with an error. */
  message: string | null;
  fbtraceId: string | null;
  fieldsMissing: string[];
  apiVersionServed: string | null;
  apiVersionRequested: string | null;
  /** ISO time of the last check. */
  checkedAt: string | null;
};

export type CapabilityRowLike = {
  status: string;
  code: number | null;
  subcode: number | null;
  message: string | null;
  fbtraceId: string | null;
  apiVersionServed: string | null;
  fieldsMissing: string[];
  detail: unknown;
  checkedAt: Date;
};

export function badgeFor(def: SourceDef, status: CapabilityStatus | null): CapabilityBadge {
  if (status === null) return "unchecked";
  if (status === "ok") return "ok";
  if (def.notAvailableReason || status === "ad_library_auth") return "not_available";
  if (status === "partial" || status === "empty") return def.missingMeansSetup ? "needs_setup" : "partial";
  if (status === "error") return "error";
  return "needs_setup";
}

function needsOf(detail: unknown): string[] {
  const needs = (detail as { needs?: unknown } | null)?.needs;
  return Array.isArray(needs) ? needs.filter((n): n is string => typeof n === "string") : [];
}

export function summaryFor(def: SourceDef, row: CapabilityRowLike | null): string {
  if (!row || !isCapabilityStatus(row.status)) return "Not checked yet — press Re-check.";
  const status = row.status;
  const needs = needsOf(row.detail);
  if (def.probe.kind === "debug_token") {
    const detail = row.detail as Partial<TokenDetail> | null;
    const life = detail?.expiresAt === "never" ? "never expires" : detail?.expiresAt ? `expires ${detail.expiresAt.slice(0, 10)}` : null;
    if (status === "ok") return `Valid${life ? `, ${life}` : ""} · ${detail?.scopes?.length ?? "?"} permissions.`;
    if (status === "partial") {
      return row.fieldsMissing.length && detail?.expiresAt === "never"
        ? `Valid and never expires, but missing ${row.fieldsMissing.join(", ")}.`
        : (row.message ?? "Valid, but incomplete.");
    }
  }
  switch (status) {
    case "ok":
      return "Working.";
    case "partial":
      if (def.missingText) return def.missingText;
      return row.fieldsMissing.length ? `Works, but Meta leaves out: ${row.fieldsMissing.join(", ")}.` : (row.message ?? "Partly working.");
    case "empty":
      return row.message && !row.code ? row.message : "Meta answers with no data — treat it as unknown, not zero.";
    case "needs_permission":
      return needs.length ? `Needs the ${needs.join(" / ")} permission.` : "Needs a permission our Meta login does not have.";
    case "needs_feature":
      return `Needs Meta's App Review approval for ${needs.length ? needs.join(" or ") : "a Page Public Access feature"}.`;
    case "needs_2fa":
      return "Meta requires Two-Factor Authentication on the page's admins.";
    case "wrong_token":
      return "Meta wants a different kind of login for this (a page token of that page).";
    case "not_accessible":
      return row.message && !row.code ? row.message : "Meta won't load it with our login — not linked, or a permission is missing.";
    case "ad_library_auth":
      return "Meta has not approved Ad Library API access for this app.";
    case "error":
      return `Check failed: ${row.message ?? "unknown error"}`;
  }
}

export function toView(def: SourceDef, row: CapabilityRowLike | null, apiVersionRequested: string | null): CapabilityView {
  const status = row && isCapabilityStatus(row.status) ? row.status : null;
  return {
    id: def.id,
    label: def.label,
    group: def.group,
    groupLabel: GROUP_LABELS[def.group],
    token: def.token,
    whatItGives: def.whatItGives,
    howToUnlock: def.howToUnlock,
    notAvailableReason: def.notAvailableReason ?? null,
    status,
    badge: badgeFor(def, status),
    summary: summaryFor(def, row),
    code: row?.code ?? null,
    subcode: row?.subcode ?? null,
    message: row?.message ?? null,
    fbtraceId: row?.fbtraceId ?? null,
    fieldsMissing: row?.fieldsMissing ?? [],
    apiVersionServed: row?.apiVersionServed ?? null,
    apiVersionRequested,
    checkedAt: row?.checkedAt.toISOString() ?? null,
  };
}

/** A block older than this is tried again: the owner may have fixed it without pressing Re-check. */
const STALE_BLOCK_MS = 3 * 86_400_000;

export function usableFromRow(row: { status: string; checkedAt: Date } | null, now: Date): boolean {
  if (!row || !isBlockedStatus(row.status)) return true;
  return now.getTime() - row.checkedAt.getTime() > STALE_BLOCK_MS;
}

// ─── DB-facing API ───────────────────────────────────────────────────────────────────────

/** Can a sync read this source? Unknown (never probed) and transient errors count as usable. */
export async function isSourceUsable(id: SourceId): Promise<boolean> {
  const row = await prisma.metaCapability.findUnique({ where: { source: id }, select: { status: true, checkedAt: true } });
  return usableFromRow(row, new Date());
}

/** Why a source is blocked (for a sync's "skipped" note), or null when it is usable. */
export async function sourceBlock(id: SourceId): Promise<{ status: CapabilityStatus; message: string } | null> {
  const row = await prisma.metaCapability.findUnique({ where: { source: id } });
  if (!row || usableFromRow(row, new Date()) || !isCapabilityStatus(row.status)) return null;
  return { status: row.status, message: summaryFor(sourceDef(id), row) };
}

export async function listCapabilities(): Promise<CapabilityView[]> {
  const rows = await prisma.metaCapability.findMany();
  const byId = new Map(rows.map((r) => [r.source, r]));
  // The web scrape's health changes with every scan, not every probe — read it live.
  const scan = await scanRunRecord();
  const scanRow: CapabilityRowLike = { ...scan.record, checkedAt: scan.at ?? new Date() };
  const requested = process.env.META_GRAPH_API_VERSION ?? null;
  return SOURCES.map((def) => toView(def, def.id === "ad_library_web" ? scanRow : (byId.get(def.id) ?? null), requested));
}

// ─── Probe ───────────────────────────────────────────────────────────────────────────────

type CapabilityRecord = {
  source: SourceId;
  status: CapabilityStatus;
  code: number | null;
  subcode: number | null;
  message: string | null;
  fbtraceId: string | null;
  apiVersionServed: string | null;
  fieldsMissing: string[];
  detail: Record<string, unknown>;
};

const PROBE_TIMEOUT_MS = 10_000;
const PROBE_CONCURRENCY = 4;

const clip = (text: string | null) => (text === null ? null : redact(text).slice(0, 600));

function recordFromClassification(
  source: SourceId,
  c: ProbeClassification,
  extra: { apiVersionServed: string | null; detail: Record<string, unknown> },
): CapabilityRecord {
  return {
    source,
    status: c.status,
    code: c.code,
    subcode: c.subcode,
    message: clip(c.message),
    fbtraceId: c.fbtraceId,
    apiVersionServed: extra.apiVersionServed,
    fieldsMissing: c.fieldsMissing,
    detail: { needs: c.needs, returned: c.returned.slice(0, 60), rows: c.rows, ...extra.detail },
  };
}

function usageDetail(res: GraphResponse): Record<string, unknown> {
  if (res.kind !== "response") return {};
  return { httpStatus: res.httpStatus, usage: res.usage.headers, maxUsagePct: res.usage.maxPct, tier: res.usage.tier };
}

/** A page-token source when the page token itself could not be derived: the derivation's error is the answer. */
function pageTokenFailure(source: SourceId, err: unknown): CapabilityRecord {
  const meta = err instanceof MetaApiError ? err : null;
  const message = `Could not get the page login: ${err instanceof Error ? err.message : String(err)}`;
  const { status, needs } = statusForError(meta?.code ?? null, meta?.subcode ?? null, message);
  return {
    source,
    status,
    code: meta?.code ?? null,
    subcode: meta?.subcode ?? null,
    message: clip(message),
    fbtraceId: meta?.fbtraceId ?? null,
    apiVersionServed: null,
    fieldsMissing: [],
    detail: { needs },
  };
}

type ProbeTokens = { page: string | null; pageError: unknown };

async function probeGraph(def: SourceDef, spec: GraphProbe, ctx: ProbeContext, tokens: ProbeTokens) {
  const built = spec.build(ctx);
  if ("skip" in built) {
    const record: CapabilityRecord = {
      source: def.id,
      status: built.skip.status,
      code: null,
      subcode: null,
      message: built.skip.message,
      fbtraceId: null,
      apiVersionServed: null,
      fieldsMissing: [],
      detail: { skipped: true },
    };
    return { record, body: null as unknown };
  }
  if (spec.token === "page" && !tokens.page) return { record: pageTokenFailure(def.id, tokens.pageError), body: null as unknown };
  const started = Date.now();
  const res = await graphGetRaw(built.path, {
    params: built.params,
    accessToken: spec.token === "page" ? tokens.page! : undefined,
    timeoutMs: PROBE_TIMEOUT_MS,
    retries: 0,
  });
  const c = classifyProbe(res, { fields: spec.expectFields, listEdge: spec.listEdge });
  const record = recordFromClassification(def.id, c, {
    apiVersionServed: res.kind === "response" ? res.usage.apiVersion : null,
    detail: { request: built, ...usageDetail(res), durationMs: Date.now() - started },
  });
  return { record, body: res.kind === "response" ? res.body : null };
}

async function probeToken(source: SourceId, token: string | null, tokenError: unknown): Promise<CapabilityRecord> {
  if (!token) return pageTokenFailure(source, tokenError);
  const appId = process.env.META_APP_ID;
  const appSecret = process.env.META_APP_SECRET;
  // An app token (id|secret) can inspect any token of the app; without the secret the token inspects itself.
  const inspector = appId && appSecret ? `${appId}|${appSecret}` : token;
  const res = await graphGetRaw("debug_token", {
    params: { input_token: token },
    accessToken: inspector,
    timeoutMs: PROBE_TIMEOUT_MS,
    retries: 0,
  });
  // Never store this request's params: they hold the token being inspected.
  const detailBase = { request: { path: "debug_token" }, ...usageDetail(res) };
  const apiVersionServed = res.kind === "response" ? res.usage.apiVersion : null;
  if (res.kind === "network" || graphErrorOf(res.body) || res.httpStatus >= 400) {
    return recordFromClassification(source, classifyProbe(res, { fields: [], listEdge: false }), { apiVersionServed, detail: detailBase });
  }
  const t = classifyToken((res.body as { data?: unknown } | null)?.data, new Date());
  return {
    source,
    status: t.status,
    code: null,
    subcode: null,
    message: clip(t.message),
    fbtraceId: null,
    apiVersionServed,
    fieldsMissing: t.fieldsMissing,
    detail: { ...detailBase, ...(t.detail ?? {}) },
  };
}

/** The Ad Library web page's record, from the latest finished scan; `at` is when that scan ended. */
async function scanRunRecord(): Promise<{ record: CapabilityRecord; at: Date | null }> {
  const [last, running] = await Promise.all([
    prisma.competitorScanRun.findFirst({ where: { status: { not: "running" } }, orderBy: { startedAt: "desc" } }),
    prisma.competitorScanRun.findFirst({ where: { status: "running" }, select: { startedAt: true } }),
  ]);
  const { status, message } = classifyScanRun(last);
  const record: CapabilityRecord = {
    source: "ad_library_web",
    status,
    code: null,
    subcode: null,
    message: clip(message),
    fbtraceId: null,
    apiVersionServed: null,
    fieldsMissing: [],
    detail: {
      lastRunAt: last?.startedAt.toISOString() ?? null,
      finishedAt: last?.finishedAt?.toISOString() ?? null,
      lastRunStatus: last?.status ?? null,
      requests: last?.requests ?? null,
      runningSince: running?.startedAt.toISOString() ?? null,
    },
  };
  return { record, at: last ? (last.finishedAt ?? last.startedAt) : null };
}

const storyPage = (story: string | null | undefined): string | null => /^(\d+)_\d+$/.exec(story ?? "")?.[1] ?? null;

/** Sample ids for the probes, from what the syncs already stored — no Graph call. */
async function loadProbeContext(pageId: string): Promise<ProbeContext> {
  const accountIds = (process.env.META_AD_ACCOUNT_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const adAccountId = process.env.META_DEDICATED_AD_ACCOUNT_ID || accountIds[0] || null;
  const [videoStat, igStat, recent, competitor] = await Promise.all([
    prisma.adCreativeStat.findFirst({
      where: { pageId, videoId: { not: null }, views3s: { not: null } },
      orderBy: { impressions: "desc" },
      select: { adId: true, videoId: true },
    }),
    prisma.adCreativeStat.findFirst({
      where: { pageId, igMediaId: { not: null } },
      orderBy: { lastDay: { sort: "desc", nulls: "last" } },
      select: { igMediaId: true },
    }),
    prisma.adCreativeStat.findMany({ where: { pageId }, orderBy: { impressions: "desc" }, select: { raw: true }, take: 50 }),
    prisma.competitorPage.findMany({
      where: { status: "competitor" },
      orderBy: { likeCount: { sort: "desc", nulls: "last" } },
      select: { pageId: true, details: true },
      take: 50,
    }),
  ]);
  const videoAd = videoStat
    ? await prisma.ad.findUnique({ where: { adId: videoStat.adId }, select: { postId: true } })
    : await prisma.ad.findFirst({ where: { postId: { startsWith: `${pageId}_` } }, select: { postId: true } });
  const raws = recent.map((r) => r.raw as { creative?: { instagram_user_id?: string }; ig?: { username?: string } } | null);
  const competitorHandle = competitor
    .map((c) => (c.details as { igUsername?: string | null } | null)?.igUsername)
    .find((h): h is string => Boolean(h));
  return {
    pageId,
    adAccountId,
    videoAdId: videoStat?.adId ?? null,
    videoId: videoStat?.videoId ?? null,
    postId: storyPage(videoAd?.postId) === pageId ? (videoAd?.postId ?? null) : null,
    igMediaId: igStat?.igMediaId ?? null,
    igUserId: raws.map((r) => r?.creative?.instagram_user_id).find((id): id is string => Boolean(id)) ?? null,
    igHandle: competitorHandle ?? raws.map((r) => r?.ig?.username).find((h): h is string => Boolean(h)) ?? null,
    competitorPageId: competitor[0]?.pageId ?? null,
  };
}

const DiscoverySchema = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      creative: z
        .object({
          video_id: z.string().optional(),
          effective_object_story_id: z.string().optional(),
          effective_instagram_media_id: z.string().optional(),
          instagram_user_id: z.string().optional(),
        })
        .optional(),
    }),
  ),
});

/** Before the first creative sync the DB has no sample ids: one ads-edge call finds them. */
async function discoverSamples(ctx: ProbeContext): Promise<void> {
  if (!ctx.adAccountId || (ctx.videoAdId && ctx.igMediaId && ctx.igUserId)) return;
  const res = await graphGetRaw(`${ctx.adAccountId}/ads`, {
    params: { fields: "id,creative{video_id,effective_object_story_id,effective_instagram_media_id,instagram_user_id}", limit: "50" },
    timeoutMs: PROBE_TIMEOUT_MS,
    retries: 0,
  });
  if (res.kind !== "response") return;
  const parsed = DiscoverySchema.safeParse(res.body);
  if (!parsed.success) return;
  const ours = parsed.data.data.filter((ad) => storyPage(ad.creative?.effective_object_story_id) === ctx.pageId);
  const video = ours.find((ad) => ad.creative?.video_id);
  if (!ctx.videoAdId && video) {
    ctx.videoAdId = video.id;
    ctx.videoId = video.creative!.video_id!;
    ctx.postId ??= video.creative!.effective_object_story_id ?? null;
  }
  ctx.igMediaId ??= ours.map((ad) => ad.creative?.effective_instagram_media_id).find((id): id is string => Boolean(id)) ?? null;
  ctx.igUserId ??= ours.map((ad) => ad.creative?.instagram_user_id).find((id): id is string => Boolean(id)) ?? null;
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

async function persist(records: CapabilityRecord[]): Promise<void> {
  const checkedAt = new Date();
  for (const r of records) {
    const data = {
      status: r.status,
      code: r.code,
      subcode: r.subcode,
      message: r.message,
      fbtraceId: r.fbtraceId,
      apiVersionServed: r.apiVersionServed,
      fieldsMissing: r.fieldsMissing,
      detail: r.detail as Prisma.InputJsonValue,
      checkedAt,
    };
    await prisma.metaCapability.upsert({ where: { source: r.source }, create: { source: r.source, ...data }, update: data });
  }
}

async function probeAll(): Promise<{ checked: number; blocked: number }> {
  const pageId = process.env.META_PAGE_ID;
  if (!pageId) throw new Error("META_PAGE_ID is not set in .env.");
  graphEnv(); // fail fast on a missing token/version rather than recording 13 identical errors

  const ctx = await loadProbeContext(pageId);
  const tokens: ProbeTokens = { page: null, pageError: null };
  try {
    tokens.page = await getPageAccessToken(pageId);
  } catch (err) {
    tokens.pageError = err;
  }
  await discoverSamples(ctx);

  const records: CapabilityRecord[] = [];
  // The two Instagram reads run first and feed Business Discovery: a linked business account is the
  // id to call it on, and our own username is a handle to look up when no competitor handle is known.
  const first = await Promise.all(
    (["our_instagram_link", "our_ig_media"] as const).map(async (id) => {
      const def = sourceDef(id);
      return def.probe.kind === "graph" ? probeGraph(def, def.probe, ctx, tokens) : null;
    }),
  );
  const [link, media] = first;
  for (const r of first) if (r) records.push(r.record);
  const linked = (link?.body as { instagram_business_account?: { id?: string } } | null)?.instagram_business_account?.id;
  if (linked) ctx.igUserId = linked;
  ctx.igHandle ??= (media?.body as { username?: string } | null)?.username ?? null;

  const rest = SOURCES.filter((def) => !["our_instagram_link", "our_ig_media"].includes(def.id) && def.probe.kind !== "scan_run");
  const results = await mapLimit(rest, PROBE_CONCURRENCY, async (def): Promise<CapabilityRecord> => {
    const probe = def.probe;
    if (probe.kind === "debug_token") {
      return probe.which === "system"
        ? probeToken(def.id, graphEnv().token, null)
        : probeToken(def.id, tokens.page, tokens.pageError);
    }
    if (probe.kind === "graph") return (await probeGraph(def, probe, ctx, tokens)).record;
    throw new Error(`unreachable probe kind for ${def.id}`);
  });
  records.push(...results, (await scanRunRecord()).record);

  await persist(records);
  return { checked: records.length, blocked: records.filter((r) => BLOCKED.has(r.status)).length };
}

let inFlight: Promise<{ checked: number; blocked: number }> | null = null;

/**
 * Checks every source now: ~15 read-only GETs, 4 at a time, 10 s timeout each — a few seconds in
 * total, so the "Re-check" button waits for it. Concurrent callers share one run.
 */
export function runCapabilityProbe(): Promise<{ checked: number; blocked: number }> {
  inFlight ??= probeAll().finally(() => {
    inFlight = null;
  });
  return inFlight;
}
