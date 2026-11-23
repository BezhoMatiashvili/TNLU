import { nameMasker } from "@/lib/chatLabels/transcript";
import { makeIsTestConversation } from "@/lib/dashboard/filters";
import { prisma } from "@/lib/db";
import type { SyncRunStore } from "@/lib/sync/runAll";
import { clip } from "./core/clip";
import { decideSitting, type Decision, type ExistingLesson, type NewLesson } from "./core/decide";
import {
  GENERALISATION_SYSTEM,
  PROMPT_VERSION,
  extractionSystem,
  extractionUser,
  generalisationUser,
  lessonsBlock,
  productNeedles,
  type KnowledgeSnapshot,
} from "./core/prompt";
import { normaliseExtraction } from "./core/normalise";
import { Extraction, Generalisation, passesGeneralisation } from "./core/schema";
import { buildWindow, maskerFor, unseenSessions, type Session, type TurnWindow } from "./core/sessions";
import { classifyConversation, findTemplates, kindByTextAlone, templateKey, type ClassifiedRow, type ClassifyContext, type SourceRow } from "./core/sources";
import { DAILY_CAP_USD, LearningModelError, callStructured, type ModelDeps } from "./model";
import { loadKnowledgeSnapshot } from "./snapshot";
import {
  activateReadyLesson,
  addScanCost,
  allLessons,
  isSettled,
  noteLesson,
  saveScan,
  saveScanError,
  scanLedger,
  spentSince,
  type SavedScan,
  type ScanErrorWrite,
  type ScanItem,
  type ScanLedgerRow,
  type ScanWrite,
} from "./store";
import { autoApplyAllowed, readBotLearningToggle, type BotLearningToggle } from "./toggle";

/**
 * The learner's job: find what the owner typed by hand, ask the model what it teaches, and let code
 * decide what becomes of each answer (core/decide.ts). Run every 15 minutes by scheduler.ts and by
 * hand through scripts/learn-from-owner.ts.
 *
 *   - Only rows the owner really typed are examined (core/sources.ts), in Messenger chats that are
 *     neither website chats nor tests, and never a row from before LEARNING_FLOOR.
 *   - The unit is a sitting (core/sessions.ts): one model call each, oldest first, a few per run.
 *   - bot_lesson_scan is the ledger: a sitting is keyed by its first owner message, and a message a
 *     settled scan covers is never examined again. A sitting whose call failed is tried again on
 *     later runs, three times in all.
 *   - Everything new is a waiting card. A "ready" card goes live by itself only when the owner
 *     switched automatic lessons on AND the reply it was made from is under 3 days old AND a
 *     second call finds it would hold for another customer next month and is filed under the
 *     right product. If that call fails or says no, or the lessons budget is full, the card just waits.
 *   - The model's cost is counted per sitting on its scan row; the run stops when the last 24 hours
 *     reach the daily cap.
 *
 * Every run writes one SyncRun row (syncType "bot_learning"): get_sync_status shows its freshness.
 */

/**
 * Nothing before this is ever examined or shown to the model, whatever --since says. Every bot
 * reply from before the 24 Oct cutover is stored as `page_human` (the reply log was lost with the
 * old server), so before it "the owner typed this" cannot be told from "the old bot said this".
 */
export const LEARNING_FLOOR = new Date("2026-10-25T00:00:00Z");
const DAY_MS = 86_400_000;
/** How far back owner replies are picked up: the backfill when the job is first switched on. */
export const LOOKBACK_MS = 14 * DAY_MS;
/**
 * A card made from an owner reply older than this never goes live by itself: it waits for the owner, with a note.
 * The first run after both switches are on reads 14 days back, oldest first, and the second check sees no date: an
 * answer given two weeks ago (a promotion, a price, "until Friday") would have gone to every customer on the
 * strength of two model calls (R2-LEARN-7). The backfill still makes the cards; the owner reads those.
 */
export const AUTO_APPLY_MAX_AGE_MS = 3 * DAY_MS;
/** What the card says when it was too old to be applied by itself. */
export const TOO_OLD_NOTE = "Not applied automatically: older than 3 days: check it";
/**
 * How far back the Page's texts are counted to find saved replies and preset answers. Reaches
 * before LEARNING_FLOOR on purpose: counting can only take a row OUT of consideration, and the
 * order preset of 26 Oct was otherwise seen in just two chats and read as typed.
 */
