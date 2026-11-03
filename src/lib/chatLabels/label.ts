import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { isTestConversationFrom, isTestFrom } from "@/lib/dashboard/orders";
import type { IsTestConversation } from "@/lib/dashboard/filters";
import { CreditFloorError, MIN_CREDIT_USD, decide, mapLimit, remainingCredit, type DecisionQuestion } from "@/lib/competitors/models";
import {
  CHAT_QUESTIONS,
  categorize,
  factsHashOf,
  type ChatAnswers,
  type ChatCategory,
  type ChatFlag,
  type LabelFacts,
} from "@/lib/chatLabels/taxonomy";
import { tbilisiDayKey } from "@/lib/dashboard/tbilisi";
import {
  ORDER_FACT_SELECT,
  inEpisode,
  loadChatFacts,
  orderFactOf,
  orderFactsByChat,
  prismaFactsDbFor,
  storedEpisodeStart,
  storedOrderFactsOf,
  type ChatFacts,
  type DatedOrderFact,
  type FactsDb,
  type LoadedChat,
  type OrderFactRow,
  type StoredOrderFacts,
} from "@/lib/chatLabels/facts";
import { processFailureMemory, type FailureMemory } from "@/lib/chatLabels/failures";
import { CHAT_LABELS_SYNC_TYPE } from "@/lib/chatLabels/read";
import { buildChatState, estimateJevTokens, type ChatState } from "@/lib/chatLabels/transcript";

/**
 * The chat-labels job: one Jev call per finished Messenger chat (taxonomy.ts asks CHAT_QUESTIONS
 * about its transcript, transcript.ts), turned into a conversation_label row by categorize().
 * Run every 15 min by scheduler.ts (source "auto") and over all history by
 * scripts/label-conversations.ts (source "backfill"). The template is labelCustomerVoice
 * (lib/competitors/customerVoice.ts): bounded concurrency, upserts, per-chat failures skipped.
 *
 *   - A chat is finished after 24 quiet hours. It is labelled once finished, and again when a
 *     newer message arrives (label.lastMessageAt is the watermark, computed from the messages:
 *     Conversation.updatedTime is not reliable for this). Newest chats first.
 *   - The label is about the chat's latest episode (facts.ts): its messages, its orders.
 *   - Only the orders changed (a booking delivered or cancelled): the category is recomputed from
 *     the stored answers, no model call (source "facts").
 *   - A chat where the customer typed nothing in the episode is "other" without a model call.
 *   - Jev is paid from the OpenRouter balance the customer bot runs on: the balance is read
 *     before every batch and the run stops below MIN_CREDIT_USD() + a margin, reporting what is left.
 *   - A chat that fails waits before it is tried again (failures.ts), so one bad chat neither
 *     costs a call every 15 minutes nor turns every run into an error.
 *
 * Every run writes one SyncRun row (syncType "chat_labels"): get_sync_status shows its freshness.
 */

export type LabelSource = "auto" | "backfill";

export { CHAT_LABELS_SYNC_TYPE };
/** Owner decision: no message for 24 hours = the chat is finished. */
export const QUIET_MS = 24 * 60 * 60_000;
/** Chats loaded, credit-checked and labelled together. */
export const BATCH_SIZE = 25;
/**
 * A chat_labels run still "running" and younger than this is in flight in another process (the
 * backfill script next to the scheduler): this run skips rather than pay twice for the same
 * chats. Older is a run that died without closing its row.
 */
export const RUN_IN_FLIGHT_MS = 60 * 60_000;
/** What the scheduler writes on the rows a previous server process left running (as lib/sync/runAll.ts does). */
export const INTERRUPTED_MESSAGE = "interrupted: the server restarted";
/**
 * A run is an error only when at least this many chats were tried and all failed (no key, the
 * API down). Fewer is one or two bad chats: counted in rawLog.failed, and they wait (failures.ts).
 */
export const MIN_TRIED_FOR_ERROR = 3;
/** Dollars kept above MIN_CREDIT_USD() by default: the scheduler stops sooner than the backfill. */
const DEFAULT_MARGIN_USD: Record<LabelSource, number> = { auto: 0.5, backfill: 1 };
/** CHAT_QUESTIONS go with every call (~1.3k tokens). */
export const QUESTION_TOKENS = estimateJevTokens(CHAT_QUESTIONS);

