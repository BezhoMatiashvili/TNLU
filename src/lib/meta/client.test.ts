import { test } from "node:test";
import assert from "node:assert/strict";
import {
  describeError,
  fetchGraphJson,
  graphErrorKind,
  graphPaginate,
  GraphNetworkError,
  isRetryableFailure,
  isTransientNetworkError,
  MetaApiError,
  redactSecrets,
  type GraphFetchDeps,
} from "./client";

// The Graph client's retry policy against a scripted fetch. Nothing here touches the network:
// every reply, reset and stall is fabricated, and backoff sleeps are recorded, not waited out.

const TOKEN = "EAABsecretTokenValue1234567890abcdef";
const URL_WITH_TOKEN = `https://graph.facebook.com/v23.0/t_1/messages?fields=from&access_token=${TOKEN}`;

type Step = (init: RequestInit) => Response | Promise<Response>;

function scripted(steps: Step[], opts: { getTimeoutMs?: number } = {}) {
  const calls: RequestInit[] = [];
  const sleeps: number[] = [];
  const deps: GraphFetchDeps = {
    fetch: async (_url, init) => {
      calls.push(init);
      const step = steps[calls.length - 1];
      if (!step) throw new Error(`unexpected fetch #${calls.length}`);
      return step(init);
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    getTimeoutMs: opts.getTimeoutMs ?? 60_000,
  };
  return { deps, calls, sleeps };
}

const json = (body: unknown, status = 200): Step => () =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const text = (body: string, status: number): Step => () => new Response(body, { status });
const ok = json({ data: [{ id: "m_1" }] });

/** undici's shape: TypeError("fetch failed") whose cause carries the socket/DNS code. */
function fetchFailed(code: string, message = `read ${code}`): Error {
  return Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(message), { code }) });
}
const dropped = (code: string): Step => () => {
  throw fetchFailed(code);
};
/** happy-eyeballs: both addresses refused, reported as an AggregateError cause. */
const refusedBothFamilies: Step = () => {
  const aggregate = Object.assign(
    new AggregateError([Object.assign(new Error("connect ECONNREFUSED ::1:443"), { code: "ECONNREFUSED" }), Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), { code: "ECONNREFUSED" })], ""),
    { code: "ECONNREFUSED" },
  );
  throw Object.assign(new TypeError("fetch failed"), { cause: aggregate });
};
/** Headers arrive, then the socket closes mid-body: response.text() rejects with "terminated". */
const cutMidBody: Step = () =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"data":['));
        controller.error(Object.assign(new TypeError("terminated"), { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) }));
      },
    }),
    { status: 200 },
  );
/**
 * Never answers; rejects with the signal's reason once the attempt's deadline aborts it. Holds a
 * timer meanwhile, as a real socket would: AbortSignal.timeout's own timer is unref'd, and alone it
 * would let the event loop drain before the deadline fires.
 */
const stalls: Step = (init) =>
  new Promise<Response>((_resolve, reject) => {
    const signal = init.signal;
    if (!signal) return reject(new Error("no deadline signal on this request"));
    const keepAlive = setTimeout(() => reject(new Error("the deadline never fired")), 5_000);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(keepAlive);
        reject(signal.reason);
      },
      { once: true },
    );
  });

const get = (maxRetries = 3) => ({ method: "GET" as const, label: "GET t_1/messages", maxRetries });
const post = (maxRetries = 3) => ({ method: "POST" as const, body: new URLSearchParams({ a: "1" }), label: "POST me/messages", maxRetries });

test("GET: a dropped connection is retried after a backoff, then the reply is returned", async () => {
  const { deps, calls, sleeps } = scripted([dropped("ECONNRESET"), ok]);
  const result = await fetchGraphJson<{ data: { id: string }[] }>(URL_WITH_TOKEN, get(), deps);
  assert.deepEqual(result, { data: [{ id: "m_1" }] });
  assert.equal(calls.length, 2);
  assert.equal(sleeps.length, 1);
  assert.ok(sleeps[0] >= 500 && sleeps[0] < 750, `first backoff ${sleeps[0]}`);
});

