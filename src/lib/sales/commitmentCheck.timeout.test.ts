import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { CLASSIFIER_TIMEOUT_MS, classifyCommitment } from "./commitmentCheck";

// NET-1 / TIMEOUT-1: the sale safety net's classification had no deadline, and it is awaited by the turn
// (holding one of three turn slots and the post-turn drain) and by the detached net for what the owner
// answered. A provider that accepts the request and goes silent must now end the call by its own limit,
// as a rejected fetch, which every caller already catches and logs. The fetch is injected: it answers
// nothing and rejects only when its signal fires.

const NAMES = ["OPENROUTER_API_KEY", "BOT_CLASSIFIER_TIMEOUT_MS"] as const;
const keep: Record<string, string | undefined> = {};
const realFetch = globalThis.fetch;

beforeEach(() => {
  for (const name of NAMES) keep[name] = process.env[name];
  process.env.OPENROUTER_API_KEY = "test-key";
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const name of NAMES) {
    if (keep[name] === undefined) delete process.env[name];
    else process.env[name] = keep[name];
  }
});

/**
 * AbortSignal.timeout's timer does not keep the event loop alive (in the app the server does), so a test
 * that waits for it must hold the loop open itself.
 */
async function withLoopAlive<T>(work: () => Promise<T>): Promise<T> {
  const keepAlive = setInterval(() => undefined, 25);
  try {
    return await work();
  } finally {
    clearInterval(keepAlive);
  }
}

test("the classification carries a deadline: 45 s by default, generous on purpose", async () => {
  assert.equal(CLASSIFIER_TIMEOUT_MS, 45_000);
  const seen: (AbortSignal | null | undefined)[] = [];
  globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => {
    seen.push(init?.signal);
    const verdict = { committed: false, sku: null, quantity: null, customerName: null, customerPhone: null, deliveryAddress: null, evidenceQuote: null, confidence: 0 };
    return Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(verdict) } }] }), { status: 200 }));
  }) as typeof fetch;
  const verdict = await classifyCommitment("CUSTOMER: რა ღირს?\nPAGE: 250 ₾", ["solar-4g"]);
  assert.equal(verdict?.committed, false, "an answer in time is read as it always was");
  assert.equal(seen.length, 1);
  assert.ok(seen[0] instanceof AbortSignal, "the request has a signal");
  assert.equal(seen[0]!.aborted, false);
});

test("a provider that never answers ends the classification by its deadline, as a rejection the callers catch", async () => {
  process.env.BOT_CLASSIFIER_TIMEOUT_MS = "60";
  let aborted: AbortSignal | null | undefined;
  globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => {
    aborted = init?.signal;
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (!signal) {
        // No deadline on the request: a real peer would hold this call forever. Fail the test fast instead of hanging it.
        setTimeout(() => reject(new Error("the request has no deadline")), 400);
        return;
      }
      signal.addEventListener("abort", () => reject(signal.reason));
    });
  }) as typeof fetch;
  const startedAt = Date.now();
  await withLoopAlive(() =>
    assert.rejects(classifyCommitment("CUSTOMER: ვიყიდი\nPAGE: მიღებულია", ["solar-4g"]), (err: unknown) => {
      const name = (err as { name?: string }).name;
      return name === "TimeoutError" || name === "AbortError";
    }),
  );
  const tookMs = Date.now() - startedAt;
  assert.ok(tookMs < 2_000, `${tookMs} ms: the call waited for a peer that never answers`);
  assert.equal(aborted?.aborted, true);
});