export type DecideFn = (
  state: ChatState,
  questions: typeof CHAT_QUESTIONS,
) => Promise<{ answers: ChatAnswers; model: string; cost: number | null }>;
export type CreditFn = () => Promise<number | null>;

// ─── Storage ─────────────────────────────────────────────────────────────────────────────

/** What candidate selection and the facts-only pass read of every label (no answers: they are big). */
export type StoredLabelHead = {
  conversationId: string;
  lastMessageAt: Date;
  factsHash: string;
  customerMessageCount: number;
  flags: string[];
  /** The episode the label describes (orderFacts.episodeStart); null for one written before episodes. */
  episodeStart: Date | null;
};

export type LabelWrite = {
  conversationId: string;
  category: ChatCategory;
  flags: ChatFlag[];
  productInterest: string | null;
  answers: ChatAnswers | null;
  orderFacts: StoredOrderFacts;
  factsHash: string;
  lastMessageAt: Date;
  messageCount: number;
  customerMessageCount: number;
  model: string | null;
  costUsd: number | null;
  source: LabelSource;
  labeledAt: Date;
};

export type FactsUpdate = {
  conversationId: string;
  category: ChatCategory;
  flags: ChatFlag[];
  productInterest: string | null;
  orderFacts: StoredOrderFacts;
  factsHash: string;
  labeledAt: Date;
};

/** The SyncRun rawLog of a run. */
export type RunLog = {
  labeled: number;
  otherNoText: number;
  factsOnly: number;
  failed: number;
  /** Due chats not tried because they failed lately (failures.ts). */
  waiting: number;
  costUsd: number;
  remaining: number;
  stoppedForCredit: boolean;
};

export type RunFinish = {
  status: "success" | "error";
  finishedAt: Date;
  /** Every label written: Jev labels, no-text "other" labels and facts-only updates. */
  recordsSynced: number;
  errorMessage: string | null;
  rawLog: RunLog;
};

/** Everything the job reads and writes, injectable so it is tested without a database or a model. */
export type LabelDb = FactsDb & {
  /** max(Message.createdTime) per chat, over every message row. */
  lastMessageTimes(): Promise<{ conversationId: string; lastMessageAt: Date }[]>;
  labelHeads(): Promise<StoredLabelHead[]>;
  storedAnswers(conversationIds: string[]): Promise<Map<string, unknown>>;
  /** Every order that belongs to a chat (the facts-only pass compares them with the labels). */
  chatOrders(): Promise<OrderFactRow[]>;
  saveLabel(row: LabelWrite): Promise<void>;
  updateFacts(row: FactsUpdate): Promise<void>;
  /** The newest chat_labels run still running that started at or after `since`. */
  runInFlight(since: Date): Promise<{ startedAt: Date } | null>;
  startRun(at: Date): Promise<string>;
  finishRun(id: string, finish: RunFinish): Promise<void>;
  /** Closes the chat_labels rows still running that started before `bootedAt`; resolves to how many. */
  closeInterrupted(bootedAt: Date, at: Date): Promise<number>;
};

const asJson = (value: unknown) => value as Prisma.InputJsonValue;

/** The app's Prisma client, or a transaction of it (a check that must leave no rows behind). */
export type LabelClient = Pick<typeof prisma, "message" | "order" | "conversation" | "conversationLabel" | "syncRun" | "botReplyAttempt">;