export const TEMPLATE_WINDOW_MS = 60 * DAY_MS;
export const BOT_LEARNING_SYNC_TYPE = "bot_learning";
/**
 * A run starts no new sitting after this long. With model.ts's 90 s timeout and one retry, a
 * sitting takes at most a few minutes, which keeps a run under the 20 minutes its SyncRun row
 * counts as in flight (lib/sync/runAll.ts SHORT_RUNNING_GUARD_MS).
 */
export const RUN_DEADLINE_MS = 8 * 60_000;

// ─── What the job reads and writes ───────────────────────────────────────────────────────

export type ChatInfo = { conversationId: string; platform: string; participantName: string | null };
export type OrderDetails = { conversationId: string | null; customerName: string | null; deliveryAddress: string | null };
/** One delivered send of Claude's send_message, from write_action_log. */
export type BroadcastRecord = { messageId: string | null; conversationId: string | null; text: string | null };

/** Everything the job reads and writes, injectable so it is tested without a database or a model. */
export type LearningDb = {
  toggle(): Promise<BotLearningToggle>;
  /** The owner's own test chats (restock_settings.excludeConversationIds). */
  testConversationIds(): Promise<string[]>;
  /** The Page's `page_human` rows since `since`, every chat or only these. */
  pageRowsSince(since: Date, conversationIds?: readonly string[]): Promise<SourceRow[]>;
  chats(conversationIds: readonly string[]): Promise<ChatInfo[]>;
  /** Every message of these chats since `since`. */
  messagesFor(conversationIds: readonly string[], since: Date): Promise<SourceRow[]>;
  /** Which of these message ids the reply log holds (bot_reply_attempt.sentMessageId). */
  botReplyMessageIds(messageIds: readonly string[]): Promise<string[]>;
  broadcastsSince(since: Date): Promise<BroadcastRecord[]>;
  orderDetails(conversationIds: readonly string[]): Promise<OrderDetails[]>;
  scanLedger(since: Date): Promise<ScanLedgerRow[]>;
  lessons(): Promise<ExistingLesson[]>;
  spentSince(since: Date): Promise<number>;
  saveScan(write: ScanWrite): Promise<SavedScan>;
  saveScanError(write: ScanErrorWrite): Promise<number | null>;
  addScanCost(scanId: string, usd: number): Promise<void>;
  activateReadyLesson(id: string, note: string, now: Date): Promise<{ activated: boolean; reason?: string }>;
  noteLesson(id: string, note: string): Promise<void>;
};

const ROW_SELECT = { messageId: true, conversationId: true, senderType: true, messageText: true, createdTime: true } as const;
const ROW_ORDER = [{ createdTime: "asc" as const }, { messageId: "asc" as const }];

/** `in` lists in slices: one query's parameters are counted in 16 bits. */
async function inSlices<T>(ids: readonly string[], size: number, load: (slice: string[]) => Promise<T[]>): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += size) out.push(...(await load(ids.slice(i, i + size))));
  return out;
}

const textAt = (value: unknown, key: string): string | null => {
  const found = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>)[key] : undefined;
  return typeof found === "string" && found !== "" ? found : null;
};

