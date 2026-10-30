import { AsyncLocalStorage } from "node:async_hooks";
import { readCabinetCredentials } from "@/lib/westore/account";
import {
  ADD_ORDER_PATH,
  CookieJar,
  LOGIN_PATH,
  STATS_PATH,
  assertCabinetEnabled,
  cabinetError,
  cabinetFetch,
  cabinetUrl,
  pageName,
  type CabinetResponse,
  type WestoreCabinetError,
} from "@/lib/westore/cabinet/http";
import { isLoginPage, loginErrorText } from "@/lib/westore/cabinet/parse";

/**
 * A logged-in session in the Westore merchant cabinet: the only working way to create a delivery
 * order and to read one back (client.ts has why the API can't). It logs in like the browser form:
 * GET login.php for a session cookie, then POST client-login=1 + idnumber + password, which
 * answers 302 to /platform/dashboard.php and a PHPSESSID (probed 2026-10-30).
 *
 * Reads and writes recover from a lost session differently:
 *  - a page read (get, postRead) that lands on the login page logs in again once and repeats;
 *  - a cart call or form post (ajax, postForm) never logs in and is never repeated. Whether Westore
 *    acted on it is unknown, and a fresh login voids the csrf it carried anyway.
 *
 * Use it through withCabinet(): one session per process, one caller at a time. The cart is the
 * account's, and every login may end the session before it.
 */

const SESSION_COOKIE = "PHPSESSID";

/** The only cart actions ever sent. clear_cart and reset_all would wipe lines the owner may be building by hand. */
export type CartAction = "get_cart" | "add_to_cart" | "remove_from_cart";
const CART_ACTIONS: readonly string[] = ["get_cart", "add_to_cart", "remove_from_cart"] satisfies CartAction[];

export type CabinetCredentials = { idnumber: string; password: string; connectedAt: string };

/** The pages whose POST only filters what they show: the only POSTs repeated after a fresh login. */
const READ_ONLY_POSTS: readonly string[] = [STATS_PATH];

const isRedirect = (res: CabinetResponse) => res.status >= 300 && res.status < 400;
const isOk = (res: CabinetResponse) => res.status >= 200 && res.status < 300;
const isLoginLocation = (location: string | null) => pageName(location).toLowerCase() === "login.php";

/** Westore sends a missing or expired session to ../login.php, or (some pages) shows the form in place. */
function isBounce(res: CabinetResponse): boolean {
  if (isRedirect(res)) return isLoginLocation(res.location);
  return res.status === 401 || (res.status === 200 && isLoginPage(res.body));
}

/** A reply none of the callers expect. Only the status and page name are kept, never the body. */
function unexpectedReply(step: string, res: CabinetResponse, what: string): WestoreCabinetError {
  if (res.status === 403 || res.status === 429) {
    return cabinetError("blocked", step, "Westore is refusing or throttling requests", { status: res.status });
  }
  if (isRedirect(res)) {
    return cabinetError("http", step, `Westore redirected to ${pageName(res.location)} instead`, { status: res.status });
  }
  if (isOk(res)) return cabinetError("layout", step, what, { status: res.status });
  return cabinetError("http", step, "Westore answered with an error", { status: res.status });
}

/** The message of a JSON reply ({"message": …}), which the cabinet's own page shows on a failed cart call. */
function westoreMessage(body: string): string | null {
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const key of ["message", "error", "msg"]) {
        const value = (parsed as Record<string, unknown>)[key];
        if (typeof value === "string" && value.trim()) return value;
      }
    }
  } catch {
    // Not JSON: the status alone has to do.
  }
  return null;
}

export class WestoreCabinet {
  readonly idnumber: string;
  // Private fields: logging or serializing a cabinet shows neither the password nor the cookies.
  readonly #password: string;
  #jar = new CookieJar();
  #loggedIn = false;
  #epoch = 0;
  /** The epoch whose add-order page was loaded last; its csrf is dead once the epoch moves on. */
  #pageEpoch = -1;
  #loginRefused = false;
  #loginInFlight: Promise<void> | null = null;

  constructor(credentials: { idnumber: string; password: string }) {
    this.idnumber = credentials.idnumber;
    this.#password = credentials.password;
  }

  /** Successful logins so far. A csrf read before the latest login belongs to a session that is gone. */
  get epoch(): number {
    return this.#epoch;
  }

  /** Westore refused this password; nothing logs in again until the cabinet is reconnected in Settings. */
  get loginRefused(): boolean {
    return this.#loginRefused;
  }