export function prismaLabelDbFor(client: LabelClient): LabelDb {
  return {
    ...prismaFactsDbFor(client),
    async lastMessageTimes() {
      const rows = await client.message.groupBy({ by: ["conversationId"], _max: { createdTime: true } });
      return rows.flatMap((row) => (row._max.createdTime ? [{ conversationId: row.conversationId, lastMessageAt: row._max.createdTime }] : []));
    },
    async labelHeads() {
      const rows = await client.conversationLabel.findMany({
        select: { conversationId: true, lastMessageAt: true, factsHash: true, customerMessageCount: true, flags: true, orderFacts: true },
      });
      return rows.map(({ orderFacts, ...head }) => ({ ...head, episodeStart: storedEpisodeStart(orderFacts) }));
    },
    async storedAnswers(conversationIds) {
      const rows = await client.conversationLabel.findMany({
        where: { conversationId: { in: conversationIds } },
        select: { conversationId: true, answers: true },
      });
      return new Map(rows.map((row) => [row.conversationId, row.answers as unknown]));
    },
    chatOrders: () => client.order.findMany({ where: { conversationId: { not: null } }, select: ORDER_FACT_SELECT }),
    async saveLabel(row) {
      const data = {
        category: row.category,
        flags: row.flags,
        productInterest: row.productInterest,
        answers: row.answers === null ? Prisma.DbNull : asJson(row.answers),
        orderFacts: asJson(row.orderFacts),
        factsHash: row.factsHash,
        lastMessageAt: row.lastMessageAt,
        messageCount: row.messageCount,
        customerMessageCount: row.customerMessageCount,
        model: row.model,
        costUsd: row.costUsd,
        source: row.source,
        labeledAt: row.labeledAt,
      };
      await client.conversationLabel.upsert({
        where: { conversationId: row.conversationId },
        create: { conversationId: row.conversationId, ...data },
        update: data,
      });
    },
    async updateFacts(row) {
      // updateMany: a label deleted meanwhile (its chat removed) is not an error.
      await client.conversationLabel.updateMany({
        where: { conversationId: row.conversationId },
        data: {
          category: row.category,
          flags: row.flags,
          productInterest: row.productInterest,
          orderFacts: asJson(row.orderFacts),
          factsHash: row.factsHash,
          source: "facts",
          labeledAt: row.labeledAt,
        },
      });
    },
    runInFlight: (since) =>
      client.syncRun.findFirst({
        where: { syncType: CHAT_LABELS_SYNC_TYPE, status: "running", startedAt: { gte: since } },
        orderBy: { startedAt: "desc" },
        select: { startedAt: true },
      }),
    async startRun(at) {
      const row = await client.syncRun.create({
        data: { syncType: CHAT_LABELS_SYNC_TYPE, status: "running", startedAt: at },
        select: { id: true },
      });
      return row.id;
    },
    async finishRun(id, finish) {
      await client.syncRun.update({ where: { id }, data: { ...finish, rawLog: asJson(finish.rawLog) } });
    },
    async closeInterrupted(bootedAt, at) {
      const { count } = await client.syncRun.updateMany({
        where: { syncType: CHAT_LABELS_SYNC_TYPE, status: "running", startedAt: { lt: bootedAt } },
        data: { status: "error", errorMessage: INTERRUPTED_MESSAGE, finishedAt: at },
      });
      return count;
    },
  };
}

export const prismaLabelDb: LabelDb = prismaLabelDbFor(prisma);

// ─── Pure rules ──────────────────────────────────────────────────────────────────────────

export type Candidate = { conversationId: string; lastMessageAt: Date; relabel: boolean };

export type CandidateSelection = {
  /** Finished chats with no label, or with messages newer than their label: newest first. */
  due: Candidate[];
  testChats: number;
  /** A message within the last 24 hours: not finished yet. */
  notFinished: number;
  upToDate: number;
};

export function selectCandidates(args: {
  lastTimes: readonly { conversationId: string; lastMessageAt: Date }[];
  labels: ReadonlyMap<string, Pick<StoredLabelHead, "lastMessageAt">>;
  isTestConversation: IsTestConversation;
  now: Date;
}): CandidateSelection {
  const cutoff = args.now.getTime() - QUIET_MS;
  const due: Candidate[] = [];
  let testChats = 0;
  let notFinished = 0;
  let upToDate = 0;
  for (const { conversationId, lastMessageAt } of args.lastTimes) {
    if (args.isTestConversation(conversationId)) {
      testChats += 1;
      continue;
    }
    if (lastMessageAt.getTime() > cutoff) {
      notFinished += 1;
      continue;
    }
    const label = args.labels.get(conversationId);
    // Accepted limitation: a message stored late with an OLDER createdTime than the newest one
    // (an owner reply typed in Meta's inbox, fetched only when the conversations sync recovers
    // from a long outage) doesn't move the watermark, so it waits for the customer's next
    // message. The daily full conversations walk stores such replies within a day, and the label
    // only feeds analytics flags.
    if (label && label.lastMessageAt.getTime() >= lastMessageAt.getTime()) {
      upToDate += 1;
      continue;
    }
    due.push({ conversationId, lastMessageAt, relabel: label !== undefined });
  }
  due.sort(
    (a, b) =>
      b.lastMessageAt.getTime() - a.lastMessageAt.getTime() ||
      (a.conversationId < b.conversationId ? -1 : a.conversationId > b.conversationId ? 1 : 0),
  );
  return { due, testChats, notFinished, upToDate };
}