export const prismaLearningDb: LearningDb = {
  toggle: () => readBotLearningToggle(),
  // Imported here, not at the top: it carries the dashboard's loaders, which this job has no other use for.
  testConversationIds: async () => (await (await import("@/lib/dashboard/orders")).loadExclusions()).conversationIds,
  pageRowsSince: (since, conversationIds) =>
    conversationIds
      ? inSlices(conversationIds, 5_000, (slice) =>
          prisma.message.findMany({
            where: { senderType: "page_human", createdTime: { gte: since }, conversationId: { in: slice } },
            select: ROW_SELECT,
            orderBy: ROW_ORDER,
          }),
        )
      : prisma.message.findMany({ where: { senderType: "page_human", createdTime: { gte: since } }, select: ROW_SELECT, orderBy: ROW_ORDER }),
  chats: (conversationIds) =>
    inSlices(conversationIds, 5_000, (slice) =>
      prisma.conversation.findMany({ where: { conversationId: { in: slice } }, select: { conversationId: true, platform: true, participantName: true } }),
    ),
  messagesFor: (conversationIds, since) =>
    inSlices(conversationIds, 500, (slice) =>
      prisma.message.findMany({ where: { conversationId: { in: slice }, createdTime: { gte: since } }, select: ROW_SELECT, orderBy: ROW_ORDER }),
    ),
  // By sentMessageId, whatever the channel: a private reply to a comment has no conversationId on its attempt.
  botReplyMessageIds: async (messageIds) => {
    const rows = await inSlices(messageIds, 1_000, (slice) =>
      prisma.botReplyAttempt.findMany({ where: { sentMessageId: { in: slice } }, select: { sentMessageId: true } }),
    );
    return rows.flatMap((row) => (row.sentMessageId ? [row.sentMessageId] : []));
  },
  broadcastsSince: async (since) => {
    const rows = await prisma.writeActionLog.findMany({
      where: { actionType: "send_message_recipient", status: "success", performedAt: { gte: since } },
      select: { requestedPayload: true, metaResponse: true },
    });
    return rows.map((row) => ({
      messageId: textAt(row.metaResponse, "messageId"),
      conversationId: textAt(row.requestedPayload, "conversationId"),
      text: textAt(row.requestedPayload, "text"),
    }));
  },
  orderDetails: (conversationIds) =>
    inSlices(conversationIds, 500, (slice) =>
      prisma.order.findMany({ where: { conversationId: { in: slice } }, select: { conversationId: true, customerName: true, deliveryAddress: true } }),
    ),
  scanLedger,
  lessons: allLessons,
  spentSince,
  saveScan,
  saveScanError,
  addScanCost,
  activateReadyLesson,
  noteLesson,
};

// ─── The model, as the job calls it ──────────────────────────────────────────────────────

export type ModelAnswer<T> = { data: T; model: string | null; costUsd: number | null };

export type ExtractFn = (input: { system: string; systemTail: string; user: string; window: TurnWindow }) => Promise<ModelAnswer<Extraction>>;
export type GeneraliseFn = (input: { system: string; user: string; lesson: NewLesson }) => Promise<ModelAnswer<Generalisation>>;

/** The extraction call through `deps` (tests give a client whose fetch is a fake): the real thing is `extractVia({})`. */
export function extractVia(deps: ModelDeps, opts: { timeoutMs?: number } = {}): ExtractFn {
  return ({ system, systemTail, user }) =>
    callStructured(
      // The API does not enforce the schema's lists: a value outside one is read as the careful choice (core/normalise.ts), not refused.
      { schema: Extraction, schemaName: "lessons", system, systemTail, user, normalise: normaliseExtraction, ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}) },
      deps,
    );
}
const defaultExtract: ExtractFn = extractVia({});
const defaultGeneralise: GeneraliseFn = ({ system, user }) =>
  callStructured({ schema: Generalisation, schemaName: "generalisation", system, user, maxTokens: 4_000 });

// ─── The run ─────────────────────────────────────────────────────────────────────────────

export type LearnOptions = {
  /** Sittings examined at most. */
  limit: number;
  now?: Date;
  /** Examine owner replies from here on (default: 14 days back). Never before LEARNING_FLOOR. */
  since?: Date;
  /** Only these chats, for the candidates and for the template count alike (the verify script, the eval). */
  conversationIds?: readonly string[];
  /** Nothing is written: no scan, no lesson, no SyncRun. */
  dryRun?: boolean;
  /** No model call: the sittings are listed with what would be sent. Implies nothing is learned. */
  noModel?: boolean;
  /** Overrides the stored switch. Without it a lesson goes live by itself only when both switches are on. */
  autoApply?: boolean;
  db?: LearningDb;
  extractImpl?: ExtractFn;
  generaliseImpl?: GeneraliseFn;
  snapshotImpl?: () => Promise<KnowledgeSnapshot>;
  /** The sync_run bookkeeping (default: lib/sync/runAll.ts prismaSyncRunStore). */
  runs?: Pick<SyncRunStore, "claim" | "finish">;
  dailyCapUsd?: number;
  /** Milliseconds since the run started (default: the wall clock). */
  elapsedMs?: () => number;
  deadlineMs?: number;
  log?: Pick<Console, "warn" | "error">;
};

