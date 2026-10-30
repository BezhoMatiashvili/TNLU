import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { inspect } from "node:util";
import { idempotencyKeyFor } from "@/lib/westore/core/idempotency";
import {
  addToCart,
  getCart,
  listOrders,
  loadAddOrderPage,
  readStats,
  readStorage,
  submitOrder,
  viewOrder,
  type CabinetClient,
  type SubmitOrderFields,
} from "./actions";
import {
  CookieJar,
  DASHBOARD_PATH,
  WestoreCabinetError,
  cabinetFetch,
  cabinetUrl,
  isCabinetError,
  sanitize,
  type CabinetErrorKind,
} from "./http";
import { CabinetLayoutError, SUBMIT_ORDER_FIELDS } from "./parse";
import { WestoreCabinet, withCabinet, type CartAction } from "./session";

// Westore is faked by swapping globalThis.fetch: nothing here touches the network. Pages are the
// redacted fixtures (__fixtures__/README.md); the two JSON fixtures are how the real cabinet
// answered a good login (302 -> /platform/dashboard.php) and a request without a session
// (302 -> ../login.php) on 2026-10-30.

const fixture = (name: string) => readFileSync(path.join(__dirname, "__fixtures__", name), "utf8");
const LOGIN = fixture("login.html");
const ADD_ORDER = fixture("add-order.html");
const DASHBOARD = fixture("dashboard.html");
const DASHBOARD_EMPTY = fixture("dashboard-empty.html");
const VIEW_ORDER = fixture("view-order.html");
const STATS = fixture("stats.html");
const STORAGE = fixture("storage.html");
const NO_SESSION = JSON.parse(fixture("dashboard-no-session.json")) as { status: number; location: string };
const LOGIN_REDIRECT = JSON.parse(fixture("login-redirect.json")) as { status: number; location: string };

const PASSWORD = "Pw-7x!kq";
const CREDS = { idnumber: "400000001", password: PASSWORD };
const ANON = "anon0f1e2d3c4b5a69788796a5b4c3";
const SESSION_1 = "s1a9f8e7d6c5b4a3f2e1d0c9b8a7f6";
const SESSION_2 = "s2b8e7d6c5b4a3f2e1d0c9b8a7f6e5";
/** The add-order fixture's redacted csrf. */
const CSRF = "c5".repeat(32);

const credentials = (connectedAt: string) => async () => ({ ...CREDS, connectedAt });

// ─── a scripted westore.ge ──────────────────────────────────────────────────────────────────

type Call = { method: string; url: URL; headers: Headers; body: URLSearchParams; init: RequestInit };
type Reply = (call: Call) => Response;

const realFetch = globalThis.fetch;
const realGate = process.env.WESTORE_CABINET;
beforeEach(() => {
  process.env.WESTORE_CABINET = "1";
  // The gate is open in these tests, so the real fetch must never be reachable, even by a bug.
  globalThis.fetch = (async () => new Response("no network in tests", { status: 599 })) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  if (realGate === undefined) delete process.env.WESTORE_CABINET;
  else process.env.WESTORE_CABINET = realGate;
});

/**
 * Answers each request with the next reply in the script. A request past the end gets HTTP 599,
 * and every test checks its exact list of requests, so an extra one can't go unnoticed.
 */
function westore(...script: Reply[]): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const call: Call = {
      method: init.method ?? "GET",
      url: new URL(String(input)),
      headers: new Headers(init.headers),
      body: new URLSearchParams(typeof init.body === "string" ? init.body : ""),
      init,
    };
    calls.push(call);
    const reply = script.shift();
    return reply ? reply(call) : new Response("unscripted request", { status: 599 });
  }) as typeof fetch;
  return calls;
}

const requests = (calls: Call[]) => calls.map((c) => `${c.method} ${c.url.pathname}${c.url.search}`);
const setCookies = (cookies: string[]) => cookies.map((c): [string, string] => ["set-cookie", c]);

const html = (body: string, cookies: string[] = [], status = 200): Reply => () =>
  new Response(body, { status, headers: [["content-type", "text/html; charset=UTF-8"], ...setCookies(cookies)] });
const redirect = (location: string, cookies: string[] = []): Reply => () =>
  new Response(null, { status: 302, headers: [["location", location], ...setCookies(cookies)] });
const json = (body: unknown, status = 200): Reply => () =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const noReply = (): Reply => () => {
  throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
};

const loginForm = (session = ANON) => html(LOGIN, [`PHPSESSID=${session}; path=/`]);
const loginOk = (session: string) => redirect(LOGIN_REDIRECT.location, [`PHPSESSID=${session}; path=/; HttpOnly`]);
const bounce = () => redirect(NO_SESSION.location);