test("GET: every transient network shape is retried (ETIMEDOUT, EAI_AGAIN, UND_ERR_*, refused, cut mid-body)", async () => {
  for (const failure of [dropped("ETIMEDOUT"), dropped("EAI_AGAIN"), dropped("UND_ERR_SOCKET"), dropped("UND_ERR_HEADERS_TIMEOUT"), refusedBothFamilies, cutMidBody]) {
    const { deps, calls } = scripted([failure, ok]);
    await fetchGraphJson(URL_WITH_TOKEN, get(), deps);
    assert.equal(calls.length, 2);
  }
});

test("GET: a 5xx page without Graph JSON is retried, and so is a 200 whose body is not JSON", async () => {
  for (const failure of [text("<html>Service Unavailable</html>", 503), text("", 502), text('{"data":[', 200)]) {
    const { deps, calls } = scripted([failure, ok]);
    await fetchGraphJson(URL_WITH_TOKEN, get(), deps);
    assert.equal(calls.length, 2);
  }
});

test("GET: each attempt has a deadline, and a stalled request counts as transient", async () => {
  const { deps, calls } = scripted([stalls, ok], { getTimeoutMs: 20 });
  await fetchGraphJson(URL_WITH_TOKEN, get(), deps);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].signal instanceof AbortSignal);
});

test("GET: after the whole budget it throws a GraphNetworkError naming the cause, never the token", async () => {
  const { deps, calls } = scripted([dropped("ECONNRESET"), dropped("ECONNRESET"), dropped("ECONNRESET"), dropped("ECONNRESET")]);
  const err = await fetchGraphJson(URL_WITH_TOKEN, get(3), deps).catch((e: unknown) => e);
  assert.equal(calls.length, 4);
  assert.ok(err instanceof GraphNetworkError);
  assert.ok(!(err instanceof MetaApiError), "a dropped connection is not Meta refusing the request");
  assert.equal(err.attempts, 4);
  assert.match(err.message, /GET t_1\/messages failed after 4 attempts/);
  assert.match(err.message, /ECONNRESET/);
  assert.ok(!err.message.includes(TOKEN));
  assert.ok(err.cause instanceof TypeError);
});

test("GET: a timeout that never recovers says so", async () => {
  const { deps } = scripted([stalls, stalls], { getTimeoutMs: 20 });
  const err = await fetchGraphJson(URL_WITH_TOKEN, get(1), deps).catch((e: unknown) => e);
  assert.ok(err instanceof GraphNetworkError);
  // 20 ms rounds to "0 s" here; in production it reads "within 60 s".
  assert.match(err.message, /GET t_1\/messages failed after 2 attempts: no complete reply within 0 s/);
});

test("GET: an HTML 503 that persists ends as a MetaApiError with the status, the label and no token", async () => {
  const { deps, calls } = scripted([text("<html/>", 503), text("<html/>", 503)]);
  const err = await fetchGraphJson(URL_WITH_TOKEN, get(1), deps).catch((e: unknown) => e);
  assert.equal(calls.length, 2);
  assert.ok(err instanceof MetaApiError);
  assert.equal(err.httpStatus, 503);
  assert.equal(err.code, undefined);
  assert.match(err.message, /HTTP 503.*GET t_1\/messages, 2 attempts/);
  assert.ok(!err.message.includes(TOKEN));
});

test("Graph's own error is thrown at once with its code and Meta's message unchanged", async () => {
  const graphError = { message: "Unsupported get request. Object with ID 't_1' does not exist", code: 100, error_subcode: 33, type: "GraphMethodException", fbtrace_id: "abc" };
  const { deps, calls } = scripted([json({ error: graphError }, 400)]);
  const err = await fetchGraphJson(URL_WITH_TOKEN, get(), deps).catch((e: unknown) => e);
  assert.equal(calls.length, 1);
  assert.ok(err instanceof MetaApiError);
  assert.equal(err.message, graphError.message);
  assert.equal(err.code, 100);
  assert.equal(err.subcode, 33);
  assert.equal(err.fbtraceId, "abc");
  assert.equal(err.httpStatus, 400);
});

test("POST: a reset connection, a 5xx page or a cut-off reply is never retried — it may have been applied", async () => {
  for (const failure of [dropped("ECONNRESET"), dropped("ETIMEDOUT"), dropped("UND_ERR_SOCKET"), text("<html/>", 502), text("", 500), cutMidBody]) {
    const { deps, calls } = scripted([failure, ok]);
    await assert.rejects(fetchGraphJson(URL_WITH_TOKEN, post(3), deps));
    assert.equal(calls.length, 1);
  }
});

