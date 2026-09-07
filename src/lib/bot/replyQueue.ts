import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { isBlankText } from "@/lib/bot/history";
import { replyToMessage } from "@/lib/bot/reply";

/**
 * One reply per burst, per conversation.
 *
 * A customer typing "და" / "როდის" / "მომიტანენ" as three Messenger messages used to get
 * three replies: each message is its own mid, each mid won its own BotReplyAttempt (the
 * unique key is per MESSAGE, not per conversation), and each started its own 10-30s model
 * turn from a history snapshot that could not contain the other two. The bot answered a bare
 * conjunction, then answered the real question separately, and restated the order twice.
 *
 * This module makes the conversation — not the message — the unit of work. It waits for the
 * customer to stop typing, joins what they said into one message, and takes a lease so only
 * one turn per conversation can ever be in flight.
 *
 * There is no buffer table, and deliberately so: the burst IS the contiguous tail of
 * unanswered customer messages already in `message`, and readiness is a pure function of
 * their timestamps. Derived state cannot drift out of sync with the rows it describes, and a
 * process that dies mid-wait loses only a setTimeout — the next sweep recomputes the identical
 * answer from Postgres.
 */

/**
 * How long the customer must be quiet before the bot answers.
 *
 * Measured on this business's own history: of 3,344 customer→customer message pairs with no
 * page reply in between, 5s covers 30%, 8s 42%, 12s 55%, 15s 61%. The operator chose 5s
 * knowing that curve — it favours responsiveness, and leaves the longer-gap bursts to be
 * answered as two replies. Env-tunable precisely so it can be raised after watching real
 * threads without a code change or a deploy.
 */
export const QUIET_WINDOW_MS = Number(process.env.BOT_QUIET_WINDOW_MS ?? 5_000);

/**
 * Hard ceiling measured from the FIRST unanswered message, so someone who keeps typing still
 * gets an answer. p99 burst span here is 27s and the longest observed is 63s; at 45s the
 * still-typing customer is answered and their trailing fragments simply form the next burst.
 */
export const MAX_WAIT_MS = Number(process.env.BOT_MAX_WAIT_MS ?? 45_000);

/**
 * How long a `pending` BotReplyAttempt is believed to mean "a turn is running right now".
 *
 * This is the in-flight guard the advisory lock cannot be: the lock lives only inside the
 * claim transaction, while the model turn runs outside it for 10-30s. Must exceed the turn
 * deadline in llm.ts (90s) — a lease that expired under a running turn would start a second
 * turn and produce exactly the double reply this module exists to prevent.
 */
export const LEASE_MS = 120_000;

/**
 * How long before a still-'pending' attempt is written off as a turn that died.
 *
 * Deliberately much larger than LEASE_MS, and not the same number. Marking a row abandoned
 * moves it out of 'pending', which is exactly what the lease query looks for — so using
 * LEASE_MS here would let the sweep revoke the lease of a turn that is merely slow, and a
 * second turn could then answer the same customer twice. The sweep must only ever bury turns
 * that are genuinely dead, so it waits several times longer than any turn can legitimately
 * take.
 */
export const ABANDON_AFTER_MS = 10 * 60_000;

/** Safety bounds. The largest burst ever observed in this database is 12 messages. */
export const MAX_BURST_MESSAGES = 20;
export const MAX_BURST_CHARS = 4_000;

/** Stops a restart after downtime from firing every backlogged conversation at the provider at once. */
export const MAX_CONCURRENT_TURNS = 3;
const CONCURRENCY_RETRY_MS = 5_000;

/** Never schedule a timer tighter than this; protects against a busy-loop on clock skew. */
const MIN_TIMER_MS = 250;

/**
 * Only auto-reply to recent activity. Without this, turning the bot on for the first time (or
 * after downtime) would fire replies into a whole backlog of old threads. Lives here rather
 * than in processInbox.ts because the claim path is now the primary consumer; processInbox
 * re-exports it for conversationsSync.
 */
export const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;

export type BurstRow = {
  messageId: string;
  senderType: string;
  messageText: string | null;
  createdTime: Date;
};

export type Burst = { messageIds: string[]; text: string };

export type ClaimOutcome =
  | { kind: "claimed"; burst: Burst }
  | { kind: "wait"; wakeAt: Date }
  | { kind: "none" };