/** A fixture edit that must apply: a test whose edit silently missed would prove nothing. */
function edit(text: string, from: string | RegExp, to: string): string {
  const out = text.replace(from, () => to);
  assert.notEqual(out, text, `fixture edit did not apply: ${String(from)}`);
  return out;
}

const loginRefused = (reason = "პაროლი არ არის სწორი!") =>
  html(edit(LOGIN, '<div id="clientError" class="client-error"></div>', `<div id="clientError" class="client-error">${reason}</div>`));

function failsWith(kind: CabinetErrorKind) {
  return (err: unknown) => {
    assert.ok(err instanceof WestoreCabinetError, `expected a WestoreCabinetError, got ${String(err)}`);
    assert.equal(err.kind, kind, err.message);
    return true;
  };
}

function orderFields(csrf: string): SubmitOrderFields {
  return {
    csrf,
    idempotency_key: idempotencyKeyFor("00000000-0000-4000-8000-000000000151", 1),
    pickup_partner: "",
    cash_enabled: "1",
    fullname: "ტესტ მომხმარებელი",
    pickup_order_number: "",
    city: "25",
    phone: "555000001",
    address: "ტესტის ქ. 1",
    phone2: "",
    shipping_type: "1",
    amount: "250.00",
    comment: "TNLU #151",
  };
}

// ─── login and page reads ───────────────────────────────────────────────────────────────────

test("login: GET for a cookie, then a form POST; manual redirects, no cache; the 302's session cookie is kept", async () => {
  const calls = westore(loginForm(), loginOk(SESSION_1), html(DASHBOARD));
  const c = new WestoreCabinet(CREDS);
  await c.login();
  assert.equal(c.epoch, 1);
  assert.equal(await c.get(DASHBOARD_PATH), DASHBOARD);
  assert.deepEqual(requests(calls), ["GET /login.php", "POST /login.php", "GET /platform/dashboard.php"]);

  for (const call of calls) {
    assert.equal(call.init.redirect, "manual");
    assert.equal(call.init.cache, "no-store");
    assert.ok(call.init.signal instanceof AbortSignal);
    assert.match(call.headers.get("user-agent") ?? "", /^Mozilla\/5\.0 \(.+\) .*Chrome\/\d+/);
    assert.equal(call.headers.get("x-requested-with"), null);
  }
  const [form, post, page] = calls;
  assert.equal(form.headers.get("cookie"), null);
  assert.equal(post.headers.get("content-type"), "application/x-www-form-urlencoded");
  assert.equal(post.headers.get("origin"), "https://westore.ge");
  assert.equal(post.headers.get("referer"), "https://westore.ge/login.php");
  assert.equal(post.headers.get("cookie"), `PHPSESSID=${ANON}`);
  assert.deepEqual([...post.body], [["client-login", "1"], ["idnumber", CREDS.idnumber], ["password", PASSWORD]]);
  assert.equal(page.headers.get("cookie"), `PHPSESSID=${SESSION_1}`);
  assert.equal(page.headers.get("origin"), null);
});

test("a page read that bounces (302 to ../login.php) logs in again once and repeats", async () => {
  const calls = westore(loginForm(), loginOk(SESSION_1), bounce(), loginForm(), loginOk(SESSION_2), html(DASHBOARD));
  const c = new WestoreCabinet(CREDS);
  assert.equal(await c.get(DASHBOARD_PATH, { q: "18224" }), DASHBOARD);
  assert.deepEqual(requests(calls), [
    "GET /login.php",
    "POST /login.php",
    "GET /platform/dashboard.php?q=18224",
    "GET /login.php",
    "POST /login.php",
    "GET /platform/dashboard.php?q=18224",
  ]);
  // The re-login starts from an empty jar, and the repeat carries only the new session.
  assert.equal(calls[3].headers.get("cookie"), null);
  assert.equal(calls[5].headers.get("cookie"), `PHPSESSID=${SESSION_2}`);
  assert.equal(c.epoch, 2);
});

test("a page read answered with the login form itself (HTTP 200) is a bounce too", async () => {
  const calls = westore(loginForm(), loginOk(SESSION_1), html(LOGIN), loginForm(), loginOk(SESSION_2), html(VIEW_ORDER));
  const c = new WestoreCabinet(CREDS);
  assert.equal(await c.get("/platform/view-order.php", { id: "18224" }), VIEW_ORDER);
  assert.equal(calls.length, 6);
  assert.equal(calls[5].headers.get("cookie"), `PHPSESSID=${SESSION_2}`);
});