test("POST: a connection that was never made (refused, DNS) is retried — nothing was sent", async () => {
  for (const failure of [refusedBothFamilies, dropped("ECONNREFUSED"), dropped("ENOTFOUND"), dropped("EAI_AGAIN"), dropped("UND_ERR_CONNECT_TIMEOUT")]) {
    const { deps, calls } = scripted([failure, ok]);
    await fetchGraphJson(URL_WITH_TOKEN, post(3), deps);
    assert.equal(calls.length, 2);
  }
});

test("maxRetries 0 means exactly one attempt for every kind of failure (the customer-facing sends)", async () => {
  const failures = [refusedBothFamilies, dropped("ENOTFOUND"), json({ error: { message: "rate", code: 4 } }, 400), text("<html/>", 503)];
  for (const method of ["POST", "GET"] as const) {
    for (const failure of failures) {
      const { deps, calls, sleeps } = scripted([failure, ok]);
      await assert.rejects(fetchGraphJson(URL_WITH_TOKEN, { method, label: `${method} me/messages`, maxRetries: 0 }, deps));
      assert.equal(calls.length, 1);
      assert.equal(sleeps.length, 0);
    }
  }
});

test("POST: Graph's retryable codes still retry (Meta refused the call, nothing was applied)", async () => {
  const { deps, calls } = scripted([json({ error: { message: "(#4) Application request limit reached", code: 4 } }, 400), ok]);
  await fetchGraphJson(URL_WITH_TOKEN, post(3), deps);
  assert.equal(calls.length, 2);
});

test("POST: no deadline signal — a timed-out POST may still have been applied", async () => {
  const { deps, calls } = scripted([ok]);
  await fetchGraphJson(URL_WITH_TOKEN, post(3), deps);
  assert.equal(calls[0].signal, undefined);
});

test("isRetryableFailure: GET vs POST classification", () => {
  const net = (code: string) => ({ kind: "network" as const, phase: "request" as const, error: fetchFailed(code) });
  const cases: [string, Parameters<typeof isRetryableFailure>[1], boolean, boolean][] = [
    // label, failure, GET?, POST?
    ["reset", net("ECONNRESET"), true, false],
    ["refused", net("ECONNREFUSED"), true, true],
    ["dns", net("ENOTFOUND"), true, true],
    ["connect timeout", net("UND_ERR_CONNECT_TIMEOUT"), true, true],
    ["body cut", { kind: "network", phase: "body", error: fetchFailed("ECONNREFUSED") }, true, false],
    ["html 503", { kind: "http", status: 503 }, true, false],
    ["bare 429", { kind: "http", status: 429 }, true, false],
    ["200 not json", { kind: "http", status: 200 }, true, false],
    ["404 html", { kind: "http", status: 404 }, false, false],
    ["graph rate limit", { kind: "graph", status: 400, error: { code: 17 } }, true, true],
    ["graph 100", { kind: "graph", status: 400, error: { code: 100, error_subcode: 33 } }, false, false],
    ["graph 190", { kind: "graph", status: 400, error: { code: 190 } }, false, false],
  ];
  for (const [label, failure, getRetry, postRetry] of cases) {
    assert.equal(isRetryableFailure("GET", failure), getRetry, `GET ${label}`);
    assert.equal(isRetryableFailure("POST", failure), postRetry, `POST ${label}`);
  }
});

test("isTransientNetworkError: connection trouble yes, a malformed URL no", () => {
  assert.equal(isTransientNetworkError(new TypeError("fetch failed")), true);
  assert.equal(isTransientNetworkError(new DOMException("The operation was aborted due to timeout", "TimeoutError")), true);
  assert.equal(isTransientNetworkError(fetchFailed("UND_ERR_BODY_TIMEOUT")), true);
  const badUrl = Object.assign(new TypeError("Failed to parse URL from nope"), { cause: Object.assign(new TypeError("Invalid URL"), { code: "ERR_INVALID_URL" }) });
  assert.equal(isTransientNetworkError(badUrl), false);
  assert.equal(isTransientNetworkError(new Error("database is down")), false);
});