  /** Starts a fresh session. Concurrent callers share one attempt rather than racing two logins. */
  login(): Promise<void> {
    this.#loginInFlight ??= this.#login().finally(() => {
      this.#loginInFlight = null;
    });
    return this.#loginInFlight;
  }

  async #login(): Promise<void> {
    const step = "login";
    // The breaker: repeating a refused password is how a cabinet account gets locked.
    if (this.#loginRefused) {
      throw cabinetError("auth", step, "Westore refused this ID number and password before; no new login until they are re-entered in Settings");
    }
    // A new jar: whatever session the old cookies named is over.
    this.#jar = new CookieJar();
    this.#loggedIn = false;
    const url = cabinetUrl(LOGIN_PATH);

    const form = await cabinetFetch(this.#jar, url, { step });
    if (form.status !== 200 || !isLoginPage(form.body)) {
      // Never post the password to a page that isn't the login form TNLU knows.
      throw unexpectedReply(step, form, "the login page isn't what TNLU expects");
    }

    const res = await cabinetFetch(this.#jar, url, {
      step,
      form: new URLSearchParams({ "client-login": "1", idnumber: this.idnumber, password: this.#password }),
      referer: url,
    });
    if ((isRedirect(res) && isLoginLocation(res.location)) || (res.status === 200 && isLoginPage(res.body))) {
      this.#loginRefused = true;
      throw cabinetError("auth", step, "Westore refused the ID number or password; no new login until they are re-entered in Settings", {
        detail: res.status === 200 ? loginErrorText(res.body) : null,
        secrets: this.#secrets(),
      });
    }
    if (!isRedirect(res) || !res.location) throw unexpectedReply(step, res, "Westore answered the login with a page TNLU doesn't know");
    if (!this.#jar.has(SESSION_COOKIE)) {
      throw cabinetError("layout", step, "Westore accepted the login but set no session cookie", { status: res.status });
    }
    this.#loggedIn = true;
    this.#epoch += 1;
  }

  /** A page's HTML. A bounce to the login page logs in again once and repeats the request. */
  async get(path: string, query?: Record<string, string | number | null | undefined>): Promise<string> {
    return this.#read(cabinetUrl(path, query), path);
  }

  /** A form POST that only reads (stats.php takes its period this way); recovers like get(). */
  async postRead(path: string, form: URLSearchParams): Promise<string> {
    // This one is repeated after a re-login, so it must never carry a write; those go through postForm.
    if (!READ_ONLY_POSTS.includes(path)) throw new Error(`postRead only posts read-only filter forms (${READ_ONLY_POSTS.join(", ")}).`);
    return this.#read(cabinetUrl(path), path, form);
  }

  async #read(url: string, path: string, form?: URLSearchParams): Promise<string> {
    const step = pageName(url);
    const send = () => cabinetFetch(this.#jar, url, form ? { step, form, referer: url } : { step });
    if (!this.#loggedIn) await this.login();
    let res = await send();
    if (isBounce(res)) {
      this.#loggedIn = false;
      await this.login();
      res = await send();
      if (isBounce(res)) {
        this.#loggedIn = false;
        throw cabinetError("session", step, "Westore sent a fresh login straight back to the login page", { status: res.status });
      }
    }
    if (!isOk(res)) throw unexpectedReply(step, res, "Westore answered with a page TNLU doesn't know");
    if (path === ADD_ORDER_PATH) this.#pageEpoch = this.#epoch;
    return res.body;
  }

  /**
   * A cart call on add-order.php, as the page's jQuery makes it; returns the reply text for
   * parse.ts. Needs the add-order page loaded in the current session, since `csrf` comes from it.
   * A bounce throws "session" and is never repeated; a 4xx with Westore's reason throws "refused".
   */
  async ajax(action: CartAction, fields: Record<string, string>, csrf: string): Promise<string> {
    if (!CART_ACTIONS.includes(action)) {
      throw new Error("Only get_cart, add_to_cart and remove_from_cart are ever sent to the cabinet.");
    }
    if (Object.hasOwn(fields, "action") || Object.hasOwn(fields, "csrf")) throw new Error("ajax() sets action and csrf itself.");
    if (!csrf) throw new Error("A cart call needs the add-order page's csrf.");
    this.#requirePageSession(action);

    const res = await cabinetFetch(this.#jar, cabinetUrl(ADD_ORDER_PATH), {
      step: action,
      form: new URLSearchParams({ action, ...fields, csrf }),
      ajax: true,
    });
    if (isBounce(res)) {
      this.#loggedIn = false;
      throw cabinetError("session", action, "Westore ended the session; the call was not repeated", { status: res.status });
    }
    if (isOk(res)) return res.body;

    const said = westoreMessage(res.body);
    const secrets = this.#secrets(csrf);
    if (said !== null && res.status >= 400 && res.status < 500 && res.status !== 429) {
      throw cabinetError("refused", action, "Westore refused it", { status: res.status, detail: said, secrets });
    }
    if (said !== null && res.status >= 500) {
      throw cabinetError("http", action, "Westore failed on it", { status: res.status, detail: said, secrets });
    }
    throw unexpectedReply(action, res, "Westore answered with a reply TNLU doesn't know");
  }

  /**
   * A form POST that may change something (submit_order). Never logs in and never repeats: every
   * reply, a bounce included, comes back as it is for classifySubmitReply. Throws only before
   * sending (no live session, "disabled") or when no reply arrived ("network").
   */
  async postForm(path: string, form: URLSearchParams): Promise<CabinetResponse> {
    const url = cabinetUrl(path);
    const step = pageName(url);
    if (path === ADD_ORDER_PATH) this.#requirePageSession(step);
    else if (!this.#loggedIn) throw cabinetError("session", step, "there is no live session to post with; nothing was sent");
    const res = await cabinetFetch(this.#jar, url, { step, form });
    if (isBounce(res)) this.#loggedIn = false;
    return res;
  }

  #requirePageSession(step: string): void {
    if (!this.#loggedIn || this.#pageEpoch !== this.#epoch) {
      throw cabinetError("session", step, "the add-order page wasn't loaded in the current session, so its csrf is stale; nothing was sent");
    }
  }

  #secrets(...extra: string[]): string[] {
    return [this.#password, ...this.#jar.secrets(), ...extra];
  }
}

// ─── the shared session ─────────────────────────────────────────────────────────────────────

type Shared = { key: string | null; cabinet: WestoreCabinet | null; tail: Promise<unknown> };

// On globalThis so the scheduler (bundled apart, via instrumentation), every route and Next's dev
// reloads share one session and one queue, even when each has its own copy of this module.
const g = globalThis as typeof globalThis & {
  __tnluWestoreCabinet?: Shared;
  __tnluWestoreCabinetHolding?: AsyncLocalStorage<true>;
};
const shared = (g.__tnluWestoreCabinet ??= { key: null, cabinet: null, tail: Promise.resolve() });

/**
 * Set while a withCabinet() callback runs, to catch a nested call that would wait for itself
 * forever. Shared like the queue, or a nested call through another module copy would deadlock.
 */
const holding = (g.__tnluWestoreCabinetHolding ??= new AsyncLocalStorage<true>());

export type WithCabinetOptions = {
  /** Where the login comes from; app_setting by default. Tests and scripts pass their own. */
  credentials?: () => Promise<CabinetCredentials | null>;
};

/**
 * Runs `fn` with the process's one cabinet session, after every earlier caller has finished: all
 * cabinet traffic (sends, sync, previews) goes through here one at a time. The session is kept
 * per stored login (idnumber|connectedAt), so reconnecting in Settings starts a new one and also
 * lifts the breaker a refused password set. Never call withCabinet inside `fn`; pass `c` down.
 */
export async function withCabinet<T>(fn: (c: WestoreCabinet) => Promise<T>, options: WithCabinetOptions = {}): Promise<T> {
  if (holding.getStore()) throw new Error("withCabinet() inside withCabinet() would wait for itself; pass the cabinet down instead.");
  assertCabinetEnabled("session");

  // Queued synchronously, so callers run in the order they called.
  const run = shared.tail.then(async () => {
    const credentials = await (options.credentials ?? readCabinetCredentials)();
    if (!credentials) {
      shared.key = null;
      shared.cabinet = null;
      throw cabinetError("disabled", "session", "Westore isn't connected; enter the cabinet login in Settings");
    }
    const key = `${credentials.idnumber}|${credentials.connectedAt}`;
    if (shared.key !== key || !shared.cabinet) {
      shared.cabinet = new WestoreCabinet(credentials);
      shared.key = key;
    }
    const cabinet = shared.cabinet;
    return holding.run(true, () => fn(cabinet));
  });
  // The next caller waits for this one to settle, whether it succeeded or not.
  shared.tail = run.catch(() => undefined);
  return run;
}
