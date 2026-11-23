import { getPersonalMessengerPageToken } from "@/lib/meta/messengerLoginStore";

const GRAPH_HOST = "https://graph.facebook.com";

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is not set in .env — see README.md's Manual setup steps.`);
  }
  return value;
}

/** Meta answered the request, and the answer was an error (or not Graph's JSON at all). */
export class MetaApiError extends Error {
  constructor(
    message: string,
    public readonly code?: number,
    public readonly subcode?: number,
    public readonly type?: string,
    public readonly fbtraceId?: string,
    /** Set when Meta answered over HTTP; the uncoded "HTTP 503 with an HTML page" case is told apart by it. */
    public readonly httpStatus?: number,
  ) {
    super(message);
    this.name = "MetaApiError";
  }
}

/**
 * The request got no complete answer from Meta: the connection failed, timed out, or the reply was
 * cut off mid-body. Deliberately not a MetaApiError — callers read that class as "Meta looked at the
 * request and refused it", which is not what happened (and, for a POST, it may even have been applied).
 */
export class GraphNetworkError extends Error {
  constructor(
    message: string,
    public readonly attempts: number,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "GraphNetworkError";
  }
}

// Graph API rate-limit / transient-capacity error codes worth retrying.
// 4 = app-level rate limit, 17 = user-level rate limit, 32 = page-level rate limit,
// 80004 = ad-account rate limit, 613 = custom/ads rate limit, 1 = unknown/transient.
const RETRYABLE_CODES = new Set([1, 2, 4, 17, 32, 613, 80004]);

/**
 * How long a GET may take, headers and body together, before it counts as a dropped connection. Long
 * enough for the heaviest insights breakdown page; without it a half-open socket hangs a sync forever.
 * POSTs get none: a POST that timed out may still have been applied.
 */
export const GET_TIMEOUT_MS = 60_000;

/** fetch() failure codes that mean the connection broke or never came up: worth another try for a GET. */
const TRANSIENT_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EPIPE",
  "ECONNABORTED",
  "ENETDOWN",
  "ENETUNREACH",
  "EHOSTUNREACH",
]);

/**
 * The subset that fails before a single byte of the request has left — DNS never resolved, or the TCP
 * connection was never established. Only these let a POST be retried: anything later (a reset, a
 * timeout, a 5xx) may come after Meta already applied it, and a Send API call applied twice is a
 * customer messaged twice.
 */
const NOT_SENT_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"]);

export type HttpMethod = "GET" | "POST" | "DELETE";

type GraphErrorBody = { message?: string; type?: string; code?: number; error_subcode?: number; fbtrace_id?: string };

/** Why one attempt failed — the input to the retry decision. */
export type GraphFailure =
  /** Meta answered with Graph's JSON error object. */
  | { kind: "graph"; status: number; error: GraphErrorBody }
  /** Meta (or something in front of it) answered, but not with Graph JSON: an HTML 503, an empty 200. */
  | { kind: "http"; status: number }
  /** No complete answer. `request` = fetch() itself threw; `body` = the reply broke off mid-body. */
  | { kind: "network"; phase: "request" | "body"; error: unknown };

export type GraphFetchDeps = {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  sleep: (ms: number) => Promise<void>;
  /** Per-attempt deadline for GETs (headers and body together). */
  getTimeoutMs: number;
};