/**
 * The contiguous run of unanswered customer messages at the end of the thread.
 *
 * Walks newest→oldest and stops at the first thing that ends a burst:
 *  - a page message: the bot or, far more often, a human colleague already answered
 *    (page_human outnumbers page_bot 300:1 here, so this is the common terminator);
 *  - a customer message already claimed: everything older belongs to a previous reply;
 *  - the size bounds.
 *
 * Blank messages are skipped WITHOUT ending the walk. They are attachment-only rows, they
 * carry no text to answer, and they must not become the burst's first message — an old photo
 * would otherwise set firstAt, trip the hard cap immediately, and defeat the quiet window.
 * Leaving them unclaimed matches the behaviour they have always had.
 *
 * @param rowsNewestFirst messages ordered newest first
 * @returns the burst, oldest first
 */
export function selectBurst(rowsNewestFirst: BurstRow[], claimedIds: Set<string>): BurstRow[] {
  const burst: BurstRow[] = [];
  let chars = 0;
  for (const row of rowsNewestFirst) {
    if (row.senderType !== "customer") break;
    if (claimedIds.has(row.messageId)) break;
    if (isBlankText(row.messageText)) continue;
    const text = row.messageText!.trim();
    if (burst.length >= MAX_BURST_MESSAGES) break;
    if (chars + text.length > MAX_BURST_CHARS && burst.length > 0) break;
    chars += text.length;
    burst.push(row);
  }
  return burst.reverse();
}

/** Quiet long enough, or waited long enough. */
export function isBurstReady({ firstAt, lastAt, now }: { firstAt: Date; lastAt: Date; now: Date }): boolean {
  return (
    now.getTime() - lastAt.getTime() >= QUIET_WINDOW_MS ||
    now.getTime() - firstAt.getTime() >= MAX_WAIT_MS
  );
}

/** Whichever deadline comes first. */
export function nextWakeAt({ firstAt, lastAt }: { firstAt: Date; lastAt: Date }): Date {
  return new Date(Math.min(lastAt.getTime() + QUIET_WINDOW_MS, firstAt.getTime() + MAX_WAIT_MS));
}

/**
 * Joins a burst into the single message the model answers.
 *
 * Newline, never space: a burst is very often "name / phone / address" typed on separate
 * lines, and space-joining would run structured details together into one unparseable string.
 */
export function combineBurstText(rows: BurstRow[]): string {
  return rows
    .map((row) => (row.messageText ?? "").trim())
    .filter((text) => text.length > 0)
    .join("\n");
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
}

/**
 * Decide and claim, in one short transaction. The ONLY place a messenger reply is claimed.
 *
 * Two invariants a future edit must not break:
 *  1. This transaction commits BEFORE the model turn starts. pg_advisory_xact_lock is
 *     released at commit, and a 10-30s LLM call must never sit inside a database transaction.
 *  2. The lock key is namespaced 'bot-reply:', NOT bare hashtext(conversationId).
 *     recordOrder/recordLostSale take the bare key DURING the turn; if anyone ever widened
 *     this transaction to wrap the turn, a shared key would self-deadlock.
 *
 * @param opts.skipGlobalFlag in-process verification only — never reachable over HTTP. Exists
 *   so tests never have to flip bot_enabled_global, which would arm the live poller against
 *   real customer threads.
 */
