import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { NBG_RATES_URL, NbgError, fetchNbgRates, parseNbgResponse } from "./nbg";

// The live reply for ?currencies=USD&date=2026-10-29, as checked on 2026-10-30 (the fields this
// code reads; the reply carries more, which the parser ignores — see the next-but-one test).
const FIXTURE = [
  {
    date: "2026-10-29T00:00:00.000Z",
    currencies: [{ code: "USD", quantity: 1, rate: 2.5957, validFromDate: "2026-10-29T00:00:00.000Z" }],
  },
];

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function replyWith(body: string, status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(body, { status });
  }) as typeof fetch;
  return calls;
}

function isFormatError(err: unknown) {
  assert.ok(err instanceof NbgError);
  assert.equal(err.kind, "format");
  return true;
}

test("the recorded reply gives GEL per dollar for its validFromDate", () => {
  assert.deepEqual(parseNbgResponse(FIXTURE, ["USD"]), [{ currency: "USD", gelPerUnit: 2.5957, validFrom: "2026-10-29" }]);
  assert.deepEqual(parseNbgResponse(FIXTURE, ["usd"]), [{ currency: "USD", gelPerUnit: 2.5957, validFrom: "2026-10-29" }]);
});

test("display fields beside the ones read don't matter", () => {
  const withExtras = [
    {
      ...FIXTURE[0],
      currencies: [{ ...FIXTURE[0].currencies[0], name: "US Dollar", rateFormated: "2.5957", diff: -0.0011 }],
    },
  ];
  assert.deepEqual(parseNbgResponse(withExtras, ["USD"]), [{ currency: "USD", gelPerUnit: 2.5957, validFrom: "2026-10-29" }]);
});

test("rate is per `quantity` units, and unrequested currencies are ignored", () => {
  const reply = [
    {
      date: "2026-10-29T00:00:00.000Z",
      currencies: [
        { code: "USD", quantity: 10, rate: 25.957, validFromDate: "2026-10-29T00:00:00.000Z" },
        // ¥100 = 1.72 ₾: per unit far below the USD-sized plausible range, but not asked for.
        { code: "JPY", quantity: 100, rate: 1.7234, validFromDate: "2026-10-29T00:00:00.000Z" },
      ],
    },
  ];
  const [usd] = parseNbgResponse(reply, ["USD"]);
  assert.equal(usd.currency, "USD");
  assert.ok(Math.abs(usd.gelPerUnit - 2.5957) < 1e-12);
});

test("a rate that is implausible per unit is refused, not stored (e.g. the quantity ignored)", () => {
  const reply = [{ date: "2026-10-29", currencies: [{ code: "USD", quantity: 1, rate: 259.57 }] }];
  assert.throws(() => parseNbgResponse(reply, ["USD"]), isFormatError);
  const tiny = [{ date: "2026-10-29", currencies: [{ code: "USD", quantity: 100, rate: 2.5957 }] }];
  assert.throws(() => parseNbgResponse(tiny, ["USD"]), isFormatError);
});

test("without validFromDate the entry's date is the rate's day; dates are read as text", () => {
  const reply = [{ date: "2026-10-31T00:00:00.000Z", currencies: [{ code: "USD", quantity: 1, rate: 2.61 }] }];
  assert.deepEqual(parseNbgResponse(reply, ["USD"]), [{ currency: "USD", gelPerUnit: 2.61, validFrom: "2026-10-31" }]);
});

test("no rate that day is an empty answer, not an error", () => {
  assert.deepEqual(parseNbgResponse([], ["USD"]), []);
  assert.deepEqual(parseNbgResponse([{ date: "2026-11-01T00:00:00.000Z", currencies: [] }], ["USD"]), []);
});