/** What became of one sitting. */
export type SittingReport = {
  conversationId: string;
  turnKey: string;
  turnAt: Date;
  ownerMessageIds: string[];
  /** The excerpt as it was (or would be) sent. */
  window: TurnWindow;
  /** Empty when no model was asked, or the call failed. */
  decisions: Decision[];
  /** The ids of the cards made, in the order of the "create" decisions. In a dry run: "dry-1", … */
  lessonIds: string[];
  /** Of those, the ones that went live by themselves. */
  activated: string[];
  outcome: "lesson" | "known" | "ignored" | "error" | "listed" | "already_examined";
  error: string | null;
  costUsd: number;
};

export type RunResult = {
  dryRun: boolean;
  /** Set when the run did nothing because another one is in flight: when that one started. */
  busySince: Date | null;
  syncRunId: string | null;
  /** Sittings ready when the run started. */
  candidates: number;
  /** Sittings whose last owner line is younger than 20 minutes. */
  waiting: number;
  examined: number;
  /** New cards. */
  lessons: number;
  /** Of those, gone live without the owner. */
  activated: number;
  repeats: number;
  known: number;
  ignored: number;
  /** Sittings whose call failed (they are tried again on a later run). */
  failed: number;
  costUsd: number;
  /** The learner's spend in the 24 hours before the run. */
  spentBeforeUsd: number;
  stoppedForBudget: boolean;
  stopReason: string | null;
  /** Ready sittings left for the next run. */
  remaining: number;
  /** Set when the run itself failed: an exception, or the model unreachable. */
  error: string | null;
  sittings: SittingReport[];
};

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 300);
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
const isSystemic = (err: unknown) =>
  err instanceof LearningModelError ? err.systemic : typeof err === "object" && err !== null && (err as { systemic?: unknown }).systemic === true;
const costOf = (err: unknown) => (err instanceof LearningModelError ? err.costUsd : 0);

/** Why a run in which no sitting could be examined at all says so, or null. */
function allFailed(result: RunResult): string | null {
  if (result.failed === 0 || result.examined > 0) return null;
  const first = result.sittings.find((sitting) => sitting.outcome === "error")?.error;
  return `none of the ${result.failed} sitting${result.failed === 1 ? "" : "s"} could be examined${first ? ` (the first: ${first})` : ""}`;
}

function emptyResult(dryRun: boolean): RunResult {
  return {
    dryRun,
    busySince: null,
    syncRunId: null,
    candidates: 0,
    waiting: 0,
    examined: 0,
    lessons: 0,
    activated: 0,
    repeats: 0,
    known: 0,
    ignored: 0,
    failed: 0,
    costUsd: 0,
    spentBeforeUsd: 0,
    stoppedForBudget: false,
    stopReason: null,
    remaining: 0,
    error: null,
    sittings: [],
  };
}

/** A run's counts as its SyncRun rawLog. `usd` is what the spend-per-day query of the rollout notes reads. */
export function runLogOf(result: RunResult): Record<string, unknown> {
  return {
    sittings: result.examined,
    lessons: result.lessons,
    activated: result.activated,
    repeats: result.repeats,
    known: result.known,
    ignored: result.ignored,
    failed: result.failed,
    waiting: result.waiting,
    remaining: result.remaining,
    usd: round6(result.costUsd),
    stoppedForBudget: result.stoppedForBudget,
  };
}

async function defaultRuns(): Promise<Pick<SyncRunStore, "claim" | "finish" | "closeInterrupted">> {
  // Imported when a real run needs it: runAll.ts carries every Meta sync and the bot's reply path.
  return (await import("@/lib/sync/runAll")).prismaSyncRunStore;
}

/** Closes the bot_learning rows a previous server process left "running"; resolves to how many. */
export async function closeInterruptedLearningRuns(bootedAt: Date, now: Date = new Date()): Promise<number> {
  return (await defaultRuns()).closeInterrupted([BOT_LEARNING_SYNC_TYPE], bootedAt, now);
}

type Sitting = { session: Session; rows: ClassifiedRow[]; mask: (text: string) => string };