export type StaleFacts = { conversationId: string; facts: LabelFacts; factsHash: string; orderFacts: StoredOrderFacts };

/**
 * Labels whose orders changed since they were written. The message side of their facts is what
 * was stored with them (customerMessageCount, the leftPhone flag): it can only change with a new
 * message, which makes the chat a candidate for a full relabel instead. Only the orders of the
 * label's own episode count (its stored episodeStart), as when it was written: an order from
 * before it must not turn a returning customer's question back into a sale.
 */
export function staleFactsLabels(
  heads: readonly StoredLabelHead[],
  ordersByChat: ReadonlyMap<string, readonly DatedOrderFact[]>,
  skip: ReadonlySet<string>,
  isTestConversation: IsTestConversation,
): StaleFacts[] {
  const stale: StaleFacts[] = [];
  for (const head of heads) {
    if (skip.has(head.conversationId) || isTestConversation(head.conversationId)) continue;
    const all = ordersByChat.get(head.conversationId) ?? [];
    const inIt = all.filter((o) => inEpisode(o.createdAt, head.episodeStart));
    const facts: LabelFacts = {
      orders: inIt.map(orderFactOf),
      customerMessageCount: head.customerMessageCount,
      leftPhone: head.flags.includes("leftPhone"),
    };
    const factsHash = factsHashOf(facts);
    if (factsHash === head.factsHash) continue;
    const orderFacts: StoredOrderFacts = {
      episodeStart: head.episodeStart ? head.episodeStart.toISOString() : null,
      orders: facts.orders,
      earlierOrderNumbers: all.filter((o) => !inEpisode(o.createdAt, head.episodeStart)).map((o) => o.orderNumber),
    };
    stale.push({ conversationId: head.conversationId, facts, factsHash, orderFacts });
  }
  return stale;
}

/** Stored answers are JSON from the database: re-checked against today's CHAT_QUESTIONS before reuse. */
const STORED_ANSWERS = z
  .object(
    Object.fromEntries(
      Object.entries(CHAT_QUESTIONS as Record<string, DecisionQuestion>).map(([key, question]) => [
        key,
        question.type === "choice"
          ? z.object({ type: z.literal("choice"), choice: z.enum(Object.keys(question.criteria) as [string, ...string[]]) }).loose()
          : question.type === "noul"
            ? z.object({ type: z.literal("noul"), noul: z.number().min(0).max(1) }).loose()
            : z.object({ type: z.literal("score"), score: z.number() }).loose(),
      ]),
    ),
  )
  .loose();

/**
 * null = no model call was made (a chat with no customer text), a valid label. Answers stored
 * under other questions (CHAT_QUESTIONS changed since) are not reusable: only Jev can relabel.
 */
export function parseStoredAnswers(value: unknown): { ok: true; answers: ChatAnswers | null } | { ok: false } {
  if (value === null || value === undefined) return { ok: true, answers: null };
  const parsed = STORED_ANSWERS.safeParse(value);
  return parsed.success ? { ok: true, answers: parsed.data as unknown as ChatAnswers } : { ok: false };
}

// ─── The run ─────────────────────────────────────────────────────────────────────────────

export type LabelChatsOptions = {
  /** Chats labelled at most (Jev calls and no-text "other" labels). Facts-only updates are not limited. */
  limit: number;
  source: LabelSource;
  now?: Date;
  /** Jev calls in parallel (default 5). */
  concurrency?: number;
  /** Stop below MIN_CREDIT_USD() + this many dollars: default 0.5 for "auto", 1 for "backfill". */
  minCreditMarginUsd?: number;
  /** No Jev call, no balance read, no write: counts and a token estimate only. */
  dryRun?: boolean;
  decideImpl?: DecideFn;
  creditImpl?: CreditFn;
  db?: LabelDb;
  /**
   * The scheduler's process start: a row still running that started before it was left by a
   * process that is gone, and must not hold this run back (startChatLabelsScheduler also closes
   * such rows). The backfill script passes nothing: its rows are checked by age only.
   */
  bootedAt?: Date;
  /** Chats that failed lately (default: this process's, failures.ts). */
  failures?: FailureMemory;
  log?: Pick<Console, "warn">;
  /** Called with this run's SyncRun id as soon as the row exists (the backfill script closes it on Ctrl-C). */
  onRunStarted?: (syncRunId: string) => void;
  /** Called after every batch with the totals so far (the backfill script prints them). */
  onProgress?: (progress: LabelRunResult) => void;
};