export const defaultGraphFetchDeps: GraphFetchDeps = {
  fetch: (url, init) => fetch(url, init),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  getTimeoutMs: GET_TIMEOUT_MS,
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Every string `code` on an error, its cause chain and an AggregateError's members (happy-eyeballs connects). */
function networkCodes(err: unknown, depth = 0): string[] {
  if (!isObject(err) || depth > 4) return [];
  const codes: string[] = [];
  if (typeof err.code === "string") codes.push(err.code);
  if (Array.isArray(err.errors)) for (const inner of err.errors) codes.push(...networkCodes(inner, depth + 1));
  if ("cause" in err) codes.push(...networkCodes(err.cause, depth + 1));
  return codes;
}

function isTimeout(err: unknown): boolean {
  return isObject(err) && (err.name === "TimeoutError" || err.name === "AbortError");
}

/**
 * A failure of the connection rather than of the request: undici's `TypeError: fetch failed` (and
 * `terminated`, a body cut off mid-stream), a known socket/DNS code, any UND_ERR_* code, or our own
 * GET deadline. A malformed URL is also a TypeError — but a programming error, never retried.
 */
export function isTransientNetworkError(err: unknown): boolean {
  if (isTimeout(err)) return true;
  const codes = networkCodes(err);
  if (codes.some((code) => TRANSIENT_NETWORK_CODES.has(code) || code.startsWith("UND_ERR_"))) return true;
  return err instanceof TypeError && (err.message === "fetch failed" || err.message === "terminated");
}

/** Whether the request provably never reached Meta, so even a POST may be sent again. */
export function wasNeverSent(err: unknown): boolean {
  return networkCodes(err).some((code) => NOT_SENT_CODES.has(code));
}

/**
 * The retry policy. Graph's own retryable codes (rate limits, "temporarily unavailable") retry for every
 * method, as they always have: Meta rejected the call, so nothing was applied. Everything without a
 * Graph error body retries only for idempotent GETs — the one exception being a POST that never left
 * this machine.
 */
export function isRetryableFailure(method: HttpMethod, failure: GraphFailure): boolean {
  switch (failure.kind) {
    case "graph":
      return failure.error.code !== undefined && RETRYABLE_CODES.has(failure.error.code);
    case "http":
      // A 2xx that isn't JSON is a reply cut short (prod has "pagination request failed with HTTP 200").
      return method === "GET" && (failure.status >= 500 || failure.status === 429 || (failure.status >= 200 && failure.status < 300));
    case "network":
      if (method === "GET") return isTransientNetworkError(failure.error);
      return failure.phase === "request" && wasNeverSent(failure.error);
  }
}

/** Retry n (0-based) waits 0.5 s, 1 s, 2 s… plus jitter. */
function backoffMs(attempt: number): number {
  return 500 * 2 ** attempt + Math.random() * 250;
}

const SECRET_PARAM_RE = /((?:access_token|input_token|appsecret_proof|client_secret|fb_exchange_token)=)[^&\s"'<>]+/gi;
// Meta tokens all start with "EAA"; caught even when they turn up outside a query string.
const BARE_TOKEN_RE = /\bEAA[A-Za-z0-9]{20,}/g;

/** Strips anything token-shaped. A GET's URL (and every paging.next) carries the access token in its query. */
export function redactSecrets(text: string): string {
  return text.replace(SECRET_PARAM_RE, "$1[redacted]").replace(BARE_TOKEN_RE, "EAA[redacted]");
}

/** One error's own text: its message (or name) plus a socket code the message doesn't already show. */
function ownText(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const own = typeof (err as { code?: unknown }).code === "string" ? String((err as { code?: unknown }).code) : null;
  const members = err instanceof AggregateError ? err.errors.flatMap((inner) => networkCodes(inner)) : [];
  const codes = [...new Set([own, ...members].filter((code): code is string => Boolean(code) && !err.message.includes(code!)))];
  const base = err.message || err.name;
  return codes.length > 0 ? `${base} [${codes.join(", ")}]` : base;
}

/**
 * An error and its cause chain as one line, token-redacted: what a SyncRun row and a log line need.
 * `TypeError: fetch failed` alone (all prod ever recorded) says nothing; its cause says ECONNRESET.
 */
export function describeError(err: unknown): string {
  const parts: string[] = [];
  let current: unknown = err;
  for (let depth = 0; current !== undefined && current !== null && depth < 5; depth += 1) {
    const text = ownText(current);
    if (text && !parts.some((part) => part.includes(text))) parts.push(text);
    current = current instanceof Error ? current.cause : undefined;
  }
  return redactSecrets(parts.join(" ← ")).slice(0, 1_000);
}

function describeNetworkFailure(error: unknown, timeoutMs: number): string {
  if (isTimeout(error)) return `no complete reply within ${Math.round(timeoutMs / 1000)} s`;
  return describeError(error);
}

/** The error a failed attempt is reported as. `label` stands in for the URL, whose query holds the token. */
function failureToError(failure: GraphFailure, label: string, attempts: number, timeoutMs: number): Error {
  const tries = attempts > 1 ? `, ${attempts} attempts` : "";
  switch (failure.kind) {
    case "graph":
      // Graph's own message, unchanged: callers and the dashboard show it as Meta wrote it.
      return new MetaApiError(
        failure.error.message ?? `Graph API request failed with HTTP ${failure.status} (${label}${tries})`,
        failure.error.code,
        failure.error.error_subcode,
        failure.error.type,
        failure.error.fbtrace_id,
        failure.status,
      );
    case "http":
      return new MetaApiError(
        `Graph API request failed with HTTP ${failure.status}, no Graph JSON in the reply (${label}${tries})`,
        undefined,
        undefined,
        undefined,
        undefined,
        failure.status,
      );
    case "network":
      return new GraphNetworkError(
        redactSecrets(
          `Graph ${label} failed${attempts > 1 ? ` after ${attempts} attempts` : ""}` +
            `${failure.phase === "body" ? " while reading the reply" : ""}: ${describeNetworkFailure(failure.error, timeoutMs)}`,
        ),
        attempts,
        { cause: failure.error },
      );
  }
}

async function attemptOnce(
  url: string,
  method: HttpMethod,
  body: BodyInit | undefined,
  deps: GraphFetchDeps,
): Promise<{ ok: true; json: unknown } | { ok: false; failure: GraphFailure }> {
  // The signal also bounds reading the body, which is where a half-dead connection usually stalls.
  const signal = method === "GET" ? AbortSignal.timeout(deps.getTimeoutMs) : undefined;
  let response: Response;
  try {
    response = await deps.fetch(url, { method, ...(body !== undefined ? { body } : {}), ...(signal ? { signal } : {}) });
  } catch (error) {
    return { ok: false, failure: { kind: "network", phase: "request", error } };
  }

  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    return { ok: false, failure: { kind: "network", phase: "body", error } };
  }

  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }

  const hasError = isObject(json) && Boolean(json.error);
  if (response.ok && isObject(json) && !hasError) return { ok: true, json };
  if (hasError) {
    const error = isObject(json) && isObject(json.error) ? (json.error as GraphErrorBody) : {};
    return { ok: false, failure: { kind: "graph", status: response.status, error } };
  }
  return { ok: false, failure: { kind: "http", status: response.status } };
}