test("a bounce straight after a fresh login is a session error, not a loop", async () => {
  const calls = westore(loginForm(), loginOk(SESSION_1), bounce(), loginForm(), loginOk(SESSION_2), bounce());
  const c = new WestoreCabinet(CREDS);
  await assert.rejects(c.get(DASHBOARD_PATH), failsWith("session"));
  assert.equal(calls.length, 6);
});

test("an unexpected redirect or error status on a page read is reported, never followed", async () => {
  const calls = westore(loginForm(), loginOk(SESSION_1), redirect("dashboard.php?q=555000001"), html("", [], 503), html("", [], 429));
  const c = new WestoreCabinet(CREDS);
  await assert.rejects(c.get("/platform/view-order.php", { id: "99" }), (err: unknown) => {
    failsWith("http")(err);
    const e = err as WestoreCabinetError;
    assert.equal(e.status, 302);
    assert.equal(e.step, "view-order.php");
    // The page name only: the Location's query could hold a phone number.
    assert.match(e.message, /redirected to dashboard\.php/);
    assert.ok(!e.message.includes("555000001"));
    return true;
  });
  await assert.rejects(c.get(DASHBOARD_PATH), failsWith("http"));
  await assert.rejects(c.get(DASHBOARD_PATH), failsWith("blocked"));
  assert.equal(calls.length, 5);
});

// ─── cart calls ─────────────────────────────────────────────────────────────────────────────

test("cart calls go out like the page's jQuery: AJAX headers, Origin and Referer add-order.php, csrf last", async () => {
  const calls = westore(
    loginForm(),
    loginOk(SESSION_1),
    html(ADD_ORDER),
    json({ cart: [] }),
    json({ success: true }),
    json({ error: "მარაგში აღარ არის" }),
  );
  const c = new WestoreCabinet(CREDS);
  const page = await loadAddOrderPage(c);
  assert.equal(page.csrf, CSRF);
  assert.deepEqual(await getCart(c, page.csrf), { kind: "empty" });
  assert.deepEqual(await addToCart(c, page.csrf, "2611", 2), { ok: true, message: null });
  // Westore's errors can come as HTTP 200 with an error field: that is a refusal, not success.
  assert.deepEqual(await addToCart(c, page.csrf, "2611", 9), { ok: false, message: "მარაგში აღარ არის" });

  const [, , , cart, add] = calls;
  for (const call of [cart, add]) {
    assert.equal(call.method, "POST");
    assert.equal(call.url.href, "https://westore.ge/platform/add-order.php");
    assert.equal(call.headers.get("x-requested-with"), "XMLHttpRequest");
    assert.equal(call.headers.get("content-type"), "application/x-www-form-urlencoded; charset=UTF-8");
    assert.equal(call.headers.get("origin"), "https://westore.ge");
    assert.equal(call.headers.get("referer"), "https://westore.ge/platform/add-order.php");
    assert.match(call.headers.get("accept") ?? "", /^application\/json/);
    assert.equal(call.headers.get("cookie"), `PHPSESSID=${SESSION_1}`);
    assert.equal(call.init.redirect, "manual");
  }
  assert.deepEqual([...cart.body], [["action", "get_cart"], ["csrf", CSRF]]);
  assert.deepEqual([...add.body], [["action", "add_to_cart"], ["product_id", "2611"], ["quantity", "2"], ["csrf", CSRF]]);
  assert.equal(calls.length, 6);
});

test("a cart call that bounces throws session, is never repeated, and the next page read logs in first", async () => {
  const calls = westore(
    loginForm(),
    loginOk(SESSION_1),
    html(ADD_ORDER),
    bounce(),
    loginForm(),
    loginOk(SESSION_2),
    html(ADD_ORDER),
    html(LOGIN),
  );
  const c = new WestoreCabinet(CREDS);
  const page = await loadAddOrderPage(c);
  await assert.rejects(addToCart(c, page.csrf, "2611", 1), failsWith("session"));
  assert.equal(calls.length, 4);

  // The session is gone, so its csrf is too: refused before anything is sent.
  await assert.rejects(getCart(c, page.csrf), failsWith("session"));
  assert.equal(calls.length, 4);

  const fresh = await loadAddOrderPage(c);
  assert.deepEqual(requests(calls).slice(4), ["GET /login.php", "POST /login.php", "GET /platform/add-order.php"]);
  // The login form in place of a JSON reply is a bounce as well.
  await assert.rejects(getCart(c, fresh.csrf), failsWith("session"));
  assert.equal(calls.length, 8);
});

