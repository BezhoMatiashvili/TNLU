import { randomUUID } from "node:crypto";

/**
 * Which process runs a Westore send, so a dead one can be told from a slow one. A sending row
 * carries holder = "<bootId>:<requestId>". Rows whose boot is not this process belong to a process
 * that is gone (a deploy restart) and are the only ones reaped — never by age: a send waiting on a
 * slow Westore page is still running, and failing it would make its order sendable twice.
 *
 * A row of THIS boot can also be orphaned (a bug that skipped finalizing), so each running send is
 * kept in an in-flight set from before its claim until after its finalize; a current-boot holder
 * missing from the set is dead too.
 *
 * On globalThis: instrumentation (the sync scheduler) is bundled apart from the routes, and dev
 * reloads re-run modules; every copy must share one boot id and one set. That also means a
 * script (another process) has another boot id — sends must go through the app's route, never a
 * script, or each would reap the other's live rows.
 */

const g = globalThis as typeof globalThis & {
  __tnluBootId?: string;
  __tnluWestoreInFlight?: Set<string>;
};

export const BOOT_ID: string = (g.__tnluBootId ??= randomUUID());

const inFlight = (g.__tnluWestoreInFlight ??= new Set<string>());

export function newRequestId(): string {
  return randomUUID();
}

export function holderFor(requestId: string): string {
  return `${BOOT_ID}:${requestId}`;
}

/** The boot part of a holder; null for a missing or malformed one. */
export function bootOf(holder: string | null | undefined): string | null {
  if (!holder) return null;
  const colon = holder.indexOf(":");
  return colon > 0 ? holder.slice(0, colon) : null;
}

/** Called BEFORE the claim: a reap running between the claim's commit and this would kill it. */
export function markInFlight(holder: string): void {
  inFlight.add(holder);
}

/** Called after the finalize (or a failed claim). A row still "sending" after this is reaped. */
export function clearInFlight(holder: string): void {
  inFlight.delete(holder);
}

/**
 * Whether the process behind a "sending" row is gone: another boot, or this boot with no send
 * running under that holder any more. Evaluate it AFTER reading the rows, so a send that marked
 * itself in flight and then claimed is always seen as alive.
 */
export function isDeadHolder(holder: string | null | undefined): boolean {
  if (!holder || bootOf(holder) !== BOOT_ID) return true;
  return !inFlight.has(holder);
}