/** The sittings to examine, oldest first, and how many are still too fresh. No model, no write. */
async function collect(db: LearningDb, opts: LearnOptions, now: Date, since: Date): Promise<{ ready: Sitting[]; waiting: number }> {
  const scope = opts.conversationIds;
  // Nothing stamped after `now` exists yet: a run with the clock pinned (the eval) sees the chats as they were then.
  const notLater = (row: SourceRow) => row.createdTime.getTime() <= now.getTime();
  const pageRows = (await db.pageRowsSince(new Date(now.getTime() - TEMPLATE_WINDOW_MS), scope)).filter(notLater);
  const recent = pageRows.filter((row) => row.createdTime.getTime() >= since.getTime());
  if (recent.length === 0) return { ready: [], waiting: 0 };

  const [chats, testIds, ledger, broadcasts, loggedReplies] = await Promise.all([
    db.chats([...new Set(pageRows.map((row) => row.conversationId))]),
    db.testConversationIds(),
    // A sitting's rows span a few hours at most: two days before `since` covers every scan that could hold one.
    db.scanLedger(new Date(since.getTime() - 2 * DAY_MS)),
    db.broadcastsSince(new Date(LEARNING_FLOOR.getTime() - DAY_MS)),
    db.botReplyMessageIds(recent.map((row) => row.messageId)),
  ]);
  const chatById = new Map(chats.map((chat) => [chat.conversationId, chat]));
  const nameMasks = new Map<string, (text: string) => string>();
  const nameMaskFor = (conversationId: string) => {
    let mask = nameMasks.get(conversationId);
    if (!mask) nameMasks.set(conversationId, (mask = nameMasker([chatById.get(conversationId)?.participantName])));
    return mask;
  };
  const templates = findTemplates(pageRows, nameMaskFor);
  const consumed = new Set(ledger.filter(isSettled).flatMap((scan) => scan.ownerMessageIds));
  const broadcastIds = new Set(broadcasts.flatMap((b) => (b.messageId ? [b.messageId] : [])));
  const broadcastTexts = new Map<string, Set<string>>();
  for (const b of broadcasts) {
    if (!b.conversationId || !b.text) continue;
    const texts = broadcastTexts.get(b.conversationId) ?? new Set<string>();
    texts.add(templateKey(b.text, nameMaskFor(b.conversationId)));
    broadcastTexts.set(b.conversationId, texts);
  }
  const isTest = makeIsTestConversation(testIds);
  // Messenger only. "web:" chats are the website widget's (their replies are logged differently),
  // and 38 of them were tests holding wrong facts when the dry run was made.
  const eligible = (conversationId: string) => {
    const chat = chatById.get(conversationId);
    return chat !== undefined && chat.platform !== "website" && !conversationId.startsWith("web:") && !isTest(conversationId);
  };
  const contextFor = (conversationId: string, botReplyIds: ReadonlySet<string>): ClassifyContext => ({
    participantName: chatById.get(conversationId)?.participantName ?? null,
    botReplyIds,
    broadcastIds,
    broadcastTexts: broadcastTexts.get(conversationId),
    templates,
    maskName: nameMaskFor(conversationId),
  });

  // The first look: a chat is loaded only when a new Page row of it could be the owner's. Most
  // chats hold nothing but Meta's notice and the ad greeting, which their text alone settles.
  const firstLook = new Set(loggedReplies);
  const chatIds = [
    ...new Set(
      recent
        .filter((row) => eligible(row.conversationId) && !consumed.has(row.messageId) && kindByTextAlone(row, contextFor(row.conversationId, firstLook)) === null)
        .map((row) => row.conversationId),
    ),
  ];
  if (chatIds.length === 0) return { ready: [], waiting: 0 };

  const [laterToo, orders] = await Promise.all([db.messagesFor(chatIds, LEARNING_FLOOR), db.orderDetails(chatIds)]);
  const messages = laterToo.filter(notLater);
  const botReplyIds = new Set(await db.botReplyMessageIds(messages.filter((row) => row.senderType !== "customer").map((row) => row.messageId)));
  const rowsByChat = new Map<string, SourceRow[]>();
  for (const row of messages) {
    const list = rowsByChat.get(row.conversationId);
    if (list) list.push(row);
    else rowsByChat.set(row.conversationId, [row]);
  }

  const ready: Sitting[] = [];
  let waiting = 0;
  for (const conversationId of chatIds) {
    const classified = classifyConversation(rowsByChat.get(conversationId) ?? [], contextFor(conversationId, botReplyIds));
    const sessions = unseenSessions(classified, consumed, now, { since });
    if (sessions.length === 0) continue;
    const own = orders.filter((order) => order.conversationId === conversationId);
    const mask = maskerFor({
      names: [chatById.get(conversationId)?.participantName, ...own.map((order) => order.customerName)],
      addresses: own.map((order) => order.deliveryAddress),
    });
    for (const session of sessions) {
      if (session.ready) ready.push({ session, rows: classified, mask });
      else waiting += 1;
    }
  }
  ready.sort(
    (a, b) =>
      a.session.firstAt.getTime() - b.session.firstAt.getTime() ||
      (a.session.turnKey < b.session.turnKey ? -1 : a.session.turnKey > b.session.turnKey ? 1 : 0),
  );
  return { ready, waiting };
}