test("a cart call needs the add-order page from the current session: a re-login in between makes its csrf stale", async () => {
  const calls = westore(
    loginForm(),
    loginOk(SESSION_1),
    html(ADD_ORDER),
    bounce(),
    loginForm(),
    loginOk(SESSION_2),
    html(DASHBOARD),
    html(ADD_ORDER),
    json({ cart: [] }),
  );
  await assert.rejects(new WestoreCabinet(CREDS).ajax("get_cart", {}, CSRF), failsWith("session"));
  assert.equal(calls.length, 0);

  const c = new WestoreCabinet(CREDS);
  const page = await loadAddOrderPage(c);
  await c.get(DASHBOARD_PATH); // bounced and logged in again, transparently
  assert.equal(c.epoch, 2);
  await assert.rejects(getCart(c, page.csrf), failsWith("session"));
  assert.equal(calls.length, 7);

  const fresh = await loadAddOrderPage(c);
  assert.deepEqual(await getCart(c, fresh.csrf), { kind: "empty" });
  assert.equal(calls.length, 9);
});

test("clear_cart and reset_all are never sent, not even smuggled in as a field", async () => {
  const calls = westore(loginForm(), loginOk(SESSION_1), html(ADD_ORDER));
  const c = new WestoreCabinet(CREDS);
  const page = await loadAddOrderPage(c);
  for (const action of ["clear_cart", "reset_all", "update_cart_qty"]) {
    await assert.rejects(c.ajax(action as CartAction, {}, page.csrf), /Only get_cart, add_to_cart and remove_from_cart/);
  }
  await assert.rejects(c.ajax("get_cart", { action: "clear_cart" }, page.csrf), /sets action and csrf itself/);
  await assert.rejects(c.ajax("get_cart", { csrf: "other" }, page.csrf), /sets action and csrf itself/);
  await assert.rejects(addToCart(c, page.csrf, "26 11", 1), RangeError);
  await assert.rejects(addToCart(c, page.csrf, "2611", 0), RangeError);
  assert.equal(calls.length, 3);
});

test("a cart call Westore refuses with its reason is refused; 429 is blocked; a failure is http", async () => {
  const calls = westore(
    loginForm(),
    loginOk(SESSION_1),
    html(ADD_ORDER),
    json({ message: "მარაგში არ არის საკმარისი რაოდენობა" }, 422),
    html("<h1>Too Many Requests</h1>", [], 429),
    json({ message: "DB error" }, 500),
    html("", [], 500),
  );
  const c = new WestoreCabinet(CREDS);
  const page = await loadAddOrderPage(c);
  await assert.rejects(addToCart(c, page.csrf, "2611", 9), (err: unknown) => {
    failsWith("refused")(err);
    const e = err as WestoreCabinetError;
    assert.equal(e.status, 422);
    assert.equal(e.step, "add_to_cart");
    assert.match(e.message, /მარაგში არ არის საკმარისი რაოდენობა/);
    return true;
  });
  // A refusal is not a lost session: the next calls still go out.
  await assert.rejects(getCart(c, page.csrf), failsWith("blocked"));
  await assert.rejects(getCart(c, page.csrf), failsWith("http"));
  await assert.rejects(getCart(c, page.csrf), failsWith("http"));
  assert.equal(calls.length, 7);
});

// ─── the login breaker ──────────────────────────────────────────────────────────────────────

test("a wrong password is auth, and the breaker blocks every later login without a request", async () => {
  const calls = westore(loginForm(), loginRefused());
  const c = new WestoreCabinet(CREDS);
  await assert.rejects(c.get(DASHBOARD_PATH), (err: unknown) => {
    failsWith("auth")(err);
    assert.match((err as Error).message, /პაროლი არ არის სწორი!/);
    return true;
  });
  assert.equal(c.loginRefused, true);
  await assert.rejects(c.login(), failsWith("auth"));
  await assert.rejects(c.get(DASHBOARD_PATH), failsWith("auth"));
  assert.deepEqual(requests(calls), ["GET /login.php", "POST /login.php"]);
});

test("a 302 back to login.php after the POST is a refusal too; a login without a session cookie is not", async () => {
  let calls = westore(loginForm(), redirect("login.php?error=1"));
  const refused = new WestoreCabinet(CREDS);
  await assert.rejects(refused.login(), failsWith("auth"));
  assert.equal(refused.loginRefused, true);

  calls = westore(html(LOGIN), redirect(LOGIN_REDIRECT.location));
  const noCookie = new WestoreCabinet(CREDS);
  await assert.rejects(noCookie.login(), failsWith("layout"));
  assert.equal(noCookie.loginRefused, false);
  assert.equal(calls.length, 2);

  // The password is only ever posted to the login form TNLU knows.
  calls = westore(html("<html><body>maintenance</body></html>"));
  await assert.rejects(new WestoreCabinet(CREDS).login(), failsWith("layout"));
  calls = westore(redirect("https://westore.ge/new-login"));
  await assert.rejects(new WestoreCabinet(CREDS).login(), failsWith("http"));
  assert.deepEqual(requests(calls), ["GET /login.php"]);
});

