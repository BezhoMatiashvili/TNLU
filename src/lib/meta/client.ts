import { getPersonalMessengerPageToken } from "@/lib/meta/messengerLoginStore";

const GRAPH_HOST = "https://graph.facebook.com";

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is not set in .env — see README.md's Manual setup steps.`);
  }
  return value;
}

export class MetaApiError extends Error {
  constructor(
    message: string,
    public readonly code?: number,
    public readonly subcode?: number,
    public readonly type?: string,
    public readonly fbtraceId?: string,
  ) {
    super(message);
    this.name = "MetaApiError";
  }
}

// Graph API rate-limit / transient-capacity error codes worth retrying.
// 4 = app-level rate limit, 17 = user-level rate limit, 32 = page-level rate limit,
// 80004 = ad-account rate limit, 613 = custom/ads rate limit, 1 = unknown/transient.
const RETRYABLE_CODES = new Set([1, 2, 4, 17, 32, 613, 80004]);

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

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type GraphRequestOptions = {
  method?: "GET" | "POST" | "DELETE";
  params?: Record<string, string | number | boolean | undefined>;
  accessToken?: string;
  maxRetries?: number;
};

/**
 * Low-level Graph API call. `path` is relative (e.g. "104913285172189" or
 * "act_571239905341637/campaigns"), never a full URL. GET params and POST body
 * both go through `params` — the Graph API accepts POST fields as a form body,
 * which is what this sends for non-GET requests.
 */
export async function graphRequest<T = unknown>(
  path: string,
  options: GraphRequestOptions = {},
): Promise<T> {
  const { token, version } = getConfig();
  const { method = "GET", params = {}, accessToken, maxRetries = 3 } = options;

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

  let attempt = 0;
  for (;;) {
    const response = await fetch(url.toString(), {
      method,
      ...(method !== "GET" ? { body } : {}),
    });

    const json = (await response.json().catch(() => null)) as
      | (T & { error?: { message: string; type?: string; code?: number; error_subcode?: number; fbtrace_id?: string } })
      | null;

    if (response.ok && json && !("error" in json && json.error)) {
      return json as T;
    }

    const error = json?.error;
    const message = error?.message ?? `Graph API request failed with HTTP ${response.status}`;
    const code = error?.code;
    const isRetryable = code !== undefined && RETRYABLE_CODES.has(code);

    if (isRetryable && attempt < maxRetries) {
      const backoffMs = 500 * 2 ** attempt + Math.random() * 250;
      await sleep(backoffMs);
      attempt += 1;
      continue;
    }

    throw new MetaApiError(message, code, error?.error_subcode, error?.type, error?.fbtrace_id);
  }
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
  const url = `${GRAPH_HOST}/${version}/${path.replace(/^\/+/, "")}`;

  const form = new FormData();
  form.set("access_token", options.accessToken);
  for (const [key, value] of Object.entries(options.fields)) form.set(key, value);
  form.set(
    options.file.field,
    new Blob([options.file.bytes], { type: options.file.mimeType }),
    options.file.filename,
  );

  const response = await fetch(url, { method: "POST", body: form });
  const json = (await response.json().catch(() => null)) as
    | (T & { error?: { message: string; type?: string; code?: number; error_subcode?: number; fbtrace_id?: string } })
    | null;

  if (response.ok && json && !("error" in json && json.error)) {
    return json as T;
  }
  const error = json?.error;
  throw new MetaApiError(
    error?.message ?? `Graph API request failed with HTTP ${response.status}`,
    error?.code,
    error?.error_subcode,
    error?.type,
    error?.fbtrace_id,
  );
}

/**
 * Graph API pagination follows `paging.next` as an opaque full URL — fetch it directly
 * rather than re-deriving path/params, and stop once a page's `data` is empty (also
 * treats a missing `paging.next` as the end of the collection).
 */
export async function* graphPaginate<T = unknown>(
  path: string,
  options: GraphRequestOptions = {},
): AsyncGenerator<T[], void, void> {
  const { token } = getConfig();
  const accessToken = options.accessToken ?? token;

  let nextUrl: string | null = null;
  let page = await graphRequest<{ data: T[]; paging?: { next?: string } }>(path, {
    ...options,
    accessToken,
  });

  for (;;) {
    yield page.data;
    nextUrl = page.paging?.next ?? null;
    if (!nextUrl || page.data.length === 0) return;

    let attempt = 0;
    for (;;) {
      const response = await fetch(nextUrl);
      const json = (await response.json().catch(() => null)) as
        | { data: T[]; paging?: { next?: string }; error?: { message: string; code?: number; error_subcode?: number; type?: string; fbtrace_id?: string } }
        | null;

      if (response.ok && json && !json.error) {
        page = json;
        break;
      }

      const error = json?.error;
      const isRetryable = error?.code !== undefined && RETRYABLE_CODES.has(error.code);
      if (isRetryable && attempt < 3) {
        await sleep(500 * 2 ** attempt + Math.random() * 250);
        attempt += 1;
        continue;
      }
      throw new MetaApiError(
        error?.message ?? `Graph API pagination request failed with HTTP ${response.status}`,
        error?.code,
        error?.error_subcode,
        error?.type,
        error?.fbtrace_id,
      );
    }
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