export type LabelEstimate = {
  /** Due chats with customer text: one Jev call each. */
  jevCalls: number;
  /** Chats whose transcript had to be clipped to TRANSCRIPT_BUDGET_TOKENS. */
  clipped: number;
  /** Sum of the transcripts' estimated tokens, and the biggest one. */
  stateTokens: number;
  maxStateTokens: number;
  questionTokensPerCall: number;
  /** stateTokens + jevCalls × questionTokensPerCall. */
  totalTokens: number;
};

export type LabelRunResult = {
  source: LabelSource;
  dryRun: boolean;
  /** Set when the run did nothing because another one is in flight: when that one started. */
  busySince: Date | null;
  /** Finished chats due a label when the run started (new, newer messages, or unreadable answers). */
  candidates: number;
  /** Of those, chats that already had a label. */
  relabels: number;
  /** Of those, taken into this run (≤ limit). */
  attempted: number;
  labeled: number;
  otherNoText: number;
  factsOnly: number;
  failed: number;
  costUsd: number;
  /** Per Jev-labelled chat in this run, over the calls that reported a cost. */
  avgCostUsd: number | null;
  /** Estimated input tokens of the Jev calls that reported a cost (transcript + questions): cost per token. */
  pricedTokens: number;
  /** Still due after this run. */
  remaining: number;
  stoppedForCredit: boolean;
  /** The last balance read (null: none read, or unreadable). */
  creditUsd: number | null;
  stopReason: string | null;
  /** Set when the run failed: an exception, or MIN_TRIED_FOR_ERROR+ chats tried and every one failed. */
  error: string | null;
  /** The first few per-chat errors. */
  errors: string[];
  /** waiting: due, but failed lately and not retried yet (failures.ts). A dry run counts them as due. */
  excluded: { testChats: number; notFinished: number; upToDate: number; waiting: number };
  estimate: LabelEstimate | null;
  syncRunId: string | null;
};

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 300);
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

function emptyResult(source: LabelSource, dryRun: boolean): LabelRunResult {
  return {
    source,
    dryRun,
    busySince: null,
    candidates: 0,
    relabels: 0,
    attempted: 0,
    labeled: 0,
    otherNoText: 0,
    factsOnly: 0,
    failed: 0,
    costUsd: 0,
    avgCostUsd: null,
    pricedTokens: 0,
    remaining: 0,
    stoppedForCredit: false,
    creditUsd: null,
    stopReason: null,
    error: null,
    errors: [],
    excluded: { testChats: 0, notFinished: 0, upToDate: 0, waiting: 0 },
    estimate: dryRun
      ? { jevCalls: 0, clipped: 0, stateTokens: 0, maxStateTokens: 0, questionTokensPerCall: QUESTION_TOKENS, totalTokens: 0 }
      : null,
    syncRunId: null,
  };
}

type Context = {
  db: LabelDb;
  source: LabelSource;
  now: Date;
  cutoff: number;
  dryRun: boolean;
  decide: DecideFn;
};

type OneResult =
  | { kind: "labeled"; cost: number | null; tokens: number }
  | { kind: "otherNoText" }
  | { kind: "estimated"; tokens: number; clipped: boolean }
  | { kind: "skipped" };

function labelRow(chat: ChatFacts, answers: ChatAnswers | null, model: string | null, costUsd: number | null, ctx: Context): LabelWrite {
  const outcome = categorize(chat.facts, answers);
  return {
    conversationId: chat.conversationId,
    category: outcome.category,
    flags: outcome.flags,
    productInterest: outcome.productInterest,
    answers,
    orderFacts: storedOrderFactsOf(chat),
    factsHash: chat.factsHash,
    lastMessageAt: chat.lastMessageAt!,
    messageCount: chat.messageCount,
    customerMessageCount: chat.customerMessageCount,
    model,
    costUsd,
    source: ctx.source,
    labeledAt: ctx.now,
  };
}