test("withCabinet: the breaker holds for the same stored login and lifts when it is reconnected", async () => {
  const connectedAt = "2026-10-30T12:00:00.000Z";
  let calls = westore(loginForm(), loginRefused());
  const read = (c: WestoreCabinet) => c.get(DASHBOARD_PATH);
  await assert.rejects(withCabinet(read, { credentials: credentials(connectedAt) }), failsWith("auth"));
  await assert.rejects(withCabinet(read, { credentials: credentials(connectedAt) }), failsWith("auth"));
  assert.equal(calls.length, 2);

  calls = westore(loginForm(), loginOk(SESSION_1), html(DASHBOARD));
  assert.equal(await withCabinet(read, { credentials: credentials("2026-10-30T12:05:00.000Z") }), DASHBOARD);
  assert.equal(calls.length, 3);
});

// ─── submitting an order ────────────────────────────────────────────────────────────────────

test("submitOrder posts the form's fields in its order with action=submit_order; a bounce comes back as login, never repeated", async () => {
  const calls = westore(loginForm(), loginOk(SESSION_1), html(ADD_ORDER), bounce());
  const c = new WestoreCabinet(CREDS);
  const page = await loadAddOrderPage(c);
  const fields = orderFields(page.csrf);
  const result = await submitOrder(c, fields);
  assert.deepEqual(result, { reply: { kind: "login" }, status: 302, location: NO_SESSION.location, error: null });

  const post = calls[3];
  assert.equal(post.method, "POST");
  assert.equal(post.url.href, "https://westore.ge/platform/add-order.php");
  assert.deepEqual([...post.body.keys()], [...SUBMIT_ORDER_FIELDS]);
  assert.equal(post.body.get("action"), "submit_order");
  assert.equal(post.body.get("csrf"), CSRF);
  assert.equal(post.body.get("idempotency_key"), fields.idempotency_key);
  assert.equal(post.body.get("fullname"), "ტესტ მომხმარებელი");
  assert.equal(post.headers.get("content-type"), "application/x-www-form-urlencoded");
  assert.equal(post.headers.get("x-requested-with"), null);
  assert.equal(post.headers.get("origin"), "https://westore.ge");
  assert.equal(post.headers.get("referer"), "https://westore.ge/platform/add-order.php");
  assert.equal(post.init.redirect, "manual");

  // No re-login and no second POST: the session is dead, so a retry is refused before sending.
  await assert.rejects(submitOrder(c, fields), failsWith("session"));
  assert.equal(calls.length, 4);
});

test("submitOrder: no reply is reply null, never a throw (the POST may have reached Westore); a redirect gives an id hint", async () => {
  const calls = westore(loginForm(), loginOk(SESSION_1), html(ADD_ORDER), noReply(), html(ADD_ORDER), redirect("view-order.php?id=18300"));
  const c = new WestoreCabinet(CREDS);
  const timedOut = await submitOrder(c, orderFields((await loadAddOrderPage(c)).csrf));
  assert.equal(timedOut.reply, null);
  assert.equal(timedOut.status, null);
  assert.equal(timedOut.error?.kind, "network");
  assert.match(timedOut.error?.message ?? "", /no reply within 20 s/);

  const redirected = await submitOrder(c, orderFields((await loadAddOrderPage(c)).csrf));
  assert.deepEqual(redirected.reply, { kind: "redirect", location: "view-order.php?id=18300", idHint: "18300" });
  assert.equal(calls.length, 6);
});

test("submitOrder knows 'no reply' by name and kind, so an error from another copy of the module still counts", async () => {
  // What the shared session throws when it was built by the other bundle (instrumentation vs routes).
  const foreign = Object.assign(new Error("Westore cabinet, add-order.php: no reply within 20 s."), {
    name: "WestoreCabinetError",
    kind: "network",
    step: "add-order.php",
    status: null,
  });
  assert.ok(!(foreign instanceof WestoreCabinetError));
  assert.equal(isCabinetError(foreign, "network"), true);
  assert.equal(isCabinetError(foreign, "session"), false);
  assert.equal(isCabinetError(new Error("plain")), false);

  const fake: CabinetClient = {
    get: async () => "",
    postRead: async () => "",
    ajax: async () => "",
    postForm: async () => {
      throw foreign;
    },
  };
  const result = await submitOrder(fake, orderFields(CSRF));
  assert.equal(result.reply, null);
  assert.equal(result.error, foreign);

  // Any other failure happened before the POST, so it stays a throw ("nothing was posted").
  const stale = Object.assign(new Error("stale page"), { name: "WestoreCabinetError", kind: "session" });
  await assert.rejects(submitOrder({ ...fake, postForm: async () => Promise.reject(stale) }, orderFields(CSRF)), /stale page/);
});

