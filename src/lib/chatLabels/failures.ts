/**
 * Which chats failed to label lately, so the job stops retrying them every 15 minutes. A chat
 * whose Jev call fails the same way each time (a 4xx on its content, an answer outside the
 * questions) would otherwise be due on every run forever, and may be billed each time.
 *
 * In-process on purpose: nothing to migrate, and a restart (a deploy, usually with a fix) gives
 * every chat a fresh try. The scheduler's memory lives as long as the server process; the
 * backfill script's for one run, which tries each chat at most once anyway.
 */

const HOUR_MS = 60 * 60_000;
/** After a failure a chat waits this long before it is tried again. */
export const RETRY_AFTER_MS = 6 * HOUR_MS;
/** From this many failures in a row... */
export const REPEATED_FAILURES = 3;
/** ...it waits this long between tries, and the log says so once. */
export const REPEATED_RETRY_AFTER_MS = 24 * HOUR_MS;

export type ChatFailure = { failures: number; lastError: string; retryAt: number };

export type FailureMemory = {
  /** Whether the chat is waiting out a failure at `now`. */
  waiting(conversationId: string, now: Date): boolean;
  /** Counts a failure. `firstLongWait`: this one moved the chat to the 24-hour wait (log it once). */
  failed(conversationId: string, error: string, now: Date): ChatFailure & { firstLongWait: boolean };
  /** A label was written: the chat starts over. */
  succeeded(conversationId: string): void;
  /** The chats with a failure on record (tests, logs). */
  entries(): ReadonlyMap<string, ChatFailure>;
};

export function newFailureMemory(): FailureMemory {
  const byChat = new Map<string, ChatFailure>();
  return {
    waiting: (id, now) => {
      const entry = byChat.get(id);
      return entry !== undefined && now.getTime() < entry.retryAt;
    },
    failed: (id, error, now) => {
      const failures = (byChat.get(id)?.failures ?? 0) + 1;
      const wait = failures >= REPEATED_FAILURES ? REPEATED_RETRY_AFTER_MS : RETRY_AFTER_MS;
      const entry: ChatFailure = { failures, lastError: error, retryAt: now.getTime() + wait };
      byChat.set(id, entry);
      return { ...entry, firstLongWait: failures === REPEATED_FAILURES };
    },
    succeeded: (id) => void byChat.delete(id),
    entries: () => byChat,
  };
}

const g = globalThis as typeof globalThis & { __tnluChatLabelFailures?: FailureMemory };

/** This process's memory (globalThis survives dev reloads). */
export function processFailureMemory(): FailureMemory {
  return (g.__tnluChatLabelFailures ??= newFailureMemory());
}
