/**
 * HTTP for the Westore merchant cabinet (westore.ge/platform): requests shaped like the ones the
 * cabinet's own pages make, a jar for its PHP session cookie, and the error every cabinet failure
 * surfaces as. Nothing here decides what a reply means; session.ts does.
 *
 * Cabinet traffic is opt-in per machine. Nothing is sent without WESTORE_CABINET=1, which only the
 * droplet sets, so a dev box holding a copy of the database can never log in or post an order.
 *
 * Secrets (the password, the session cookie, csrf tokens) never reach an error message: messages
 * are fixed wording plus, at most, Westore's own words passed through sanitize().
 */

export const CABINET_ORIGIN = "https://westore.ge";
export const LOGIN_PATH = "/login.php";
export const ADD_ORDER_PATH = "/platform/add-order.php";
export const DASHBOARD_PATH = "/platform/dashboard.php";
export const VIEW_ORDER_PATH = "/platform/view-order.php";
export const STATS_PATH = "/platform/stats.php";
export const STORAGE_PATH = "/platform/storage.php";

const TIMEOUT_MS = 20_000;
const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36";
// Georgian first: the parsers read Georgian labels, and the cabinet renders in either language.
const ACCEPT_LANGUAGE = "ka-GE,ka;q=0.9,en;q=0.8";
const ACCEPT_PAGE = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
// What jQuery sends for the add-order page's `dataType: 'json'` cart calls.
const ACCEPT_JSON = "application/json, text/javascript, */*; q=0.01";

/** Token-shaped runs (session ids, csrf, base64) are cut from any text that could reach a log. */
const TOKEN_RUN = /[A-Za-z0-9+/=_-]{24,}/g;

export type CabinetErrorKind =
  /** Westore refused the ID number or password. No login is tried again until it is re-entered. */
  | "auth"
  /**
   * The session ended where it can't be renewed: a cart call or form post was sent to the login
   * page, or a page was sent there again right after a fresh login. Never retried.
   */
  | "session"
  /** No reply at all (DNS, reset, timeout). After a POST, whether Westore acted is unknown. */
  | "network"
  /** An HTTP status or redirect the cabinet doesn't normally answer with. */
  | "http"
  /** A reply TNLU can't read. Page parsers throw CabinetLayoutError (parse.ts) instead. */
  | "layout"
  /** Westore answered a cart call with its own refusal (stock, an expired token…). */
  | "refused"
  /** Westore's host is refusing or throttling us (HTTP 403/429). */
  | "blocked"
  /** This machine may not talk to the cabinet (WESTORE_CABINET), or no cabinet login is stored. */
  | "disabled";

/** What failed: "login", "session", a page ("dashboard.php") or a cart action ("add_to_cart"). Never a URL. */
export type CabinetStep = string;

export class WestoreCabinetError extends Error {
  constructor(
    message: string,
    readonly kind: CabinetErrorKind,
    readonly step: CabinetStep,
    /** Westore's HTTP status, when it answered at all. */
    readonly status: number | null = null,
  ) {
    // A last guard for messages built outside cabinetError(): no token-shaped run survives.
    super(message.replace(TOKEN_RUN, "…"));
    this.name = "WestoreCabinetError";
  }
}

/**
 * Use this, not `instanceof`. Next bundles instrumentation (the scheduler) apart from the routes,
 * so this file can be loaded twice, and the shared session's errors come from whichever copy
 * built it. A send that misreads "network" after its POST as some other failure could resend.
 */
export function isCabinetError(err: unknown, kind?: CabinetErrorKind): err is WestoreCabinetError {
  if (!(err instanceof Error) || err.name !== "WestoreCabinetError") return false;
  const errKind = (err as { kind?: unknown }).kind;
  return typeof errKind === "string" && (kind === undefined || errKind === kind);
}

/**
 * Westore's own words, made safe for a message: every known secret removed, token-shaped runs
 * dropped (that also catches secrets nobody listed, like a fresh session id), capped at 200 chars.
 */
export function sanitize(text: string, secrets: readonly string[] = []): string {
  let out = text;
  // Short strings are skipped: removing "1" or "ab" everywhere would only garble the text.
  for (const secret of secrets) if (secret.length >= 4) out = out.split(secret).join("…");
  const clean = out.replace(TOKEN_RUN, "…").replace(/\s+/g, " ").trim();
  return Array.from(clean).slice(0, 200).join("");
}

/** The one way cabinet errors are worded: fixed text, the HTTP status, and sanitized remote text. */
export function cabinetError(
  kind: CabinetErrorKind,
  step: CabinetStep,
  what: string,
  extra: { status?: number | null; detail?: string | null; secrets?: readonly string[] } = {},
): WestoreCabinetError {
  const status = extra.status ?? null;
  const detail = extra.detail ? sanitize(extra.detail, extra.secrets) : "";
  const message =
    `Westore cabinet, ${step}: ${what}` +
    (status !== null ? ` (HTTP ${status})` : "") +
    (detail ? ` — Westore says: "${detail}"` : "") +
    ".";
  return new WestoreCabinetError(message, kind, step, status);
}