test("submitOrder refuses fields that are off, and a session without its add-order page, before anything is sent", async () => {
  const calls = westore(loginForm(), loginOk(SESSION_1), html(ADD_ORDER));
  await assert.rejects(submitOrder(new WestoreCabinet(CREDS), orderFields(CSRF)), failsWith("session"));
  assert.equal(calls.length, 0);

  const c = new WestoreCabinet(CREDS);
  const good = orderFields((await loadAddOrderPage(c)).csrf);
  const noComment: Partial<SubmitOrderFields> = { ...good };
  delete noComment.comment;
  await assert.rejects(submitOrder(c, noComment as SubmitOrderFields), /missing: comment/);
  await assert.rejects(submitOrder(c, { ...good, action: "clear_cart" } as SubmitOrderFields), /unexpected: action/);
  await assert.rejects(submitOrder(c, { ...good, idempotency_key: "key with spaces" }), /idempotency_key/);
  await assert.rejects(submitOrder(c, { ...good, idempotency_key: "k".repeat(33) }), /idempotency_key/);
  await assert.rejects(submitOrder(c, { ...good, csrf: "" }), /csrf/);
  await assert.rejects(submitOrder(c, { ...good, amount: "250,00" }), /amount/);
  await assert.rejects(submitOrder(c, { ...good, cash_enabled: "yes" }), /cash_enabled/);
  await assert.rejects(submitOrder(c, { ...good, shipping_type: "5" }), /shipping_type/);
  assert.equal(calls.length, 3);
});

// ─── the env gate and the shared session ────────────────────────────────────────────────────

test("without WESTORE_CABINET=1 nothing is sent, and the stored login is not even read", async () => {
  const calls = westore();
  delete process.env.WESTORE_CABINET;
  await assert.rejects(new WestoreCabinet(CREDS).get(DASHBOARD_PATH), failsWith("disabled"));
  let read = false;
  const load = async () => {
    read = true;
    return { ...CREDS, connectedAt: "2026-10-30T13:00:00.000Z" };
  };
  await assert.rejects(withCabinet(async () => 1, { credentials: load }), failsWith("disabled"));
  assert.equal(read, false);

  process.env.WESTORE_CABINET = "true"; // exactly "1" or nothing
  await assert.rejects(new WestoreCabinet(CREDS).login(), failsWith("disabled"));
  assert.equal(calls.length, 0);
});

test("withCabinet runs callers one at a time, in call order, on one shared session", async () => {
  const calls = westore(loginForm(), loginOk(SESSION_1), html(DASHBOARD), html(DASHBOARD));
  const creds = credentials("2026-10-30T14:00:00.000Z");
  const order: string[] = [];
  let atGate!: () => void;
  const reached = new Promise<void>((resolve) => (atGate = resolve));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));

  const first = withCabinet(async (c) => {
    order.push("first:start");
    await c.get(DASHBOARD_PATH);
    atGate();
    await gate;
    order.push("first:end");
    return c;
  }, { credentials: creds });
  const second = withCabinet(async (c) => {
    order.push("second:start");
    await c.get(DASHBOARD_PATH);
    return c;
  }, { credentials: creds });

  await reached;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(order, ["first:start"]);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a, b);
  assert.deepEqual(order, ["first:start", "first:end", "second:start"]);
  // One login serves both.
  assert.deepEqual(requests(calls), ["GET /login.php", "POST /login.php", "GET /platform/dashboard.php", "GET /platform/dashboard.php"]);
});

test("withCabinet: a failing caller doesn't block the next; a nested call throws instead of waiting forever; no login is disabled", async () => {
  const calls = westore();
  const creds = credentials("2026-10-30T15:00:00.000Z");
  const failing = withCabinet(async () => {
    throw new Error("boom");
  }, { credentials: creds });
  const next = withCabinet(async () => "ran", { credentials: creds });
  await assert.rejects(failing, /boom/);
  assert.equal(await next, "ran");

  await assert.rejects(
    withCabinet(async () => withCabinet(async () => 1, { credentials: creds }), { credentials: creds }),
    /would wait for itself/,
  );
  assert.equal(await withCabinet(async () => "still serving", { credentials: creds }), "still serving");

  await assert.rejects(withCabinet(async () => 1, { credentials: async () => null }), failsWith("disabled"));
  assert.equal(calls.length, 0);
});