async function labelOne(loaded: LoadedChat | undefined, ctx: Context): Promise<OneResult> {
  const chat = loaded?.facts;
  // Gone, or written to again since the selection: not a finished chat any more.
  if (!loaded || !chat?.lastMessageAt || chat.lastMessageAt.getTime() > ctx.cutoff) return { kind: "skipped" };
  if (chat.customerMessageCount === 0) {
    // Also a new episode the shop alone wrote in (a broadcast nobody answered): "other", whatever
    // was bought before it, unless an order was booked in it.
    if (!ctx.dryRun) await ctx.db.saveLabel(labelRow(chat, null, null, 0, ctx));
    return { kind: "otherNoText" };
  }
  const built = buildChatState(loaded.episode, {
    orders: chat.orders,
    earlierOrders: chat.earlierOrders,
    earlier: chat.before ? { messages: chat.before.messages, lastDay: tbilisiDayKey(chat.before.lastAt) } : null,
    names: loaded.names,
  });
  if (ctx.dryRun) return { kind: "estimated", tokens: built.tokens, clipped: built.omitted > 0 };
  const res = await ctx.decide(built.state, CHAT_QUESTIONS);
  await ctx.db.saveLabel(labelRow(chat, res.answers, res.model, res.cost, ctx));
  return { kind: "labeled", cost: res.cost, tokens: built.tokens + QUESTION_TOKENS };
}

const defaultDecide: DecideFn = (state, questions) => decide(state, questions);
const defaultCredit: CreditFn = () => remainingCredit({ fresh: true });

/** A run's counts as its SyncRun rawLog (also what the backfill script writes when it is interrupted). */
export function runLogOf(result: LabelRunResult): RunLog {
  return {
    labeled: result.labeled,
    otherNoText: result.otherNoText,
    factsOnly: result.factsOnly,
    failed: result.failed,
    waiting: result.excluded.waiting,
    costUsd: round6(result.costUsd),
    remaining: result.remaining,
    stoppedForCredit: result.stoppedForCredit,
  };
}

/**
 * Closes the chat_labels rows a previous server process left "running" (a deploy restart or an
 * OOM kill skips the run's finally), which would otherwise hold the backfill back for up to
 * RUN_IN_FLIGHT_MS and read as a stuck sync. Every row started before `bootedAt` is closed, the
 * backfill script's too: one still alive across a restart writes its own result over this when
 * it finishes (accepted: the two may label the same few chats once).
 */
export async function closeInterruptedLabelRuns(bootedAt: Date, deps: { db?: LabelDb; now?: Date } = {}): Promise<number> {
  return (deps.db ?? prismaLabelDb).closeInterrupted(bootedAt, deps.now ?? new Date());
}

/** Labels due chats (newest first) and refreshes labels whose orders changed. See the file comment. */
export async function labelChats(opts: LabelChatsOptions): Promise<LabelRunResult> {
  const now = opts.now ?? new Date();
  const dryRun = opts.dryRun === true;
  const db = opts.db ?? prismaLabelDb;
  const result = emptyResult(opts.source, dryRun);

  if (!dryRun) {
    // A row started before this process booted belongs to a process that is gone (the scheduler passes bootedAt).
    const since = Math.max(now.getTime() - RUN_IN_FLIGHT_MS, opts.bootedAt?.getTime() ?? Number.NEGATIVE_INFINITY);
    const busy = await db.runInFlight(new Date(since));
    if (busy) {
      result.busySince = busy.startedAt;
      result.stopReason = `another chat-labels run is in progress (started ${busy.startedAt.toISOString()})`;
      return result;
    }
  }

  const runId = dryRun ? null : await db.startRun(now);
  result.syncRunId = runId;
  if (runId) opts.onRunStarted?.(runId);
  let thrown: unknown = null;
  try {
    await runPasses(opts, db, now, result);
  } catch (err) {
    thrown = err;
    result.error = errorText(err);
  } finally {
    result.costUsd = round6(result.costUsd);
    if (runId) {
      await db
        .finishRun(runId, {
          status: result.error ? "error" : "success",
          finishedAt: new Date(),
          recordsSynced: result.labeled + result.otherNoText + result.factsOnly,
          // A run stopped early (credit, a whole batch failing) is a success that says why.
          errorMessage: result.error ?? result.stopReason,
          rawLog: runLogOf(result),
        })
        .catch((err) => console.error("[chat-labels] could not close the sync run:", errorText(err)));
    }
  }
  if (thrown !== null) throw thrown;
  return result;
}