/**
 * One Graph call under the retry policy (isRetryableFailure). `maxRetries` is the whole budget for every
 * kind of failure: 0 means exactly one attempt, which is what every customer-facing send relies on.
 */
export async function fetchGraphJson<T>(
  url: string,
  request: { method: HttpMethod; body?: BodyInit; label: string; maxRetries: number },
  deps: GraphFetchDeps = defaultGraphFetchDeps,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    const outcome = await attemptOnce(url, request.method, request.body, deps);
    if (outcome.ok) return outcome.json as T;
    if (attempt < request.maxRetries && isRetryableFailure(request.method, outcome.failure)) {
      await deps.sleep(backoffMs(attempt));
      continue;
    }
    throw failureToError(outcome.failure, request.label, attempt + 1, deps.getTimeoutMs);
  }
}

/** What error messages call a request: method and path, never the query (which holds the token). */
function requestLabel(method: HttpMethod, cleanPath: string): string {
  return redactSecrets(`${method} ${cleanPath.split("?")[0]}`);
}

/** Which kind of trouble a Graph-side error is, for loops deciding whether to skip an item or stop. */
export type GraphErrorKind =
  /** The token or its permissions: every further call fails the same way, and hiding it hides a dead token. */
  | "auth"
  /** A rate limit or a block: pressing on only digs the hole deeper. */
  | "rate_limit"
  /** (#100) subcode 33 — the object is gone or this token can't see it: specific to that one object. */
  | "not_found"
  /** No answer, an answer that wasn't Graph's, or Graph's own "temporarily unavailable" after retries. */
  | "transient"
  /** Any other Graph error. */
  | "graph"
  /** Not from Graph at all (the database, a bug). */
  | "other";

const AUTH_CODES = new Set([3, 10, 102, 190]);
const RATE_LIMIT_CODES = new Set([4, 17, 32, 341, 368, 613]);

export function graphErrorKind(err: unknown): GraphErrorKind {
  if (err instanceof GraphNetworkError) return "transient";
  if (!(err instanceof MetaApiError)) return "other";
  const { code, subcode, httpStatus } = err;
  if (code !== undefined) {
    if (AUTH_CODES.has(code) || (code >= 200 && code <= 299)) return "auth";
    // 80000-80099: the business-use-case limits (ads insights, pages, ads management, leadgen, …).
    if (RATE_LIMIT_CODES.has(code) || (code >= 80_000 && code <= 80_099)) return "rate_limit";
    if (code === 100 && subcode === 33) return "not_found";
    if (code === 1 || code === 2) return "transient";
    return "graph";
  }
  if (httpStatus !== undefined && (httpStatus >= 500 || httpStatus === 429 || (httpStatus >= 200 && httpStatus < 300))) {
    return "transient";
  }
  return "graph";
}