// ─── secrets ────────────────────────────────────────────────────────────────────────────────

test("error messages never carry the password, the session cookie or the csrf, even when Westore echoes them", async () => {
  // All shorter than the 24-character token rule, so only the known-secret scrub can catch them.
  const session = "q7-sess-short";
  const csrf = "k9.Zq:7Lm-2Wx_4Rt+8V";
  const errors: WestoreCabinetError[] = [];
  const collect = async (pending: Promise<unknown>) => {
    await assert.rejects(pending, (err: unknown) => {
      assert.ok(err instanceof WestoreCabinetError, String(err));
      errors.push(err);
      return true;
    });
  };

  westore(html(LOGIN, [`PHPSESSID=${session}; path=/`]), loginRefused(`პაროლი არ არის სწორი! (${PASSWORD} / ${session})`));
  await collect(new WestoreCabinet(CREDS).login());

  const echo = `csrf ${csrf} session ${session} password ${PASSWORD}`;
  const page = ADD_ORDER.split(CSRF).join(csrf);
  assert.notEqual(page, ADD_ORDER);
  westore(
    html(LOGIN, [`PHPSESSID=${session}; path=/`]),
    loginOk(session),
    html(page),
    json({ message: echo }, 400),
    json({ error: echo }, 500),
    html(`<pre>${echo}</pre>`, [], 503),
  );
  const c = new WestoreCabinet(CREDS);
  const loaded = await loadAddOrderPage(c);
  assert.equal(loaded.csrf, csrf);
  await collect(getCart(c, csrf));
  await collect(getCart(c, csrf));
  await collect(getCart(c, csrf));

  // A fetch failure's own text can carry the URL; only fixed words may come through.
  westore(() => {
    throw new TypeError(`fetch failed: https://westore.ge/login.php?password=${PASSWORD}&csrf=${csrf}`);
  });
  await collect(new WestoreCabinet(CREDS).login());

  assert.deepEqual(errors.map((e) => e.kind), ["auth", "refused", "http", "http", "network"]);
  for (const err of errors) {
    for (const text of [err.message, err.stack ?? "", inspect(err), JSON.stringify(err)]) {
      for (const secret of [PASSWORD, session, csrf]) assert.ok(!text.includes(secret), `"${secret}" leaked into: ${text}`);
    }
  }
  // Scrubbed, not blanked: Westore's own words still explain the failure.
  assert.match(errors[0].message, /პაროლი არ არის სწორი!/);
  assert.match(errors[1].message, /Westore says: "csrf … session … password …"/);
  // Nor does logging the session object show them.
  for (const secret of [PASSWORD, session]) assert.ok(!inspect(c).includes(secret));
});

test("sanitize, the cookie jar, and the host check", async () => {
  assert.equal(sanitize("a".repeat(30)), "…");
  assert.equal(sanitize(`x ${"Ab9+/=_-".repeat(3)} y`), "x … y");
  assert.equal(sanitize("the pass hunter22 here", ["hunter22"]), "the pass … here");
  assert.equal(sanitize("  a \n\t b  "), "a b");
  assert.equal(Array.from(sanitize("ა".repeat(500))).length, 200);

  const jar = new CookieJar();
  jar.absorb(new Response(null, { headers: setCookies(["PHPSESSID=abc123; path=/", "lang=ge; Max-Age=3600"]) }));
  assert.equal(jar.header(), "PHPSESSID=abc123; lang=ge");
  // How PHP ends a session: the jar forgets it rather than sending "deleted" back.
  jar.absorb(new Response(null, { headers: setCookies(["PHPSESSID=deleted; expires=Thu, 01 Jan 1970 00:00:01 GMT; Max-Age=0; path=/"]) }));
  assert.equal(jar.has("PHPSESSID"), false);
  jar.absorb(new Response(null, { headers: setCookies(["lang=en; expires=Thu, 01 Jan 1970 00:00:01 GMT"]) }));
  assert.equal(jar.header(), "");
  jar.absorb(new Response(null, { headers: setCookies(["PHPSESSID=xyz789; path=/"]) }));
  assert.ok(!inspect(jar).includes("xyz789"));

  const calls = westore();
  await assert.rejects(cabinetFetch(jar, "https://evil.example/platform/dashboard.php", { step: "x" }), /only talks to westore\.ge/);
  assert.throws(() => cabinetUrl("https://evil.example/x"), /site-relative/);
  assert.throws(() => cabinetUrl("//evil.example/x"), /site-relative/);
  assert.equal(calls.length, 0);
});