async function runPasses(opts: LabelChatsOptions, db: LabelDb, now: Date, result: LabelRunResult): Promise<void> {
  const dryRun = result.dryRun;
  const margin = opts.minCreditMarginUsd ?? DEFAULT_MARGIN_USD[opts.source];
  const concurrency = Math.max(1, Math.floor(opts.concurrency ?? 5));
  const limit = Math.max(0, Math.floor(opts.limit));
  const cutoff = now.getTime() - QUIET_MS;
  // A dry run must not be able to spend, whatever it is handed.
  const decideImpl: DecideFn = dryRun
    ? () => Promise.reject(new Error("dry run: no model call"))
    : (opts.decideImpl ?? defaultDecide);
  const creditImpl: CreditFn = opts.creditImpl ?? defaultCredit;
  const ctx: Context = { db, source: opts.source, now, cutoff, dryRun, decide: decideImpl };
  const failures = opts.failures ?? processFailureMemory();
  const log = opts.log ?? console;
  // A dry run estimates what is left to do: the chats waiting after a failure are part of it.
  const waiting = (id: string) => !dryRun && failures.waiting(id, now);

  const [exclusions, lastTimes, heads, chatOrderRows] = await Promise.all([
    db.exclusions(),
    db.lastMessageTimes(),
    db.labelHeads(),
    db.chatOrders(),
  ]);
  const isTest = isTestFrom(exclusions);
  const isTestConversation = isTestConversationFrom(exclusions);
  const selection = selectCandidates({ lastTimes, labels: new Map(heads.map((h) => [h.conversationId, h])), isTestConversation, now });
  const dueIds = selection.due.map((c) => c.conversationId);
  // Before the limit: a chat that keeps failing must not take one of the run's places every time.
  const take = dueIds.filter((id) => !waiting(id)).slice(0, limit);

  // Facts-only pass: labels whose orders changed get their category back from the stored answers.
  const stale = staleFactsLabels(heads, orderFactsByChat(chatOrderRows, isTest), new Set(take), isTestConversation);
  const requeued: string[] = [];
  const lastById = new Map(lastTimes.map((t) => [t.conversationId, t.lastMessageAt.getTime()]));
  const dueSet = new Set(dueIds);
  // In slices: a change to factsHashOf's format makes every label stale at once.
  for (let i = 0; i < stale.length; i += 500) {
    const slice = stale.slice(i, i + 500);
    const stored = await db.storedAnswers(slice.map((s) => s.conversationId));
    for (const s of slice) {
      const parsed = parseStoredAnswers(stored.get(s.conversationId) ?? null);
      if (!parsed.ok) {
        // Answers to other questions: only Jev can relabel it. A finished chat joins this run.
        const last = lastById.get(s.conversationId);
        if (last !== undefined && last <= cutoff && !dueSet.has(s.conversationId)) requeued.push(s.conversationId);
        continue;
      }
      const outcome = categorize(s.facts, parsed.answers);
      if (!dryRun) {
        try {
          await db.updateFacts({
            conversationId: s.conversationId,
            category: outcome.category,
            flags: outcome.flags,
            productInterest: outcome.productInterest,
            orderFacts: s.orderFacts,
            factsHash: s.factsHash,
            labeledAt: now,
          });
        } catch (err) {
          result.failed += 1;
          if (result.errors.length < 3) result.errors.push(errorText(err));
          continue;
        }
      }
      result.factsOnly += 1;
    }
  }

  const requeue = requeued.filter((id) => !waiting(id));
  const batchIds = [...take, ...requeue].slice(0, limit);
  result.excluded = {
    testChats: selection.testChats,
    notFinished: selection.notFinished,
    upToDate: selection.upToDate,
    waiting: dueIds.filter(waiting).length + requeued.length - requeue.length,
  };
  result.candidates = dueIds.length + requeued.length;
  result.relabels = selection.due.filter((c) => c.relabel).length + requeued.length;
  result.attempted = batchIds.length;
  result.remaining = result.candidates;

  const floor = MIN_CREDIT_USD() + margin;
  let pricedCalls = 0;
  let settled = 0;
  // Over the whole run: chats tried (a label written, or a failure), and of those labelled.
  let tried = 0;
  let worked = 0;
  for (let i = 0; i < batchIds.length; i += BATCH_SIZE) {
    const ids = batchIds.slice(i, i + BATCH_SIZE);
    if (!dryRun) {
      const credit = await creditImpl();
      result.creditUsd = credit;
      // An unreadable balance does not block (the provider's own 402 still applies), as in pipeline.ts.
      if (credit !== null && credit < floor) {
        result.stoppedForCredit = true;
        result.stopReason =
          `OpenRouter credit is $${credit.toFixed(2)}, below the $${MIN_CREDIT_USD()} kept for the customer bot ` +
          `+ $${margin} margin: labelling stopped with ${result.remaining} chats left.`;
        break;
      }
    }
    const loaded = await loadChatFacts(ids, { db, isTest });
    const outcomes = await mapLimit(ids, concurrency, (id) => labelOne(loaded.get(id), ctx));
    let batchTried = 0;
    let batchWorked = 0;
    let batchError: string | null = null;
    let floorHit: CreditFloorError | null = null;
    for (const [index, outcome] of outcomes.entries()) {
      const id = ids[index]!;
      if (!outcome.ok) {
        if (outcome.error instanceof CreditFloorError) {
          floorHit = outcome.error;
          continue;
        }
        batchTried += 1;
        result.failed += 1;
        const error = errorText(outcome.error);
        batchError ??= error;
        if (result.errors.length < 3) result.errors.push(error);
        if (!dryRun) {
          const failure = failures.failed(id, error, now);
          if (failure.firstLongWait) {
            log.warn(`[chat-labels] chat ${id} failed ${failure.failures} times in a row (${error}): from now on it is tried once a day`);
          }
        }
        continue;
      }
      const value = outcome.value;
      if (value.kind === "skipped") {
        settled += 1; // no longer due: gone, or written to again
        continue;
      }
      batchTried += 1;
      batchWorked += 1;
      if (value.kind === "labeled") {
        failures.succeeded(id);
        result.labeled += 1;
        settled += 1;
        if (value.cost !== null) {
          result.costUsd += value.cost;
          result.pricedTokens += value.tokens;
          pricedCalls += 1;
        }
      } else if (value.kind === "otherNoText") {
        result.otherNoText += 1;
        if (!dryRun) {
          failures.succeeded(id);
          settled += 1;
        }
      } else {
        const estimate = result.estimate!;
        estimate.jevCalls += 1;
        estimate.stateTokens += value.tokens;
        estimate.maxStateTokens = Math.max(estimate.maxStateTokens, value.tokens);
        if (value.clipped) estimate.clipped += 1;
      }
    }
    tried += batchTried;
    worked += batchWorked;
    result.remaining = Math.max(0, result.candidates - settled);
    result.avgCostUsd = pricedCalls > 0 ? round6(result.costUsd / pricedCalls) : null;
    opts.onProgress?.({ ...result, errors: [...result.errors] });
    if (floorHit) {
      result.stoppedForCredit = true;
      result.creditUsd = floorHit.remaining;
      result.stopReason = floorHit.message;
      break;
    }
    if (batchWorked === 0 && batchTried >= MIN_TRIED_FOR_ERROR) {
      // Nothing worked in a whole batch (no key, the API down): stop instead of failing chat by
      // chat. When nothing worked in the whole run, the error below says so on its own.
      if (worked > 0) result.stopReason = `every chat of a batch failed (${batchError}): stopped with ${result.remaining} chats left.`;
      break;
    }
  }
  if (worked === 0 && tried >= MIN_TRIED_FOR_ERROR) {
    result.error = `all ${tried} chats tried failed: ${result.errors[0] ?? "unknown error"}`;
  }
  if (result.estimate) {
    result.estimate.totalTokens = result.estimate.stateTokens + result.estimate.jevCalls * result.estimate.questionTokensPerCall;
  }
}