/** A decision as one line of the scan row. */
function itemOf(decision: Decision): ScanItem {
  if (decision.action === "create") return { action: "create", reason: decision.lane, ownerQuote: decision.lesson.ownerQuote };
  if (decision.action === "repeat") return { action: "repeat", reason: "repeat", ownerQuote: decision.ownerQuote, lessonId: decision.lessonId };
  if (decision.action === "known") {
    // An FAQ is named by its question as well as its number: the number drifts when Settings removes an earlier FAQ.
    const note = decision.ref && decision.refText ? `${decision.ref} «${clip(decision.refText.replace(/\s+/g, " ").trim(), 80)}»` : decision.ref;
    return { action: "known", reason: `known_${decision.where}`, ownerQuote: decision.ownerQuote, ...(note ? { note } : {}) };
  }
  return { action: "ignore", reason: decision.reason, ownerQuote: decision.ownerQuote, ...(decision.detail ? { note: decision.detail } : {}) };
}

function outcomeOf(decisions: readonly Decision[]): "lesson" | "known" | "ignored" {
  if (decisions.some((decision) => decision.action === "create")) return "lesson";
  return decisions.some((decision) => decision.action === "repeat" || decision.action === "known") ? "known" : "ignored";
}

/** Finds new owner replies and turns them into cards. See the file comment. */
export async function learnFromOwnerReplies(opts: LearnOptions): Promise<RunResult> {
  const now = opts.now ?? new Date();
  const dryRun = opts.dryRun === true || opts.noModel === true;
  const result = emptyResult(dryRun);
  const runs = dryRun ? null : (opts.runs ?? (await defaultRuns()));

  if (runs) {
    const claim = await runs.claim(BOT_LEARNING_SYNC_TYPE, undefined, now);
    if ("runningSince" in claim) {
      result.busySince = claim.runningSince;
      result.stopReason = `another learning run is in progress (started ${claim.runningSince.toISOString()})`;
      return result;
    }
    result.syncRunId = claim.id;
  }

  let thrown: unknown = null;
  try {
    await examine(opts, now, result);
  } catch (err) {
    thrown = err;
    result.error = errorText(err);
  } finally {
    result.costUsd = round6(result.costUsd);
    if (runs && result.syncRunId) {
      await runs
        .finish(
          result.syncRunId,
          {
            status: result.error ? "error" : "success",
            recordsSynced: result.lessons,
            // A run stopped early (the cap, the clock) is a success that says why. So is one in which every
            // sitting failed: with nothing here, get_sync_status shows it as healthy with no records.
            ...(result.error || result.stopReason || allFailed(result) ? { errorMessage: (result.error ?? result.stopReason ?? allFailed(result))! } : {}),
            rawLog: runLogOf(result),
          },
          new Date(),
        )
        .catch((err) => (opts.log ?? console).error("[bot-learning] could not close the sync run:", errorText(err)));
    }
  }
  if (thrown !== null) throw thrown;
  return result;
}