// ─── reads ──────────────────────────────────────────────────────────────────────────────────

test("listOrders, viewOrder and readStorage ask for the right page and read it with its parser", async () => {
  const MANY = edit(DASHBOARD, /(ნაპოვნია:\s*)1(\s*<\/span>)/, "ნაპოვნია: 300 </span>");
  const calls = westore(loginForm(), loginOk(SESSION_1), html(DASHBOARD), html(VIEW_ORDER), html(STORAGE), html(DASHBOARD_EMPTY), html(MANY));
  const c = new WestoreCabinet(CREDS);

  const list = await listOrders(c, { q: " 555000001 ", dateFrom: "2026-10-29" });
  assert.equal(list.complete, true);
  assert.deepEqual(list.result.kind === "rows" ? list.result.rows.map((r) => r.westoreOrderId) : [], ["18224"]);
  assert.equal(calls[2].url.pathname, "/platform/dashboard.php");
  assert.deepEqual([...calls[2].url.searchParams], [["q", "555000001"], ["date_from", "2026-10-29"], ["per_page", "250"]]);

  const order = await viewOrder(c, "18224");
  assert.equal(order.westoreOrderId, "18224");
  assert.equal(calls[3].url.search, "?id=18224");

  const stock = await readStorage(c);
  assert.equal(stock.kind, "rows");
  assert.equal(calls[4].url.pathname, "/platform/storage.php");

  const none = await listOrders(c, { status: 3, perPage: 25 });
  assert.deepEqual([none.result.kind, none.complete], ["empty", true]);
  assert.deepEqual([...calls[5].url.searchParams], [["status", "3"], ["per_page", "25"]]);

  // More orders matched than the page lists: the caller can't say an order is absent.
  assert.equal((await listOrders(c)).complete, false);

  // Arguments are checked before anything is sent.
  await assert.rejects(viewOrder(c, "18224&x=1"), RangeError);
  await assert.rejects(listOrders(c, { dateFrom: "30.10.2026" }), RangeError);
  await assert.rejects(listOrders(c, { perPage: 1000 as unknown as 250 }), RangeError);
  assert.equal(calls.length, 7);
});

test("readStats posts a period the way the page's filter form does, and refuses a page reporting another one", async () => {
  const calls = westore(loginForm(), loginOk(SESSION_1), html(STATS), bounce(), loginForm(), loginOk(SESSION_2), html(STATS), html(STATS));
  const c = new WestoreCabinet(CREDS);

  const month = await readStats(c);
  assert.deepEqual([month.from, month.to, month.commissionPct], ["2026-10-01", "2026-10-30", 3]);
  assert.equal(calls[2].method, "GET");

  // A read by POST: a bounce logs in again once, like a page read.
  const period = await readStats(c, { from: "2026-10-01", to: "2026-10-30" });
  assert.equal(period.to, "2026-10-30");
  const post = calls[6];
  assert.equal(post.method, "POST");
  assert.equal(post.url.href, "https://westore.ge/platform/stats.php");
  assert.deepEqual([...post.body], [["range_type", ""], ["month_pick", ""], ["start_date", "2026-10-01"], ["end_date", "2026-10-30"]]);
  assert.equal(post.headers.get("referer"), "https://westore.ge/platform/stats.php");
  assert.equal(post.headers.get("x-requested-with"), null);

  // The fixture reports October, so asking for September must fail rather than read October as September.
  await assert.rejects(readStats(c, { from: "2026-09-01", to: "2026-09-30" }), (err: unknown) => {
    assert.ok(err instanceof CabinetLayoutError);
    assert.equal(err.page, "stats");
    return true;
  });
  await assert.rejects(readStats(c, { from: "2026-10-01" }), RangeError);
  assert.equal(calls.length, 8);
});

test("postRead, which repeats after a re-login, refuses anything but a read-only filter page before sending", async () => {
  const calls = westore();
  const c = new WestoreCabinet(CREDS);
  const submit = new URLSearchParams({ action: "submit_order", csrf: CSRF });
  await assert.rejects(c.postRead("/platform/add-order.php", submit), /read-only filter forms/);
  await assert.rejects(c.postRead("/platform/cancel_request.php", new URLSearchParams({ order_id: "18224", cancel_request: "yes" })), /read-only/);
  assert.deepEqual(requests(calls), []);
});