function getConfig() {
  const token = process.env.META_SYSTEM_USER_TOKEN;
  const version = process.env.META_GRAPH_API_VERSION;
  if (!token) {
    throw new MetaApiError(
      "META_SYSTEM_USER_TOKEN is not set — complete the manual Meta setup steps in README.md and fill in .env.",
    );
  }
  if (!version) {
    throw new MetaApiError("META_GRAPH_API_VERSION is not set in .env.");
  }
  return { token, version };
}

type GraphRequestOptions = {
  method?: HttpMethod;
  params?: Record<string, string | number | boolean | undefined>;
  accessToken?: string;
  maxRetries?: number;
  /**
   * Per-attempt deadline for a GET, in place of GET_TIMEOUT_MS. For a read that sits in front of a
   * customer's reply (lib/bot/threadRefresh.ts), where a minute's wait is the reply not going out.
   * Ignored for POSTs, which never get a deadline: one that timed out may still have been applied.
   */
  timeoutMs?: number;
};

/**
 * Low-level Graph API call. `path` is relative (e.g. "104913285172189" or
 * "act_571239905341637/campaigns"), never a full URL. GET params and POST body
 * both go through `params` — the Graph API accepts POST fields as a form body,
 * which is what this sends for non-GET requests.
 *
 * Retries follow isRetryableFailure: dropped connections, timeouts and 5xx pages are
 * retried for GETs only; `maxRetries: 0` means exactly one attempt for every failure.
 */
export async function graphRequest<T = unknown>(
  path: string,
  options: GraphRequestOptions = {},
): Promise<T> {
  const { token, version } = getConfig();
  const { method = "GET", params = {}, accessToken, maxRetries = 3, timeoutMs } = options;

  const cleanPath = path.replace(/^\/+/, "");
  const url = new URL(`${GRAPH_HOST}/${version}/${cleanPath}`);

  const body = new URLSearchParams();
  const allParams = { ...params, access_token: accessToken ?? token };
  for (const [key, value] of Object.entries(allParams)) {
    if (value === undefined) continue;
    const stringValue = String(value);
    if (method === "GET") {
      url.searchParams.set(key, stringValue);
    } else {
      body.set(key, stringValue);
    }
  }

  return fetchGraphJson<T>(
    url.toString(),
    {
      method,
      body: method !== "GET" ? body : undefined,
      label: requestLabel(method, cleanPath),
      maxRetries,
    },
    timeoutMs !== undefined ? { ...defaultGraphFetchDeps, getTimeoutMs: timeoutMs } : defaultGraphFetchDeps,
  );
}

/**
 * Multipart POST for the few Graph endpoints that take raw file bytes (the Messenger
 * attachment upload). Same error mapping as graphRequest; never retried — the only
 * caller uploads a product photo whose duplicate would just waste a Meta attachment id.
 */
export async function graphMultipartRequest<T = unknown>(
  path: string,
  options: {
    accessToken: string;
    fields: Record<string, string>;
    file: { field: string; bytes: Uint8Array<ArrayBuffer>; mimeType: string; filename: string };
  },
): Promise<T> {
  const { version } = getConfig();
  const cleanPath = path.replace(/^\/+/, "");
  const url = `${GRAPH_HOST}/${version}/${cleanPath}`;

  const form = new FormData();
  form.set("access_token", options.accessToken);
  for (const [key, value] of Object.entries(options.fields)) form.set(key, value);
  form.set(
    options.file.field,
    new Blob([options.file.bytes], { type: options.file.mimeType }),
    options.file.filename,
  );

  return fetchGraphJson<T>(url, { method: "POST", body: form, label: requestLabel("POST", cleanPath), maxRetries: 0 });
}

/**
 * Graph API pagination follows `paging.next` as an opaque full URL — fetch it directly
 * rather than re-deriving path/params, and stop once a page's `data` is empty (also
 * treats a missing `paging.next` as the end of the collection). Every page goes through
 * the same retry policy as graphRequest.
 */