async function examine(opts: LearnOptions, now: Date, result: RunResult): Promise<void> {
  const db = opts.db ?? prismaLearningDb;
  const log = opts.log ?? console;
  const write = !result.dryRun;
  const limit = Math.max(0, Math.floor(opts.limit));
  const floor = Math.max(LEARNING_FLOOR.getTime(), (opts.since ?? new Date(now.getTime() - LOOKBACK_MS)).getTime());
  const since = new Date(floor);
  const cap = opts.dailyCapUsd ?? DAILY_CAP_USD();
  const startedAt = Date.now();
  const elapsedMs = opts.elapsedMs ?? (() => Date.now() - startedAt);
  const deadlineMs = opts.deadlineMs ?? RUN_DEADLINE_MS;

  const { ready, waiting } = await collect(db, opts, now, since);
  result.candidates = ready.length;
  result.waiting = waiting;
  result.remaining = ready.length;
  const taken = ready.slice(0, limit);
  if (taken.length === 0) return;

  const snapshot = await (opts.snapshotImpl ?? loadKnowledgeSnapshot)();
  const needles = productNeedles(snapshot.products);
  const windowOf = (sitting: Sitting) => buildWindow(sitting.rows, sitting.session, { mask: sitting.mask, products: needles });
  const report = (sitting: Sitting, window: TurnWindow): SittingReport => ({
    conversationId: sitting.session.conversationId,
    turnKey: sitting.session.turnKey,
    turnAt: sitting.session.firstAt,
    ownerMessageIds: sitting.session.ownerMessageIds,
    window,
    decisions: [],
    lessonIds: [],
    activated: [],
    outcome: "listed",
    error: null,
    costUsd: 0,
  });

  if (opts.noModel) {
    result.sittings = taken.map((sitting) => report(sitting, windowOf(sitting)));
    return;
  }

  // A dry run reads the spend too, so it stops where a real run would.
  result.spentBeforeUsd = round6(await db.spentSince(new Date(now.getTime() - DAY_MS)));
  const toggle = opts.autoApply === undefined ? await db.toggle() : null;
  const autoApply = write && (opts.autoApply ?? autoApplyAllowed(toggle!));
  const extract = opts.extractImpl ?? defaultExtract;
  const generalise = opts.generaliseImpl ?? defaultGeneralise;
  const system = extractionSystem(snapshot);
  const lessons = [...(await db.lessons())];
  let dryIds = 0;

  for (const sitting of taken) {
    if (elapsedMs() > deadlineMs) {
      result.stopReason = `stopped after ${Math.round(deadlineMs / 60_000)} minutes with ${result.remaining} sittings left`;
      break;
    }
    if (result.spentBeforeUsd + result.costUsd >= cap) {
      result.stoppedForBudget = true;
      result.stopReason = `the learner spent $${(result.spentBeforeUsd + result.costUsd).toFixed(2)} in 24 hours, at its $${cap} cap: ${result.remaining} sittings wait`;
      break;
    }
    const { session } = sitting;
    const window = windowOf(sitting);
    const entry = report(sitting, window);
    result.sittings.push(entry);
    const head = {
      turnKey: session.turnKey,
      conversationId: session.conversationId,
      ownerMessageIds: session.ownerMessageIds,
      turnAt: session.firstAt,
      promptVersion: PROMPT_VERSION,
    };

    let answer: ModelAnswer<Extraction>;
    try {
      answer = await extract({ system, systemTail: lessonsBlock(lessons), user: extractionUser(window), window });
    } catch (err) {
      entry.costUsd = costOf(err);
      result.costUsd += entry.costUsd;
      entry.outcome = "error";
      entry.error = errorText(err);
      if (isSystemic(err)) {
        // The model cannot be reached at all: stop, and leave the sitting untried.
        result.error = entry.error;
        result.sittings.pop();
        break;
      }
      result.failed += 1;
      if (write) {
        const attempts = await db.saveScanError({ ...head, model: null, costUsd: entry.costUsd, errorMessage: entry.error });
        if (attempts !== null) log.warn(`[bot-learning] sitting ${session.turnKey} failed (try ${attempts}): ${entry.error}`);
      }
      continue;
    }
    entry.costUsd = answer.costUsd ?? 0;
    result.costUsd += entry.costUsd;

    type Create = Extract<Decision, { action: "create" }>;
    let decisions!: Decision[];
    let creates!: { item: number; lane: Create["lane"]; risks: Create["risks"]; lesson: NewLesson; opposes?: number[] }[];
    let repeats!: string[];
    let scanId: string | null = null;
    try {
      decisions = decideSitting(answer.data, { window, snapshot, lessons });
      entry.decisions = decisions;
      entry.outcome = outcomeOf(decisions);
      const items = decisions.map(itemOf);
      creates = decisions.flatMap((decision, item) =>
        decision.action === "create"
          ? [{ item, lane: decision.lane, risks: decision.risks, lesson: decision.lesson, ...(decision.opposes?.length ? { opposes: decision.opposes } : {}) }]
          : [],
      );
      repeats = decisions.flatMap((decision) => (decision.action === "repeat" ? [decision.lessonId] : []));

      if (write) {
        const saved = await db.saveScan({ ...head, outcome: entry.outcome, items, creates, repeats, model: answer.model, costUsd: answer.costUsd });
        if (!saved.saved) {
          // Another run examined it while the model was answering: its cards stand, ours are dropped.
          entry.outcome = "already_examined";
          continue;
        }
        scanId = saved.scanId;
        entry.lessonIds = saved.lessonIds;
      } else {
        entry.lessonIds = creates.map(() => `dry-${++dryIds}`);
      }
    } catch (err) {
      // The call was paid for but its answer could not be used or stored (a text Postgres refuses, a
      // slip in the gate). One counted try of the sitting, with its cost, like any other failure of
      // the sitting: never an exception that leaves it untried and unpriced for the next run, which
      // would then pay for the same answer again every 15 minutes with the cap none the wiser.
      entry.decisions = [];
      entry.outcome = "error";
      entry.error = errorText(err);
      result.failed += 1;
      if (write) {
        const attempts = await db.saveScanError({ ...head, model: answer.model, costUsd: entry.costUsd, errorMessage: entry.error });
        if (attempts !== null) log.warn(`[bot-learning] sitting ${session.turnKey} failed after the call (try ${attempts}): ${entry.error}`);
      }
      continue;
    }

    result.examined += 1;
    result.remaining = Math.max(0, result.remaining - 1);
    result.lessons += creates.length;
    result.repeats += repeats.length;
    result.known += decisions.filter((decision) => decision.action === "known").length;
    result.ignored += decisions.filter((decision) => decision.action === "ignore").length;
    // Later sittings of this run are compared with the cards this one made.
    creates.forEach((create, index) => {
      const { question, answer: text, sku } = create.lesson;
      lessons.unshift({ id: entry.lessonIds[index]!, status: "pending", question, answer: text, sku });
    });

    if (!autoApply || !scanId) continue;
    for (const [index, create] of creates.entries()) {
      if (create.lane !== "ready") continue;
      const lessonId = entry.lessonIds[index]!;
      // How old the owner's newest cited line is: the first run after the switch-on reads 14 days of them.
      const cited = sitting.rows.filter((row) => create.lesson.ownerMessageIds.includes(row.messageId)).map((row) => row.createdTime.getTime());
      const newest = cited.length > 0 ? Math.max(...cited) : session.lastAt.getTime();
      if (now.getTime() - newest > AUTO_APPLY_MAX_AGE_MS) {
        // No second check either: it could not be applied, and it costs.
        await db.noteLesson(lessonId, TOO_OLD_NOTE).catch((err) => log.warn(`[bot-learning] could not note lesson ${lessonId}: ${errorText(err)}`));
        continue;
      }
      // The owner's lines alone, no customer text: the question is whether HIS words carry the answer.
      const user = generalisationUser({
        question: create.lesson.question,
        answer: create.lesson.answer,
        sku: create.lesson.sku,
        ownerLines: window.lines.filter((line) => line.target && line.messageId !== null && create.lesson.ownerMessageIds.includes(line.messageId)).map((line) => line.text),
        snapshot,
      });
      try {
        const verdict = await generalise({ system: GENERALISATION_SYSTEM, user, lesson: create.lesson });
        const cost = verdict.costUsd ?? 0;
        entry.costUsd += cost;
        result.costUsd += cost;
        await db.addScanCost(scanId, cost);
        if (!passesGeneralisation(verdict.data)) {
          await db.noteLesson(lessonId, `Not applied automatically: ${verdict.data.note || "the second check did not pass"}`);
          continue;
        }
        const applied = await db.activateReadyLesson(lessonId, "Applied automatically: nothing risky found, and the second check passed.", now);
        if (applied.activated) {
          entry.activated.push(lessonId);
          result.activated += 1;
          const live = lessons.find((lesson) => lesson.id === lessonId);
          if (live) live.status = "active";
        } else {
          await db.noteLesson(lessonId, `Not applied automatically: ${applied.reason ?? "refused"}`);
        }
      } catch (err) {
        // The card exists and waits for the owner; only the shortcut failed.
        const cost = costOf(err);
        entry.costUsd += cost;
        result.costUsd += cost;
        await db.addScanCost(scanId, cost).catch(() => undefined);
        await db.noteLesson(lessonId, `Not applied automatically: the second check failed (${errorText(err)})`).catch(() => undefined);
        log.warn(`[bot-learning] generalisation check failed for lesson ${lessonId}: ${errorText(err)}`);
        if (isSystemic(err)) {
          result.error = errorText(err);
          return;
        }
      }
    }
  }
}
