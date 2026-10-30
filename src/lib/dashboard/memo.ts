/**
 * A process-wide TTL memo for loads too heavy to repeat on every Home visit (the restock
 * plan reads every stock movement and order; chat starts scan the message table).
 *
 * Why not Next's caches: `use cache` needs the global cacheComponents switch, and
 * unstable_cache is deprecated and JSON-serialises results (Dates come back as strings).
 * React's cache() only lasts one request. This keeps real objects, process-wide.
 *
 * Semantics:
 * - age < ttlMs: the cached value, no work.
 * - ttlMs <= age < staleMs: the cached value immediately, plus ONE background refresh
 *   (stale-while-revalidate). staleMs is the TOTAL maximum age, not extra time past ttlMs;
 *   it defaults to ttlMs, i.e. no stale serving.
 * - older, or nothing cached: wait for a fresh load.
 * - Concurrent callers share one in-flight load.
 * - A rejection is never cached: the waiting callers see it, the next call tries again, and
 *   a failed background refresh simply keeps serving the stale value until staleMs runs out.
 *
 * The store hangs off globalThis under a namespaced key so dev hot reloads (which re-run
 * this module) don't start a second, empty cache.
 */

type Entry = { value: unknown; has: boolean; at: number; inflight: Promise<unknown> | null };
type Store = Map<string, Entry>;

const STORE_KEY = Symbol.for("tnlu.dashboard.memoTtl");

function store(): Store {
  const holder = globalThis as unknown as Record<symbol, Store | undefined>;
  return (holder[STORE_KEY] ??= new Map());
}

export type MemoOptions = {
  /** Serve the cached value with no refresh for this long. */
  ttlMs: number;
  /** Total age up to which a stale value is still served while refreshing. Defaults to ttlMs. */
  staleMs?: number;
  /** Clock, injectable for tests. Defaults to Date.now. */
  now?: () => number;
};

function startLoad<T>(entry: Entry, fn: () => Promise<T>, clock: () => number): Promise<T> {
  // Through a microtask so a synchronous throw inside fn becomes a rejection, not a crash.
  const load = Promise.resolve().then(fn);
  entry.inflight = load;
  load.then(
    (value) => {
      // Only the newest load may write: a load superseded by a reset must not resurrect itself.
      if (entry.inflight !== load) return;
      entry.value = value;
      entry.has = true;
      entry.at = clock();
      entry.inflight = null;
    },
    () => {
      if (entry.inflight === load) entry.inflight = null;
    },
  );
  return load;
}

export function memoTtl<T>(key: string, options: MemoOptions, fn: () => Promise<T>): Promise<T> {
  const clock = options.now ?? Date.now;
  const entries = store();
  let entry = entries.get(key);
  if (!entry) {
    entry = { value: undefined, has: false, at: 0, inflight: null };
    entries.set(key, entry);
  }

  if (entry.has) {
    const age = clock() - entry.at;
    if (age < options.ttlMs) return Promise.resolve(entry.value as T);
    if (age < Math.max(options.ttlMs, options.staleMs ?? options.ttlMs)) {
      if (!entry.inflight) {
        // The caller already has its answer; a failure here only means "try again later".
        startLoad(entry, fn, clock).catch(() => {});
      }
      return Promise.resolve(entry.value as T);
    }
  }

  return (entry.inflight as Promise<T> | null) ?? startLoad(entry, fn, clock);
}

/** Forget one key, or everything (tests; or after a write that makes a cached load wrong). */
export function clearMemo(key?: string): void {
  if (key === undefined) store().clear();
  else store().delete(key);
}