test("anything off the expected shape throws instead of guessing", () => {
  const usd = { code: "USD", quantity: 1, rate: 2.5957, validFromDate: "2026-10-29T00:00:00.000Z" };
  const wrap = (currencies: unknown[]) => [{ date: "2026-10-29T00:00:00.000Z", currencies }];
  for (const bad of [
    { error: "not found" },
    "2.5957",
    [{ currencies: [usd] }],
    wrap([{ ...usd, rate: "2.5957" }]),
    wrap([{ ...usd, rate: 0 }]),
    wrap([{ ...usd, quantity: 0 }]),
    wrap([{ ...usd, quantity: 1.5 }]),
    wrap([{ quantity: 1, rate: 2.5957 }]),
    wrap([{ ...usd, validFromDate: "29.10.2026" }]),
    wrap([{ ...usd, validFromDate: "2026-02-30T00:00:00.000Z" }]),
  ]) {
    assert.throws(() => parseNbgResponse(bad, ["USD"]), isFormatError, JSON.stringify(bad));
  }
});

test("two different rates for one currency and day are a conflict; an exact repeat is fine", () => {
  const usd = { code: "USD", quantity: 1, rate: 2.5957, validFromDate: "2026-10-29T00:00:00.000Z" };
  const conflict = [{ date: "2026-10-29", currencies: [usd, { ...usd, rate: 2.6 }] }];
  assert.throws(() => parseNbgResponse(conflict, ["USD"]), isFormatError);
  const repeat = [{ date: "2026-10-29", currencies: [usd, usd] }];
  assert.equal(parseNbgResponse(repeat, ["USD"]).length, 1);
});

test("fetch asks for one currency and day, uncached and with a timeout", async () => {
  const calls = replyWith(JSON.stringify(FIXTURE));
  assert.deepEqual(await fetchNbgRates("2026-10-29", "usd"), [{ currency: "USD", gelPerUnit: 2.5957, validFrom: "2026-10-29" }]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${NBG_RATES_URL}?currencies=USD&date=2026-10-29`);
  assert.equal(calls[0].init.cache, "no-store");
  assert.ok(calls[0].init.signal instanceof AbortSignal);
});

test("HTTP errors, HTML pages and wrong JSON are told apart", async () => {
  replyWith("<html>Service Unavailable</html>", 503);
  await assert.rejects(fetchNbgRates("2026-10-29", "USD"), (err: unknown) => {
    assert.ok(err instanceof NbgError);
    assert.equal(err.kind, "http");
    assert.match(err.message, /HTTP 503/);
    return true;
  });

  replyWith("<html>maintenance</html>", 200);
  await assert.rejects(fetchNbgRates("2026-10-29", "USD"), (err: unknown) => {
    assert.ok(err instanceof NbgError);
    assert.equal(err.kind, "unreadable");
    return true;
  });

  replyWith(JSON.stringify({ message: "moved" }));
  await assert.rejects(fetchNbgRates("2026-10-29", "USD"), isFormatError);
});

test("no answer in time, or no connection, is a network error", async () => {
  globalThis.fetch = (async () => {
    throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  }) as typeof fetch;
  await assert.rejects(fetchNbgRates("2026-10-29", "USD"), (err: unknown) => {
    assert.ok(err instanceof NbgError);
    assert.equal(err.kind, "network");
    assert.match(err.message, /no answer within 15 s/);
    return true;
  });

  globalThis.fetch = (async () => {
    throw new TypeError("fetch failed");
  }) as typeof fetch;
  await assert.rejects(fetchNbgRates("2026-10-29", "USD"), (err: unknown) => err instanceof NbgError && err.kind === "network");
});

test("a malformed day or currency is a programming error, and nothing is fetched", async () => {
  const calls = replyWith(JSON.stringify(FIXTURE));
  await assert.rejects(fetchNbgRates("29.10.2026", "USD"), (err: unknown) => !(err instanceof NbgError));
  await assert.rejects(fetchNbgRates("2026-10-29", "dollars"), (err: unknown) => !(err instanceof NbgError));
  assert.equal(calls.length, 0);
});