export function cabinetEnabled(): boolean {
  return process.env.WESTORE_CABINET === "1";
}

export function assertCabinetEnabled(step: CabinetStep): void {
  if (!cabinetEnabled()) {
    throw cabinetError("disabled", step, 'this server may not talk to the Westore cabinet (WESTORE_CABINET is not "1")');
  }
}

/** A cabinet URL; absolute URLs are refused so the session cookie can only ever go to Westore. */
export function cabinetUrl(path: string, query?: Record<string, string | number | null | undefined>): string {
  if (!path.startsWith("/") || path.startsWith("//")) throw new Error("A cabinet path is site-relative and starts with one /.");
  const url = new URL(path, CABINET_ORIGIN);
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
  }
  return url.toString();
}

/** "dashboard.php" from a cabinet URL or Location header; never the query, which can hold a phone. */
export function pageName(url: string | null): string {
  const last = (url ?? "").split("#")[0].split("?")[0].split("/").pop() ?? "";
  return /^[\w.-]{1,60}$/.test(last) ? last : "another page";
}

/**
 * The cabinet's cookies, i.e. its PHP session. Values leave only as the Cookie header (and to
 * scrub error text); the map is a private field, so logging the jar prints nothing of it.
 */
export class CookieJar {
  readonly #cookies = new Map<string, string>();

  absorb(res: Response): void {
    for (const header of res.headers.getSetCookie()) {
      const [pair, ...attributes] = header.split(";");
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      // PHP ends a session with "deleted" and a past date; sending that back would only confuse it.
      if (value === "deleted" || isExpired(attributes)) this.#cookies.delete(name);
      else this.#cookies.set(name, value);
    }
  }

  has(name: string): boolean {
    return this.#cookies.has(name);
  }

  header(): string {
    return [...this.#cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  /** Only so error text can be scrubbed of them. */
  secrets(): string[] {
    return [...this.#cookies.values()];
  }
}

/** RFC 6265: Max-Age wins over Expires; a malformed attribute is ignored. */
function isExpired(attributes: string[]): boolean {
  const attr = (name: string) => {
    for (const a of attributes) {
      const eq = a.indexOf("=");
      if (eq > 0 && a.slice(0, eq).trim().toLowerCase() === name) return a.slice(eq + 1).trim();
    }
    return null;
  };
  const maxAge = attr("max-age");
  if (maxAge !== null && /^-?\d+$/.test(maxAge)) return Number(maxAge) <= 0;
  const expires = attr("expires");
  const at = expires === null ? NaN : Date.parse(expires);
  return Number.isFinite(at) && at <= Date.now();
}

export type CabinetResponse = { status: number; location: string | null; body: string };

export type CabinetFetchInit = {
  step: CabinetStep;
  /** Makes the request a POST of these fields; without it, a GET. */
  form?: URLSearchParams;
  /** A cart call, sent the way the add-order page's jQuery sends it. */
  ajax?: boolean;
  /** The page a POST is made from. The cabinet's writes all start on add-order.php. */
  referer?: string;
};

/**
 * One request, no interpretation: any HTTP status comes back as a CabinetResponse. Redirects are
 * not followed (a session bounce is a 302 to login.php, and following it would hide that), and
 * nothing is cached. Throws "disabled" before sending, "network" when no reply arrived.
 */
export async function cabinetFetch(jar: CookieJar, url: string, init: CabinetFetchInit): Promise<CabinetResponse> {
  assertCabinetEnabled(init.step);
  if (new URL(url).origin !== CABINET_ORIGIN) throw new Error("cabinetFetch only talks to westore.ge.");

  const headers = new Headers({
    "user-agent": USER_AGENT,
    accept: init.ajax ? ACCEPT_JSON : ACCEPT_PAGE,
    "accept-language": ACCEPT_LANGUAGE,
  });
  const cookie = jar.header();
  if (cookie) headers.set("cookie", cookie);
  if (init.ajax) headers.set("x-requested-with", "XMLHttpRequest");
  if (init.form) {
    // A browser's form post names no charset; jQuery's $.ajax does.
    headers.set("content-type", `application/x-www-form-urlencoded${init.ajax ? "; charset=UTF-8" : ""}`);
    headers.set("origin", CABINET_ORIGIN);
    headers.set("referer", init.referer ?? cabinetUrl(ADD_ORDER_PATH));
  }

  try {
    const res = await fetch(url, {
      method: init.form ? "POST" : "GET",
      headers,
      body: init.form?.toString(),
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    jar.absorb(res);
    // Inside the try: a reply cut off mid-body is no reply either.
    return { status: res.status, location: res.headers.get("location"), body: await res.text() };
  } catch (err) {
    throw cabinetError("network", init.step, noReplyReason(err));
  }
}

/** Only fixed wording and an error code: a fetch error's own text can carry the URL (and its query). */
function noReplyReason(err: unknown): string {
  if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
    return `no reply within ${TIMEOUT_MS / 1000} s`;
  }
  const code = (err as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(code) ? `no reply (${code})` : "no reply";
}