export async function claimReadyBurst(
  conversationId: string,
  opts: { skipGlobalFlag?: boolean } = {},
): Promise<ClaimOutcome> {
  try {
    return await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('bot-reply:' || ${conversationId}))`;

      // Both kill switches are re-read HERE, inside the lock and after the wait — not when the
      // reply was scheduled. The delay this module introduces makes that a real requirement:
      // an operator who turns the bot off during the quiet window must stop the reply.
      if (!opts.skipGlobalFlag) {
        const flag = await tx.appSetting.findUnique({ where: { key: "bot_enabled_global" } });
        if (flag?.value !== true) return { kind: "none" };
      }

      const conversation = await tx.conversation.findUnique({ where: { conversationId } });
      if (!conversation || !conversation.botEnabled || !conversation.participantPsid) return { kind: "none" };
      // Website threads carry a widget session id, not a PSID; /api/chat answers them
      // synchronously and they must never be pushed through the Send API.
      if (conversation.platform === "website") return { kind: "none" };

      const now = new Date();

      const lease = await tx.botReplyAttempt.findFirst({
        where: {
          channel: "messenger",
          conversationId,
          status: "pending",
          createdAt: { gt: new Date(now.getTime() - LEASE_MS) },
        },
        orderBy: { createdAt: "desc" },
      });
      if (lease) {
        return { kind: "wait", wakeAt: new Date(lease.createdAt.getTime() + LEASE_MS + 1_000) };
      }

      const rows = await tx.message.findMany({
        where: { conversationId, createdTime: { gte: new Date(now.getTime() - RECENT_WINDOW_MS) } },
        orderBy: [{ createdTime: "desc" }, { messageId: "desc" }],
        take: MAX_BURST_MESSAGES + 10,
        select: { messageId: true, senderType: true, messageText: true, createdTime: true },
      });

      const attempts = await tx.botReplyAttempt.findMany({
        where: { channel: "messenger", replyingToMessageId: { in: rows.map((row) => row.messageId) } },
        select: { replyingToMessageId: true },
      });
      const claimed = new Set(attempts.map((attempt) => attempt.replyingToMessageId));

      // Authoritative re-read inside the lock: this is where a human colleague answering
      // during the quiet window correctly collapses the burst and the bot stays quiet.
      const burst = selectBurst(rows, claimed);
      if (burst.length === 0) return { kind: "none" };

      const firstAt = burst[0].createdTime;
      const lastAt = burst[burst.length - 1].createdTime;
      if (!isBurstReady({ firstAt, lastAt, now })) {
        return { kind: "wait", wakeAt: nextWakeAt({ firstAt, lastAt }) };
      }

      // No skipDuplicates: this is a single multi-row INSERT, so a racing claimer's P2002
      // aborts the whole batch and rolls back. The loser claims nothing — never a partial
      // burst — and the unique constraint stays a real guard even for a path that somehow
      // bypassed the advisory lock. Claiming EVERY id is what stops a coalesced fragment
      // from re-triggering a second reply through the sweeper later.
      await tx.botReplyAttempt.createMany({
        data: burst.map((row) => ({
          channel: "messenger",
          conversationId,
          replyingToMessageId: row.messageId,
          status: "pending",
        })),
      });

      return {
        kind: "claimed",
        burst: { messageIds: burst.map((row) => row.messageId), text: combineBurstText(burst) },
      };
    },
    // Prisma's 5s default is too tight here: this transaction opens by BLOCKING on the
    // advisory lock, so under a real race it waits out another claimer before doing any work
    // of its own. A timeout would abort the loser rather than letting it observe the claim
    // and stand down cleanly.
    { timeout: 15_000, maxWait: 10_000 });
  } catch (err) {
    if (isUniqueViolation(err)) return { kind: "none" };
    throw err;
  }
}

// A module-level Map wouldn't survive dev-mode HMR re-evaluating this module — globalThis
// does, so a hot reload never leaves a second orphaned timer armed for a conversation.
const globalForQueue = globalThis as unknown as { __tnluReplyTimers?: Map<string, NodeJS.Timeout> };
const timers: Map<string, NodeJS.Timeout> = (globalForQueue.__tnluReplyTimers ??= new Map());

let activeTurns = 0;

function clearTimer(conversationId: string) {
  const existing = timers.get(conversationId);
  if (existing) {
    clearTimeout(existing);
    timers.delete(conversationId);
  }
}

/** Replaces, never stacks: each new message re-arms the single timer for its conversation. */
function armTimer(conversationId: string, delayMs: number) {
  clearTimer(conversationId);
  const timer = setTimeout(() => {
    timers.delete(conversationId);
    void scheduleBurstReply(conversationId).catch((err) =>
      console.error("[bot] scheduled burst reply failed:", err),
    );
  }, Math.max(MIN_TIMER_MS, delayMs));
  timers.set(conversationId, timer);
}

/**
 * Runs the turn and, when it is finished and the attempt rows have reached a terminal
 * status, drains anything that arrived while it was running.
 *
 * Detached from the caller on purpose: the webhook, the sync walk and the sweeper all call
 * scheduleBurstReply, and none of them should block for 10-30s waiting on a model.
 */
async function runBurstTurn(conversationId: string, burst: Burst): Promise<void> {
  activeTurns += 1;
  try {
    await replyToMessage(conversationId, burst);
  } catch (err) {
    console.error("[bot] burst reply failed:", err);
  } finally {
    activeTurns -= 1;
    // Messages that landed mid-turn were blocked by the lease; pick them up now (with their
    // own quiet window) rather than leaving them for the next sweep.
    void scheduleBurstReply(conversationId).catch((err) =>
      console.error("[bot] post-turn drain failed:", err),
    );
  }
}

/**
 * The single entry point every trigger calls. Cheap and non-blocking: it decides, and either
 * arms a timer or launches a detached turn.
 */
export async function scheduleBurstReply(conversationId: string): Promise<void> {
  // Checked before claiming, so an over-cap conversation is retried rather than claimed and
  // then stranded.
  if (activeTurns >= MAX_CONCURRENT_TURNS) {
    armTimer(conversationId, CONCURRENCY_RETRY_MS);
    return;
  }

  const outcome = await claimReadyBurst(conversationId);
  if (outcome.kind === "none") {
    clearTimer(conversationId);
    return;
  }
  if (outcome.kind === "wait") {
    // Re-arm on the lease path too. Without this a timer that fires mid-turn would return
    // here and disarm itself, and the burst would stall until the next sweep.
    armTimer(conversationId, outcome.wakeAt.getTime() - Date.now());
    return;
  }

  clearTimer(conversationId);
  void runBurstTurn(conversationId, outcome.burst);
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Durability sweep: re-arms every conversation with an unanswered customer message.
 *
 * This is what makes the quiet window survive a restart, a deploy or a crash — the in-memory
 * timers die with the process, the message rows do not. Runs at the HEAD of the scheduler
 * tick, because the old post-sync safety net sat behind a conversations walk that takes
 * 40-47 minutes; a customer mid-burst during a deploy cannot wait that long.
 *
 * Never awaits a model turn: scheduleBurstReply returns as soon as it has decided.
 */
export async function sweepPendingReplies(): Promise<number> {
  const since = new Date(Date.now() - RECENT_WINDOW_MS);

  const candidates = await prisma.message.findMany({
    where: {
      senderType: "customer",
      createdTime: { gte: since },
      conversation: { platform: { not: "website" } },
    },
    orderBy: { createdTime: "desc" },
    distinct: ["conversationId"],
    select: { conversationId: true, messageId: true },
  });
  if (candidates.length === 0) return 0;

  // One batched lookup instead of a query per conversation. A conversation whose newest
  // customer message is already claimed needs no transaction at all. Note that a blank
  // newest message is never claimed, so those still fall through to claimReadyBurst — which
  // is required: "text, then a photo" must still answer the text.
  const claimed = new Set<string>();
  for (const ids of chunk(candidates.map((c) => c.messageId), 1_000)) {
    const attempts = await prisma.botReplyAttempt.findMany({
      where: { channel: "messenger", replyingToMessageId: { in: ids } },
      select: { replyingToMessageId: true },
    });
    for (const attempt of attempts) claimed.add(attempt.replyingToMessageId);
  }

  let scheduled = 0;
  for (const candidate of candidates) {
    if (claimed.has(candidate.messageId)) continue;
    await scheduleBurstReply(candidate.conversationId).catch((err) =>
      console.error("[bot] sweep failed for conversation:", candidate.conversationId, err),
    );
    scheduled += 1;
  }

  // A turn killed mid-flight (SIGKILL, a deploy, an OOM) leaves its rows 'pending' forever.
  // Give them a terminal status so the bookkeeping stops lying and the row is findable.
  //
  // Deliberately NOT deleted: deleting would un-claim those messages and the next sweep would
  // answer them — but a process can die between sendMessengerMessage() returning and the
  // transaction that records it, so the customer may already have the reply. The Send API is
  // non-idempotent and this codebase sends with maxRetries: 0 precisely to keep a duplicate
  // from reaching a real customer, so an automatic re-send is the wrong trade. The customer's
  // NEXT message is answered normally (the expired lease no longer blocks anything), and this
  // log plus the 'abandoned' rows are what an operator needs to find the gap.
  const abandoned = await prisma.botReplyAttempt.updateMany({
    where: { channel: "messenger", status: "pending", createdAt: { lt: new Date(Date.now() - ABANDON_AFTER_MS) } },
    data: { status: "abandoned", errorMessage: "turn did not finish — process died mid-reply" },
  });
  if (abandoned.count > 0) {
    console.warn(
      `[bot] ${abandoned.count} reply attempt(s) abandoned: a turn was killed mid-flight and those ` +
        `customer messages were never answered`,
    );
  }

  return scheduled;
}