test("graphErrorKind: what a sync loop may skip and what must stop it", () => {
  const meta = (code?: number, subcode?: number, httpStatus?: number) => new MetaApiError("x", code, subcode, undefined, undefined, httpStatus);
  const cases: [unknown, string][] = [
    [meta(190), "auth"],
    [meta(190, 463), "auth"],
    [meta(102), "auth"],
    [meta(10), "auth"],
    [meta(3), "auth"],
    [meta(200), "auth"],
    [meta(299), "auth"],
    [meta(4), "rate_limit"],
    [meta(17), "rate_limit"],
    [meta(32), "rate_limit"],
    [meta(613), "rate_limit"],
    [meta(80004), "rate_limit"],
    [meta(80001), "rate_limit"],
    [meta(368), "rate_limit"],
    [meta(100, 33), "not_found"],
    [meta(100, 2018001), "graph"],
    [meta(100), "graph"],
    [meta(1), "transient"],
    [meta(2), "transient"],
    [meta(undefined, undefined, 503), "transient"],
    [meta(undefined, undefined, 200), "transient"],
    [meta(undefined, undefined, 404), "graph"],
    [meta(), "graph"],
    [new GraphNetworkError("x", 4), "transient"],
    [new Error("unique constraint"), "other"],
    ["a string", "other"],
  ];
  for (const [err, kind] of cases) {
    const label = err instanceof MetaApiError ? `code ${err.code}/${err.subcode}/${err.httpStatus}` : String(err);
    assert.equal(graphErrorKind(err), kind, label);
  }
});

test("describeError: the cause chain with its codes, deduplicated, tokens redacted", () => {
  const socket = fetchFailed("UND_ERR_SOCKET", "other side closed");
  assert.equal(describeError(socket), "fetch failed ← other side closed [UND_ERR_SOCKET]");

  const wrapped = new Error("conversations walk stopped at t_9: fetch failed ← other side closed [UND_ERR_SOCKET]", { cause: socket });
  assert.equal(describeError(wrapped), "conversations walk stopped at t_9: fetch failed ← other side closed [UND_ERR_SOCKET]");

  const leaky = Object.assign(new TypeError(`Failed to parse URL from ${URL_WITH_TOKEN}`), { cause: new TypeError("Invalid URL") });
  const described = describeError(leaky);
  assert.ok(!described.includes(TOKEN), described);
  assert.match(described, /access_token=\[redacted\]/);

  assert.equal(redactSecrets(`token ${TOKEN} here`), "token EAA[redacted] here");
  assert.equal(describeError("plain"), "plain");
});

test("graphPaginate: a paging.next page gets the same retry policy (prod: 'pagination request failed with HTTP 200')", async (t) => {
  const saved = { token: process.env.META_SYSTEM_USER_TOKEN, version: process.env.META_GRAPH_API_VERSION };
  process.env.META_SYSTEM_USER_TOKEN = "test-system-user-token";
  process.env.META_GRAPH_API_VERSION = "v23.0";
  t.after(() => {
    process.env.META_SYSTEM_USER_TOKEN = saved.token;
    process.env.META_GRAPH_API_VERSION = saved.version;
  });

  const replies = [
    () => new Response(JSON.stringify({ data: [{ id: "a" }], paging: { next: `https://graph.facebook.com/v23.0/x?after=c1&access_token=${TOKEN}` } }), { status: 200 }),
    () => new Response('{"data":[', { status: 200 }),
    () => new Response(JSON.stringify({ data: [{ id: "b" }] }), { status: 200 }),
  ];
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    urls.push(String(url));
    const reply = replies[urls.length - 1];
    if (!reply) throw new Error("unexpected fetch");
    return reply();
  });

  const pages: { id: string }[][] = [];
  for await (const page of graphPaginate<{ id: string }>("123/conversations", { accessToken: "page-token" })) pages.push(page);
  assert.deepEqual(pages, [[{ id: "a" }], [{ id: "b" }]]);
  assert.equal(urls.length, 3);
  assert.ok(urls[1].includes("after=c1") && urls[2].includes("after=c1"), "the cut-short next page was fetched again");
});
