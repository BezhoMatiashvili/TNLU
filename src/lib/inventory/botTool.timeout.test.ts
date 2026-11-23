import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { PHOTO_INTENT_TIMEOUT_MS, inferPhotoSkus } from "./botTool";
import type { ProductWithImages } from "./images";

// NET-1 / TIMEOUT-1: the photo-intent helper sits between the model and the send, inside the turn's lease,
// and its request had no deadline. A provider that accepts the connection and never answers must now end
// the call by the helper's own limit, with no photos and one log line: the customer is where they were
// without the photo. The fetch here is injected; it answers nothing and rejects only when its signal fires.

const catalog = [
  { id: "p1", sku: "solar-4g", name: "Solar 4G camera", nameKa: "მზის კამერა", images: [{ id: "i1" }] },
] as unknown as ProductWithImages[];

const NAMES = ["OPENROUTER_API_KEY", "BOT_PHOTO_INTENT_TIMEOUT_MS"] as const;
const keep: Record<string, string | undefined> = {};
const realFetch = globalThis.fetch;
const realError = console.error;
let logged: string[] = [];

beforeEach(() => {
  for (const name of NAMES) keep[name] = process.env[name];
  process.env.OPENROUTER_API_KEY = "test-key";
  logged = [];
  console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
});

afterEach(() => {
  globalThis.fetch = realFetch;
  console.error = realError;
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

/** A peer that accepts the request and never answers: settles only when the request's own signal aborts. */
function silentPeer(seen: { signal: AbortSignal | null | undefined }[]): typeof fetch {
  return ((_input: string | URL | Request, init?: RequestInit) => {
    seen.push({ signal: init?.signal });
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
}

test("the photo-intent request carries a deadline, eight seconds by default", async () => {
  assert.equal(PHOTO_INTENT_TIMEOUT_MS, 8_000);
  const seen: { signal: AbortSignal | null | undefined }[] = [];
  globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => {
    seen.push({ signal: init?.signal });
    return Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content: '{"skus": ["solar-4g"]}' } }] }), { status: 200 }));
  }) as typeof fetch;
  const skus = await inferPhotoSkus({ customerMessage: "ფოტო გაქვთ?", replyText: "კი, ახლავე გამოგიგზავნით", catalog, alreadySentSkus: new Set() });
  assert.deepEqual(skus, ["solar-4g"], "an answer in time is used as it always was");
  assert.equal(seen.length, 1);
  assert.ok(seen[0]!.signal instanceof AbortSignal, "the request has a signal");
  assert.equal(seen[0]!.signal!.aborted, false, "and it has not fired yet");
});

test("a provider that never answers ends the helper by its deadline: no photos, one log line, no hang", async () => {
  process.env.BOT_PHOTO_INTENT_TIMEOUT_MS = "60";
  const seen: { signal: AbortSignal | null | undefined }[] = [];
  globalThis.fetch = silentPeer(seen);
  const startedAt = Date.now();
  const skus = await withLoopAlive(() => inferPhotoSkus({ customerMessage: "ფოტო გაქვთ?", replyText: "კი", catalog, alreadySentSkus: new Set() }));
  const tookMs = Date.now() - startedAt;
  assert.deepEqual(skus, []);
  assert.ok(tookMs < 2_000, `${tookMs} ms: the helper waited for a peer that never answers`);
  assert.equal(seen[0]!.signal!.aborted, true, "the request was aborted by its own signal");
  assert.equal(logged.filter((line) => line.includes("photo intent fallback failed")).length, 1, logged.join(" | "));
});

test("nothing is asked when no photo is wanted: the deadline costs the ordinary turn nothing", async () => {
  let calls = 0;
  globalThis.fetch = (() => {
    calls += 1;
    throw new Error("no request expected");
  }) as typeof fetch;
  assert.deepEqual(await inferPhotoSkus({ customerMessage: "რა ღირს?", replyText: "250 ₾", catalog, alreadySentSkus: new Set() }), []);
  assert.equal(calls, 0);
});
