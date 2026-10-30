import { test } from "node:test";
import assert from "node:assert/strict";
import { clearMemo, memoTtl } from "./memo";

/** A clock the test moves by hand, and a loader that counts its calls. */
function harness(key: string) {
  clearMemo(key);
  let now = 1_000_000;
  let calls = 0;
  let fail = false;
  const options = { ttlMs: 100, staleMs: 300, now: () => now };
  return {
    advance: (ms: number) => {
      now += ms;
    },
    get calls() {
      return calls;
    },
    failNext(value: boolean) {
      fail = value;
    },
    load: () =>
      memoTtl(key, options, async () => {
        calls += 1;
        if (fail) throw new Error(`load ${calls} failed`);
        return `v${calls}`;
      }),
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("serves the cached value inside the TTL", async () => {
  const h = harness("memo-ttl");
  assert.equal(await h.load(), "v1");
  h.advance(99);
  assert.equal(await h.load(), "v1");
  assert.equal(h.calls, 1);
});

test("concurrent callers share one in-flight load", async () => {
  const h = harness("memo-dedupe");
  const [a, b, c] = await Promise.all([h.load(), h.load(), h.load()]);
  assert.deepEqual([a, b, c], ["v1", "v1", "v1"]);
  assert.equal(h.calls, 1);
});

test("stale-while-revalidate: past the TTL the old value comes back at once, refreshed once in the background", async () => {
  const h = harness("memo-swr");
  await h.load();
  h.advance(100); // exactly the TTL: stale now
  assert.equal(await h.load(), "v1");
  assert.equal(await h.load(), "v1"); // the refresh is already running: no second one
  await flush();
  assert.equal(h.calls, 2);
  assert.equal(await h.load(), "v2");
});

test("staleMs is the TOTAL maximum age: one millisecond inside it is still served stale", async () => {
  const h = harness("memo-stale-edge");
  await h.load();
  h.advance(299); // ttl 100 + 199, not ttl + 299
  assert.equal(await h.load(), "v1");
  await flush();
  assert.equal(h.calls, 2, "and refreshed in the background");
});

test("at staleMs the value is too old to serve: the caller waits for a fresh one", async () => {
  const h = harness("memo-too-old");
  await h.load();
  h.advance(300);
  assert.equal(await h.load(), "v2");
  assert.equal(h.calls, 2);
});

test("without staleMs nothing stale is ever served", async () => {
  clearMemo("memo-no-stale");
  let now = 0;
  let calls = 0;
  const load = () => memoTtl("memo-no-stale", { ttlMs: 10, now: () => now }, async () => `v${++calls}`);
  assert.equal(await load(), "v1");
  now = 10;
  assert.equal(await load(), "v2");
});

test("a rejection is never cached: the next call tries again", async () => {
  const h = harness("memo-reject");
  h.failNext(true);
  await assert.rejects(h.load(), /load 1 failed/);
  h.failNext(false);
  assert.equal(await h.load(), "v2");
});

test("a failed background refresh keeps serving the stale value, with no unhandled rejection", async () => {
  const h = harness("memo-bg-fail");
  await h.load();
  h.advance(150);
  h.failNext(true);
  assert.equal(await h.load(), "v1");
  await flush();
  assert.equal(h.calls, 2);
  h.failNext(false);
  assert.equal(await h.load(), "v1"); // still stale-but-servable; starts another refresh
  await flush();
  assert.equal(await h.load(), "v3");
});

test("a synchronous throw in the loader becomes a rejection", async () => {
  clearMemo("memo-sync-throw");
  await assert.rejects(
    memoTtl("memo-sync-throw", { ttlMs: 10 }, () => {
      throw new Error("boom");
    }),
    /boom/,
  );
});

test("the store lives on globalThis, shared by every copy of the module", async () => {
  clearMemo("memo-global");
  await memoTtl("memo-global", { ttlMs: 60_000 }, async () => 42);
  const holder = globalThis as unknown as Record<symbol, Map<string, { value: unknown }>>;
  assert.equal(holder[Symbol.for("tnlu.dashboard.memoTtl")].get("memo-global")?.value, 42);
  clearMemo("memo-global");
});