export async function* graphPaginate<T = unknown>(
  path: string,
  options: GraphRequestOptions = {},
): AsyncGenerator<T[], void, void> {
  const { token } = getConfig();
  const accessToken = options.accessToken ?? token;
  const cleanPath = path.replace(/^\/+/, "");

  let page = await graphRequest<{ data: T[]; paging?: { next?: string } }>(path, {
    ...options,
    accessToken,
  });

  for (let pageNumber = 2; ; pageNumber += 1) {
    yield page.data;
    const nextUrl = page.paging?.next ?? null;
    if (!nextUrl || page.data.length === 0) return;

    page = await fetchGraphJson<{ data: T[]; paging?: { next?: string } }>(nextUrl, {
      method: "GET",
      label: `${requestLabel("GET", cleanPath)} (page ${pageNumber})`,
      maxRetries: options.maxRetries ?? 3,
    });
  }
}

/**
 * A System User token is already page-scoped once the page asset is assigned to it in
 * Business Manager, but the Graph API still requires a page-specific access token for
 * page-owned edges (feed, conversations, insights). Derive and cache it per process —
 * it does not expire independently of the underlying System User token.
 */
let cachedPageToken: { pageId: string; token: string } | null = null;

export async function getPageAccessToken(pageId: string): Promise<string> {
  if (cachedPageToken?.pageId === pageId) return cachedPageToken.token;

  const result = await graphRequest<{ access_token?: string; id: string }>(pageId, {
    params: { fields: "access_token" },
  });

  if (!result.access_token) {
    throw new MetaApiError(
      `Could not derive a page access token for page ${pageId} — confirm the System User has the Page asset assigned with at least content-management access in Business Manager.`,
    );
  }

  cachedPageToken = { pageId, token: result.access_token };
  return result.access_token;
}

/**
 * The page token for DMs to a PSID. Meta gates messaging customers on the *sending app's*
 * pages_messaging access level, and the original app sits in a portfolio that has not passed
 * Business Verification, so it can never be approved. DM sends therefore run on a second
 * app, "TNLU Assistant", owned by the verified AI Solutions Georgia portfolio, whose System
 * User token goes in META_MESSENGER_SYSTEM_USER_TOKEN.
 *
 * Comment private replies and public comment acks deliberately stay on getPageAccessToken:
 * comment_id sends are not behind the gate, they are the one channel that reaches customers
 * today, and a failed comment reply is permanent (one attempt row per comment). Ads, leads and
 * the syncs stay there too — the new app has no Marketing API use case.
 *
 * Unset, this is exactly getPageAccessToken. A derivation failure also falls back to it, with
 * a loud log: a DM through the original app still reaches admins and testers, and to everyone
 * else it is refused exactly as before, so the fallback can never make things worse.
 */
let cachedMessengerPageToken: { pageId: string; token: string } | null = null;

export async function getMessengerPageAccessToken(pageId: string): Promise<string> {
  // The owner's personal-login Page token, when connected in Settings, comes first: unlike the
  // System User token below, it passes Meta's non-role gate (see messengerLoginStore.ts). It is
  // read from the DB on every send — sends are rare, and a reconnect or disconnect must take
  // effect at once without a restart.
  try {
    const personal = await getPersonalMessengerPageToken(pageId);
    if (personal) return personal;
  } catch (err) {
    console.error(
      `[meta] stored personal-login Messenger token unusable for page ${pageId}, falling back to the System User token (non-role customers will be refused) — reconnect in Settings:`,
      err instanceof Error ? err.message : err,
    );
  }

  const systemUserToken = process.env.META_MESSENGER_SYSTEM_USER_TOKEN;
  if (!systemUserToken) return getPageAccessToken(pageId);
  if (cachedMessengerPageToken?.pageId === pageId) return cachedMessengerPageToken.token;

  try {
    const result = await graphRequest<{ access_token?: string; id: string }>(pageId, {
      params: { fields: "access_token" },
      accessToken: systemUserToken,
    });
    if (!result.access_token) {
      throw new MetaApiError(`no access_token returned for page ${pageId}`);
    }
    cachedMessengerPageToken = { pageId, token: result.access_token };
    return result.access_token;
  } catch (err) {
    console.error(
      `[meta] TNLU Assistant page token unavailable for page ${pageId}, sending DMs through the original app instead — check that the AI Solutions Georgia System User still has the Page assigned:`,
      err instanceof Error ? err.message : err,
    );
    return getPageAccessToken(pageId);
  }
}
