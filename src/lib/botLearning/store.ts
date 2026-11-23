import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { readSwitch } from "@/lib/bot/switches";
import { prisma } from "@/lib/db";
import { faqOfConflict } from "./core/conflictSource";
import type { ExistingLesson, Lane, LessonConflict, NewLesson } from "./core/decide";
import { parseFaqs } from "./core/faqs";
import { sourceFingerprint } from "./core/fingerprint";
import { MAX_ACTIVE_LESSON_CHARS, lessonChars, type PromptLesson } from "./core/format";
import { SAME_SITTING_WHY, lintLessonText, standsAgainstLesson, type LintProblem } from "./core/lint";
import { PROMPT_VERSION, isCodeRuleConflict, isOwnerInstructionsConflict, shortId } from "./core/prompt";
import { CONFLICT_SOURCES } from "./core/schema";

/**
 * The two tables of the learner: bot_lesson (what the bot learned or was offered to learn) and
 * bot_lesson_scan (one row per examined sitting: the idempotency ledger, and the record of what was
 * not learned and why).
 *
 * Lessons stay rows read by the prompt. They are never written into the FAQs or a product's
 * description: those writers replace a whole array or paragraph with no lock, an undo inside
 * hand-edited prose is unreliable, and where a sentence came from would be lost.
 *
 * Every change of a lesson's status runs in one transaction under the same advisory lock, so two
 * approvals at once (two tabs, the page and Claude, the job and the owner) cannot both fit the last
 * free characters of the budget or both replace the same lesson.
 *
 * This file is read by the reply path (listActiveLessonsForPrompt): it imports nothing but the
 * database, the pure core and the zero-import reader of the environment switches.
 */

export type LessonStatus = "pending" | "active" | "rejected" | "retired";
export type { Lane, LessonConflict };

/** An error scan is retried under the same turnKey this many times; after that its messages count as examined. */
export const MAX_SCAN_ATTEMPTS = 3;

export type LessonRow = {
  id: string;
  status: LessonStatus;
  lane: Lane;
  question: string;
  answer: string;
  sku: string | null;
  kind: string;
  risks: string[];
  conflicts: LessonConflict[];
  scanId: string;
  conversationId: string;
  ownerMessageIds: string[];
  ownerQuote: string;
  customerQuote: string | null;
  botSaid: string | null;
  relation: string;
  confidence: number;
  seenCount: number;
  lastSeenAt: Date;
  edited: boolean;
  decidedBy: string | null;
  decidedAt: Date | null;
  decisionNote: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type LessonErrorCode = "not_found" | "bad_transition" | "invalid_edit" | "lint" | "unknown_sku" | "conflicts" | "over_budget";

/** A review the owner asked for that cannot be done; the message is shown to them as is. */
export class LessonError extends Error {
  constructor(
    public readonly code: LessonErrorCode,
    message: string,
    public readonly details: { problems?: LintProblem[]; conflicts?: LessonConflict[]; budget?: { used: number; max: number } } = {},
  ) {
    super(message);
    this.name = "LessonError";
  }
}

/** The app's Prisma client, or a transaction of it. */
type LessonClient = Pick<typeof prisma, "botLesson" | "botLessonScan" | "product" | "appSetting">;
type StoredLesson = Awaited<ReturnType<LessonClient["botLesson"]["findUniqueOrThrow"]>>;

const collapse = (text: string) => text.replace(/\s+/g, " ").trim();
const asJson = (value: unknown) => value as Prisma.InputJsonValue;
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 300);

function parseConflicts(value: unknown): LessonConflict[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const c = entry as Record<string, unknown>;
    const source = CONFLICT_SOURCES.find((s) => s === c.with);
    if (!source || typeof c.ref !== "string") return [];
    return [
      {
        with: source,
        ref: c.ref,
        why: typeof c.why === "string" ? c.why : "",
        ...(typeof c.faqQuestion === "string" ? { faqQuestion: c.faqQuestion } : {}),
        ...(typeof c.seen === "string" ? { seen: c.seen } : {}),
      },
    ];
  });
}

function toLessonRow(row: StoredLesson): LessonRow {
  return {
    id: row.id,
    status: row.status as LessonStatus,
    lane: row.lane as Lane,
    question: row.question,
    answer: row.answer,
    sku: row.sku,
    kind: row.kind,
    risks: row.risks,
    conflicts: parseConflicts(row.conflicts),
    scanId: row.scanId,
    conversationId: row.conversationId,
    ownerMessageIds: row.ownerMessageIds,
    ownerQuote: row.ownerQuote,
    customerQuote: row.customerQuote,
    botSaid: row.botSaid,
    relation: row.relation,
    confidence: Number(row.confidence),
    seenCount: row.seenCount,
    lastSeenAt: row.lastSeenAt,
    edited: row.edited,
    decidedBy: row.decidedBy,
    decidedAt: row.decidedAt,
    decisionNote: row.decisionNote,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** One transaction under the lessons lock. The lock is taken first, so a loser waits instead of failing. */
function locked<T>(work: (tx: LessonClient) => Promise<T>): Promise<T> {
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('bot-lessons'))`;
      return work(tx);
    },
    // Prisma's 5 s default could abort the second of two reviews while it only waits for the first.
    { timeout: 15_000, maxWait: 10_000 },
  );
}

// ─── What the bot's prompt reads ─────────────────────────────────────────────────────────

const PROMPT_SELECT = { id: true, question: true, answer: true, sku: true, decidedAt: true, createdAt: true } as const;

const globalForLessons = globalThis as unknown as { __tnluBotLessonsReadFailed?: boolean };

/**
 * The active lessons, for buildSystemPrompt. Never throws: any failure (the table missing on a
 * server the migration has not reached, the database busy) yields no lessons, and the bot answers
 * as it did before lessons existed. The failure is logged once per process, not on every reply.
 *
 * BOT_LESSONS=0 takes every lesson out of the prompt without touching a row: the switch for "a
 * lesson is making the bot say something wrong and nobody has found which one yet". It is read like
 * every other switch of the bot (lib/bot/switches.ts): 0, off, false and no, in any case and with
 * spaces, are off. It used to take only the character 0, so `BOT_LESSONS=off` restarted the service
 * and left every lesson in the prompt while the operator believed they were out (SWITCH-2). Nothing
 * else changes the default: unset, empty or a word it does not know leaves the lessons ON, and says
 * so once in the log. The page's banner reads it the same way (dashboard/botLessons.ts lessonsSwitchedOff).
 * TNLU_BOT_LEARNING is another kind of switch (an opt-IN for the job) and is not read here.
 */
export async function listActiveLessonsForPrompt(
  load: () => Promise<PromptLesson[]> = () => prisma.botLesson.findMany({ where: { status: "active" }, select: PROMPT_SELECT }),
): Promise<PromptLesson[]> {
  try {
    if (!readSwitch("BOT_LESSONS", true)) return [];
    return await load();
  } catch (err) {
    if (!globalForLessons.__tnluBotLessonsReadFailed) {
      globalForLessons.__tnluBotLessonsReadFailed = true;
      console.error("[bot-learning] could not read the active lessons; replying without them:", errorText(err));
    }
    return [];
  }
}

// ─── Reading ─────────────────────────────────────────────────────────────────────────────

export type LessonFilter = {
  status?: LessonStatus | readonly LessonStatus[];
  lane?: Lane;
  /** A product's lessons; null for the whole-shop ones. */
  sku?: string | null;
  limit?: number;
};

const LANE_ORDER: Record<string, number> = { ready: 0, needs_ok: 1, blocked: 2 };

/**
 * Lessons for the page and the Claude tools. Waiting cards come first by lane (ready, needs OK,
 * blocked) and then oldest first; active lessons in the order the prompt shows them; the rest
 * newest change first.
 */
export async function listLessons(filter: LessonFilter = {}): Promise<LessonRow[]> {
  const statuses = filter.status === undefined ? undefined : typeof filter.status === "string" ? [filter.status] : [...filter.status];
  const rows = await prisma.botLesson.findMany({
    where: {
      ...(statuses ? { status: { in: statuses } } : {}),
      ...(filter.lane ? { lane: filter.lane } : {}),
      ...(filter.sku !== undefined ? { sku: filter.sku } : {}),
    },
    orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
    take: Math.min(Math.max(1, filter.limit ?? 500), 1_000),
  });
  const rank = (row: LessonRow) => (row.status === "pending" ? 0 : row.status === "active" ? 1 : 2);
  const time = (date: Date | null) => date?.getTime() ?? 0;
  return rows.map(toLessonRow).sort((a, b) => {
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    if (a.status === "pending") return (LANE_ORDER[a.lane] ?? 9) - (LANE_ORDER[b.lane] ?? 9) || time(a.createdAt) - time(b.createdAt) || (a.id < b.id ? -1 : 1);
    if (a.status === "active") return time(a.decidedAt ?? a.createdAt) - time(b.decidedAt ?? b.createdAt) || (a.id < b.id ? -1 : 1);
    return time(b.updatedAt) - time(a.updatedAt) || (a.id < b.id ? -1 : 1);
  });
}

export async function getLesson(id: string): Promise<LessonRow | null> {
  const row = await prisma.botLesson.findUnique({ where: { id } });
  return row ? toLessonRow(row) : null;
}

/** Every lesson, any status, newest first: what a new lesson is compared with (core/decide.ts). */
export async function allLessons(): Promise<ExistingLesson[]> {
  return prisma.botLesson.findMany({
    select: { id: true, status: true, question: true, answer: true, sku: true },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
  });
}

export type PendingLessonCounts = { total: number; ready: number; needsOk: number; blocked: number; oldestCreatedAt: Date | null };

/** The cards waiting for the owner, for the Home To-do row. */
export async function pendingLessonCounts(): Promise<PendingLessonCounts> {
  const rows = await prisma.botLesson.groupBy({ by: ["lane"], where: { status: "pending" }, _count: { _all: true }, _min: { createdAt: true } });
  const count = (lane: Lane) => rows.find((row) => row.lane === lane)?._count._all ?? 0;
  const oldest = rows.flatMap((row) => (row._min.createdAt ? [row._min.createdAt.getTime()] : []));
  return {
    total: rows.reduce((sum, row) => sum + row._count._all, 0),
    ready: count("ready"),
    needsOk: count("needs_ok"),
    blocked: count("blocked"),
    oldestCreatedAt: oldest.length > 0 ? new Date(Math.min(...oldest)) : null,
  };
}

async function activeChars(client: LessonClient, exceptIds: readonly string[] = []): Promise<{ used: number; count: number }> {
  const rows = await client.botLesson.findMany({
    where: { status: "active", ...(exceptIds.length > 0 ? { id: { notIn: [...exceptIds] } } : {}) },
    select: { question: true, answer: true },
  });
  return { used: rows.reduce((sum, row) => sum + lessonChars(row), 0), count: rows.length };
}

/** How much of the prompt's lesson budget the active lessons take. */
export async function lessonBudget(): Promise<{ used: number; max: number; count: number }> {
  const { used, count } = await activeChars(prisma);
  return { used, max: MAX_ACTIVE_LESSON_CHARS, count };
}

/** One line of a scan: what became of some owner lines. Stored in bot_lesson_scan.items. */
export type ScanItem = {
  action: "create" | "repeat" | "known" | "ignore";
  /** create: the lane. repeat: "repeat". known: known_faq | known_product | known_bot. ignore: why (core/decide.ts IgnoreCode). */
  reason: string;
  /** The owner's lines as stored, masked. */
  ownerQuote: string;
  lessonId?: string;
  note?: string;
};

export type ScanItemRow = ScanItem & {
  scanId: string;
  conversationId: string;
  turnAt: Date;
  examinedAt: Date;
};

function parseItems(value: unknown): ScanItem[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const item = entry as Record<string, unknown>;
    if (item.action !== "create" && item.action !== "repeat" && item.action !== "known" && item.action !== "ignore") return [];
    return [
      {
        action: item.action,
        reason: typeof item.reason === "string" ? item.reason : "",
        ownerQuote: typeof item.ownerQuote === "string" ? item.ownerQuote : "",
        ...(typeof item.lessonId === "string" ? { lessonId: item.lessonId } : {}),
        ...(typeof item.note === "string" ? { note: item.note } : {}),
      },
    ];
  });
}

/**
 * What the newest scans decided, newest first, at most `limit` lines: the page's "not learned"
 * list. A sitting that could not be examined shows as one line with reason "error".
 */
export async function recentScanItems(limit = 50): Promise<ScanItemRow[]> {
  const take = Math.min(Math.max(1, Math.floor(limit)), 500);
  const scans = await prisma.botLessonScan.findMany({
    orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
    take,
    select: { id: true, conversationId: true, turnAt: true, updatedAt: true, outcome: true, items: true, errorMessage: true },
  });
  const out: ScanItemRow[] = [];
  for (const scan of scans) {
    const base = { scanId: scan.id, conversationId: scan.conversationId, turnAt: scan.turnAt, examinedAt: scan.updatedAt };
    if (scan.outcome === "error") {
      out.push({ ...base, action: "ignore", reason: "error", ownerQuote: "", ...(scan.errorMessage ? { note: scan.errorMessage } : {}) });
      continue;
    }
    for (const item of parseItems(scan.items)) out.push({ ...base, ...item });
  }
  return out.slice(0, take);
}

// ─── Reviewing ───────────────────────────────────────────────────────────────────────────

export type ReviewArgs = {
  id: string;
  action: "approve" | "reject" | "retire" | "reopen";
  /** Who decided: "owner", "mcp", or "auto" for the job. */
  actor: string;
  /** Approve only: the wording or the product as the owner corrected it. */
  edit?: { question?: string; answer?: string; sku?: string | null };
  /** Approve only: active lessons this one replaces; they are retired in the same transaction. */
  replaceLessonIds?: string[];
  note?: string;
  /**
   * Approve only: go live although the card contradicts an FAQ, a product's facts, the owner's own
   * instructions or a lesson the bot uses, because the owner fixed that source or the model's
   * conflict was not real. Needs a note (MIN_OVERRIDE_NOTE_CHARS) that stays on the card. Never for
   * a rule written in the bot's code (isCodeRuleConflict). The job never passes it: only a person overrides.
   */
  override?: boolean;
  /**
   * Approve only: the lesson as the caller saw it when it decided. An approval that would change the
   * wording, the product or what is replaced is refused when the lesson is no longer that (another
   * tab, or Claude, decided meanwhile): the older wording must not silently replace the newer, and an
   * "approve and retire" must not retire what was kept on purpose since. An approval that changes
   * nothing (the second of two identical clicks) is not looked at.
   */
  expect?: { status: LessonStatus; question: string; answer: string; sku: string | null };
};

/** `changed`: the store wrote the lesson. False when it was already as asked (a double click, two tabs, the page and Claude at once). */
export type ReviewResult = { lesson: LessonRow; budget: { used: number; max: number }; changed: boolean };

/** Why a card was approved over what it contradicts must be written down, in at least this many characters. */
export const MIN_OVERRIDE_NOTE_CHARS = 5;

/** How the note of a card approved over a conflict starts; an in-place edit of that lesson keeps such a note. */
export const OVERRIDE_NOTE_PREFIX = "Approved over ";

/** How the owner's own instructions are named in a refusal and in the record of an override. */
const OWNER_INSTRUCTIONS_NAME = "owner instructions";

const conflictText = (c: LessonConflict) =>
  c.with === "faq" ? `FAQ ${c.ref}` : c.with === "lesson" ? `lesson ${shortId(c.ref)}` : isOwnerInstructionsConflict(c) ? OWNER_INSTRUCTIONS_NAME : `${c.with} ${c.ref}`;

export type ConflictJudgement =
  | { ok: true; /** What the override let through; empty for an approval nothing stood in the way of. */ overridden: LessonConflict[] }
  | { ok: false; code: "conflicts" | "invalid_edit"; message: string; details: LessonError["details"] };

/**
 * Whether a conflict is with a rule written in the bot's code, the one kind no override lets a
 * lesson through. Defined beside the owner's-instructions id it must not catch (core/prompt.ts,
 * which the lessons page can import without loading this file's database client); exported here
 * because this is where the verdict on conflicts lives.
 */
export { isCodeRuleConflict };

/**
 * May a card with these conflicts go live? Pure: the part of an approval that decides about what
 * the card contradicts, so the page, Claude's preview and the store cannot drift apart.
 *
 * An FAQ, a product's facts, the owner's own instructions or a rule always stand in the way; a
 * lesson only while the bot uses it and this approval does not replace it. A card the bot already
 * uses is not judged again: it was let through once, by a replacement or by an override, and its
 * conflicts are the list from when the card was made, not a check of new wording, so re-judging
 * on every edit would make a lesson approved over a conflict impossible to reword. A rule of the
 * code is never let through that way, so it still stops.
 *
 * `override` is the owner's answer to "the source is fixed, or the model was wrong": it lets an
 * FAQ, a product, his own instructions or a lesson through, on a note. His instructions are filed
 * as a rule (the model reports them as one) but he edits them himself, like an FAQ. It never lets
 * a rule written in the code through (isCodeRuleConflict): the learner does not change what the code decides.
 */
export function judgeConflicts(input: {
  conflicts: readonly LessonConflict[];
  /** The lessons among the conflicts that the bot uses now. */
  activeLessonIds: ReadonlySet<string>;
  replaceIds: readonly string[];
  /** The lesson is already in use: this is an edit in place. */
  live: boolean;
  override: boolean;
  note: string | undefined;
}): ConflictJudgement {
  const rules = input.conflicts.filter(isCodeRuleConflict);
  const open = input.conflicts.filter((c) => {
    if (isCodeRuleConflict(c)) return true;
    if (input.live) return false;
    // Anything but a lesson (an FAQ, a product, the owner's instructions) is fixed at its source: no replacement settles it.
    return c.with === "lesson" ? input.activeLessonIds.has(c.ref) && !input.replaceIds.includes(c.ref) : true;
  });
  if (input.override) {
    if (rules.length > 0) {
      return {
        ok: false,
        code: "conflicts",
        message: `A lesson cannot overrule a rule in the bot's code (${rules.map((c) => c.ref).join(", ")}): the learner never changes what the code decides. Reject this card.`,
        details: { conflicts: rules },
      };
    }
    if ((input.note ?? "").trim().length < MIN_OVERRIDE_NOTE_CHARS) {
      return {
        ok: false,
        code: "invalid_edit",
        message: `Approving over a conflict needs a note of at least ${MIN_OVERRIDE_NOTE_CHARS} characters: say what you fixed, or why it is not a real conflict.`,
        details: {},
      };
    }
    return { ok: true, overridden: open };
  }
  if (open.length > 0) {
    // The same words as before an override existed (a lowercase "faq 2"); only the owner's instructions have no id worth printing.
    const name = (c: LessonConflict) => (isOwnerInstructionsConflict(c) ? OWNER_INSTRUCTIONS_NAME : `${c.with} ${c.with === "lesson" ? shortId(c.ref) : c.ref}`);
    return {
      ok: false,
      code: "conflicts",
      message: `It contradicts ${open.map(name).join(", ")}. Fix that first, or replace the other lesson.`,
      details: { conflicts: open },
    };
  }
  return { ok: true, overridden: [] };
}

/**
 * The note a lesson is stored with after an approval: the reason given for an override, written so
 * that the card says what it was let through over; otherwise the plain note. An in-place edit
 * keeps the record of an earlier override unless the owner gives a new note.
 */
function decisionNoteOf(row: StoredLesson, note: string | undefined, overridden: readonly LessonConflict[]): string | null {
  const text = note?.trim() || "";
  if (overridden.length > 0) return `${OVERRIDE_NOTE_PREFIX}${overridden.map(conflictText).join(", ")}: «${collapse(text)}»`;
  if (text) return text;
  return row.status === "active" && row.decisionNote?.startsWith(OVERRIDE_NOTE_PREFIX) ? row.decisionNote : null;
}

async function approve(tx: LessonClient, row: StoredLesson, args: ReviewArgs, now: Date): Promise<StoredLesson> {
  if (row.status !== "pending" && row.status !== "active") {
    throw new LessonError("bad_transition", `A ${row.status} lesson has to be reopened before it can be approved.`);
  }
  const question = args.edit?.question !== undefined ? collapse(args.edit.question) : row.question;
  const answer = args.edit?.answer !== undefined ? collapse(args.edit.answer) : row.answer;
  const sku = args.edit && "sku" in args.edit ? (args.edit.sku?.trim() || null) : row.sku;
  const textChanged = question !== row.question || answer !== row.answer;
  const replaceIds = [...new Set(args.replaceLessonIds ?? [])].filter((id) => id !== row.id);
  // The second of two identical approvals (a double click, two tabs): already done.
  if (row.status === "active" && !textChanged && sku === row.sku && replaceIds.length === 0) return row;
  const seen = args.expect;
  if (seen && (row.status !== seen.status || row.question !== seen.question || row.answer !== seen.answer || row.sku !== seen.sku)) {
    throw new LessonError("bad_transition", "This lesson was changed meanwhile (in another tab, or through Claude). It is shown as it is now: look at it, then decide again.");
  }

  if (!question || !answer) throw new LessonError("invalid_edit", "A lesson needs a question and an answer.");
  // The same lint as at creation: a price, a phone number or a link must not reach every customer.
  const problems = lintLessonText({ question, answer });
  if (problems.length > 0) {
    throw new LessonError("lint", `The text cannot be shown to customers: ${problems.join(", ")}. Edit it and approve again.`, { problems });
  }
  if (sku !== null && !(await tx.product.findUnique({ where: { sku }, select: { id: true } }))) {
    throw new LessonError("unknown_sku", `No product with sku "${sku}".`);
  }

  const replaced = replaceIds.length > 0 ? await tx.botLesson.findMany({ where: { id: { in: replaceIds } }, select: { id: true } }) : [];
  if (replaced.length !== replaceIds.length) throw new LessonError("not_found", "A lesson to replace no longer exists.");

  // What it contradicts must be dealt with first: an FAQ, a product's facts or the owner's own
  // instructions at their source, another lesson by replacing it here, or all of those by an
  // override the owner wrote a reason for. A lesson that is no longer active contradicts nothing.
  // A rule written in the code is never let through.
  const stored = parseConflicts(row.conflicts);
  // The conflicts a card carries are the ones found when it was made, against the lessons that existed then.
  // A waiting card the owner REWORDS (or files under another product) is another claim by now: it is judged
  // again against the lessons in use, by the very question decide() asks, so editing a card into the reverse of
  // a live lesson is no way round the check. So is a card the job activates by itself: nobody looks at that
  // one. (A lesson already in use is not judged again: see judgeConflicts.)
  const found =
    row.status === "pending" && (textChanged || sku !== row.sku || args.actor === "auto")
      ? await standingAgainstLessonsInUse(tx, { answer, sku }, row.id)
      : [];
  const conflicts = [...stored, ...found.filter((hit) => !stored.some((known) => known.with === "lesson" && known.ref === hit.ref))];
  const lessonRefs = conflicts.filter((c) => c.with === "lesson").map((c) => c.ref);
  const activeLessonIds = new Set(
    lessonRefs.length > 0
      ? (await tx.botLesson.findMany({ where: { id: { in: lessonRefs }, status: "active" }, select: { id: true } })).map((l) => l.id)
      : [],
  );
  const verdict = judgeConflicts({
    conflicts,
    activeLessonIds,
    replaceIds,
    live: row.status === "active",
    override: args.override === true,
    note: args.note,
  });
  if (!verdict.ok) throw new LessonError(verdict.code, verdict.message, verdict.details);

  const others = await activeChars(tx, [row.id, ...replaceIds]);
  const used = others.used + lessonChars({ question, answer });
  if (used > MAX_ACTIVE_LESSON_CHARS) {
    throw new LessonError(
      "over_budget",
      `The bot's lessons would total ${used.toLocaleString("en-US")} characters; the limit is ` +
        `${MAX_ACTIVE_LESSON_CHARS.toLocaleString("en-US")}. Every one is sent with every reply: retire a lesson first.`,
      { budget: { used, max: MAX_ACTIVE_LESSON_CHARS } },
    );
  }

  if (replaceIds.length > 0) {
    await tx.botLesson.updateMany({
      where: { id: { in: replaceIds }, status: { in: ["active", "pending"] } },
      data: { status: "retired", decidedBy: args.actor, decidedAt: now, decisionNote: `replaced by ${shortId(row.id)}` },
    });
  }
  // Approved over an FAQ, a product's facts or the owner's instructions: what each says NOW is what
  // the owner has just decided to live with, so the page can tell later that it was edited since.
  const recorded = row.status === "pending" && verdict.overridden.length > 0 ? await withSourcesNow(tx, conflicts, verdict.overridden) : null;
  const saved = await tx.botLesson.update({
    where: { id: row.id },
    data: {
      status: "active",
      question,
      answer,
      sku,
      edited: row.edited || textChanged,
      decidedBy: args.actor,
      // An active lesson that is only reworded keeps its place in the prompt.
      decidedAt: row.status === "active" ? (row.decidedAt ?? now) : now,
      decisionNote: decisionNoteOf(row, args.note, verdict.overridden),
      ...(recorded ? { conflicts: asJson(recorded) } : {}),
    },
  });
  if (row.status === "pending") await noteOnTheOtherSide(tx, row.id, conflicts, replaceIds);
  return saved;
}

/**
 * The lessons the bot uses that an answer stands against (it reverses one, or swaps one word of one), each as the
 * conflict a card carries. core/lint.ts standsAgainstLesson is the question; it is asked of the lessons of the same
 * product, and decide() asks it of every lesson when it makes a card.
 */
async function standingAgainstLessonsInUse(tx: LessonClient, candidate: { answer: string; sku: string | null }, exceptId: string): Promise<LessonConflict[]> {
  const inUse = await tx.botLesson.findMany({ where: { status: "active" }, select: { id: true, answer: true, sku: true } });
  return lessonsStandingAgainst(candidate, inUse, exceptId);
}

/** The pure half of the above, for what predicts it (review_bot_lesson's preview): of these lessons, the ones the answer stands against. */
export function lessonsStandingAgainst(
  candidate: { answer: string; sku: string | null },
  lessons: readonly { id: string; answer: string; sku: string | null }[],
  exceptId?: string,
): LessonConflict[] {
  return lessons.flatMap((other) => {
    if (other.id === exceptId) return [];
    const why = standsAgainstLesson(candidate, other);
    return why === null ? [] : [{ with: "lesson" as const, ref: other.id, why }];
  });
}

/**
 * A card goes live against another lesson, but the conflict was stored on this (newer) card only:
 * the older card, still waiting, or the one this approval just retired and the owner reopens later,
 * would offer a plain Approve and put both contradicting lessons into the prompt. So the lessons this
 * card names, and the ones it replaces, get the same conflict pointing back: their card then reads
 * "contradicts a lesson the bot uses" (approve and retire it, or approve anyway on a note), and the
 * store, the page and Claude's preview judge it with the rules they already have. Written under the
 * lessons lock, in the approval's own transaction. A lesson the bot uses is left as it is (an
 * approval over its conflict kept it on purpose); one that stops being used later settles it.
 */
async function noteOnTheOtherSide(tx: LessonClient, id: string, conflicts: readonly LessonConflict[], replaceIds: readonly string[]): Promise<void> {
  const why = new Map<string, string>();
  for (const c of conflicts) if (c.with === "lesson" && c.ref !== id) why.set(c.ref, c.why);
  for (const other of replaceIds) if (!why.has(other)) why.set(other, "It was replaced by this lesson.");
  if (why.size === 0) return;
  const others = await tx.botLesson.findMany({ where: { id: { in: [...why.keys()] } }, select: { id: true, status: true, conflicts: true } });
  for (const other of others) {
    if (other.status === "active") continue;
    const list = parseConflicts(other.conflicts);
    if (list.some((c) => c.with === "lesson" && c.ref === id)) continue;
    await tx.botLesson.update({ where: { id: other.id }, data: { conflicts: asJson([...list, { with: "lesson", ref: id, why: why.get(other.id) ?? "" }]) } });
  }
}

/**
 * The card's conflicts with a fresh `seen` on each FAQ, product or owner-instructions conflict the
 * approval went over: a fingerprint of what the source says now. A source that is gone (the FAQ was
 * removed or reworded, the product deleted) leaves no fingerprint. Everything else is as it was.
 */
async function withSourcesNow(tx: LessonClient, conflicts: readonly LessonConflict[], overridden: readonly LessonConflict[]): Promise<LessonConflict[]> {
  const over = (c: LessonConflict) => overridden.some((o) => o.with === c.with && o.ref === c.ref);
  const wantsFaqs = conflicts.some((c) => c.with === "faq" && over(c));
  const faqs = wantsFaqs ? parseFaqs((await tx.appSetting.findUnique({ where: { key: "bot_faqs" } }))?.value) : [];
  const wantsPrompt = conflicts.some((c) => isOwnerInstructionsConflict(c) && over(c));
  const prompt = wantsPrompt ? (await tx.appSetting.findUnique({ where: { key: "bot_system_prompt" } }))?.value : undefined;
  const out: LessonConflict[] = [];
  for (const c of conflicts) {
    if (!over(c)) {
      out.push(c);
      continue;
    }
    const rest: LessonConflict = { ...c };
    delete rest.seen;
    let now: string | null = null;
    if (c.with === "faq") {
      const faq = faqOfConflict(c, faqs);
      now = faq ? sourceFingerprint(faq.a) : null;
    } else if (c.with === "product") {
      const product = await tx.product.findUnique({ where: { sku: c.ref }, select: { description: true } });
      now = product ? sourceFingerprint(product.description?.trim() || null) : null;
    } else if (isOwnerInstructionsConflict(c)) {
      now = typeof prompt === "string" && prompt.trim() ? sourceFingerprint(prompt) : null;
    }
    out.push(now === null ? rest : { ...rest, seen: now });
  }
  return out;
}

const MOVES: Record<Exclude<ReviewArgs["action"], "approve">, { from: LessonStatus[]; to: LessonStatus; hint: string }> = {
  reject: { from: ["pending"], to: "rejected", hint: "Only a waiting lesson can be rejected; retire an active one." },
  retire: { from: ["active"], to: "retired", hint: "Only a lesson the bot uses can be retired." },
  reopen: { from: ["rejected", "retired"], to: "pending", hint: "Only a rejected or retired lesson can be reopened." },
};

/**
 * The owner's decision on one lesson, in one transaction under the lessons lock.
 *
 *   approve  pending → active (with the owner's edit, if any). Refused when the text fails the
 *            lint, the product is unknown, something it contradicts is still in force, or the
 *            active lessons would pass MAX_ACTIVE_LESSON_CHARS. `override` lets an FAQ, a product's
 *            facts, the owner's own instructions or a lesson through on a note, never a rule of the
 *            code (isCodeRuleConflict), and never the lint or the budget.
 *            On an active lesson it applies an edit in place.
 *   reject   pending → rejected: the same statement is never offered again (it is only counted).
 *   retire   active → retired: out of the prompt, kept for the record.
 *   reopen   rejected or retired → pending.
 *
 * Asking for the state a lesson is already in changes nothing and is not an error, so a double
 * click or two tabs resolve cleanly. Anything else that cannot be done throws LessonError.
 */
export async function reviewLesson(args: ReviewArgs, now: Date = new Date()): Promise<ReviewResult> {
  return locked(async (tx) => {
    const row = await tx.botLesson.findUnique({ where: { id: args.id } });
    if (!row) throw new LessonError("not_found", "This lesson no longer exists.");
    let saved: StoredLesson;
    if (args.action === "approve") {
      saved = await approve(tx, row, args, now);
    } else {
      const move = MOVES[args.action];
      if (row.status === move.to) saved = row;
      else if (!move.from.includes(row.status as LessonStatus)) throw new LessonError("bad_transition", move.hint);
      else {
        saved = await tx.botLesson.update({
          where: { id: row.id },
          data: { status: move.to, decidedBy: args.actor, decidedAt: now, decisionNote: args.note?.trim() || null },
        });
      }
    }
    return { lesson: toLessonRow(saved), changed: saved !== row, budget: { used: (await activeChars(tx)).used, max: MAX_ACTIVE_LESSON_CHARS } };
  });
}

// ─── What the job writes ─────────────────────────────────────────────────────────────────

/**
 * A "ready" lesson going live without the owner (run.ts, after the generalisation check passed).
 * The same checks as an approval; a lesson that fails one simply stays a waiting card. Never throws
 * for a refusal: `reason` says which.
 */
export async function activateReadyLesson(id: string, note: string, now: Date = new Date()): Promise<{ activated: boolean; reason?: string }> {
  return locked(async (tx) => {
    const row = await tx.botLesson.findUnique({ where: { id } });
    if (!row || row.status !== "pending" || row.lane !== "ready") return { activated: false, reason: "not_ready" };
    try {
      await approve(tx, row, { id, action: "approve", actor: "auto", note }, now);
      return { activated: true };
    } catch (err) {
      if (err instanceof LessonError) return { activated: false, reason: err.code };
      throw err;
    }
  });
}

/** Why a waiting lesson was not applied automatically, for the owner to read on its card. */
export async function noteLesson(id: string, note: string): Promise<void> {
  await prisma.botLesson.updateMany({ where: { id, status: "pending" }, data: { decisionNote: note.slice(0, 500) } });
}

export type ScanLedgerRow = { turnKey: string; ownerMessageIds: string[]; outcome: string; attempts: number; promptVersion: number };

/** The scans of sittings since `since`: which owner messages are examined, which may be retried. */
export async function scanLedger(since: Date): Promise<ScanLedgerRow[]> {
  return prisma.botLessonScan.findMany({
    where: { turnAt: { gte: since } },
    select: { turnKey: true, ownerMessageIds: true, outcome: true, attempts: true, promptVersion: true },
  });
}

/**
 * Whether a scan row settles its messages: examined, or failed as often as it will be tried under the
 * instructions the learner has now. A failure under older instructions (PROMPT_VERSION was raised
 * since, e.g. because the model kept answering outside its lists) is not settled: the sitting gets
 * its three tries again, which is bounded by the daily cap and by the 14 days the job looks back.
 */
export const isSettled = (scan: Pick<ScanLedgerRow, "outcome" | "attempts" | "promptVersion">) =>
  scan.outcome !== "error" || (scan.attempts >= MAX_SCAN_ATTEMPTS && scan.promptVersion >= PROMPT_VERSION);

/** What the learner's model calls cost since `since`, summed from the scan rows. */
export async function spentSince(since: Date): Promise<number> {
  const sum = await prisma.botLessonScan.aggregate({ where: { updatedAt: { gte: since } }, _sum: { costUsd: true } });
  return Number(sum._sum.costUsd ?? 0);
}

export type ScanWrite = {
  turnKey: string;
  conversationId: string;
  ownerMessageIds: string[];
  turnAt: Date;
  outcome: "lesson" | "known" | "ignored";
  items: ScanItem[];
  /**
   * New cards; `item` is the index of the card's line in `items`, which gets the new lesson's id. `opposes`:
   * the places in this list of the cards of the same sitting that say the opposite of this one (core/decide.ts
   * decideSitting). They have no ids yet, so each card is written with a pointer to the others.
   */
  creates: { item: number; lane: Lane; risks: string[]; lesson: NewLesson; opposes?: number[] }[];
  /** Lessons the owner said again: seenCount goes up, nothing else changes. */
  repeats: string[];
  model: string | null;
  costUsd: number | null;
  promptVersion: number;
};

export type SavedScan = { saved: true; scanId: string; lessonIds: string[] } | { saved: false; reason: "already_examined" };

/** isSettled, as the database asks it. */
const settledWhere = { OR: [{ outcome: { not: "error" } }, { attempts: { gte: MAX_SCAN_ATTEMPTS }, promptVersion: { gte: PROMPT_VERSION } }] };

/**
 * One examined sitting: its scan row, its new cards and its repeat counts, all or nothing. A
 * sitting another run examined meanwhile (the same turnKey, or a scan that covers one of its
 * messages) is left alone: nothing is written, and the caller counts nothing.
 */
export async function saveScan(write: ScanWrite): Promise<SavedScan> {
  return locked(async (tx) => {
    const existing = await tx.botLessonScan.findUnique({ where: { turnKey: write.turnKey } });
    if (existing && isSettled(existing)) return { saved: false, reason: "already_examined" };
    const covered = await tx.botLessonScan.findFirst({
      where: { ownerMessageIds: { hasSome: write.ownerMessageIds }, turnKey: { not: write.turnKey }, ...settledWhere },
      select: { id: true },
    });
    if (covered) return { saved: false, reason: "already_examined" };

    const data = {
      conversationId: write.conversationId,
      ownerMessageIds: write.ownerMessageIds,
      turnAt: write.turnAt,
      outcome: write.outcome,
      items: asJson(write.items),
      attempts: (existing?.attempts ?? 0) + 1,
      errorMessage: null,
      model: write.model,
      costUsd: Number(existing?.costUsd ?? 0) + (write.costUsd ?? 0),
      promptVersion: write.promptVersion,
    };
    const scan = existing
      ? await tx.botLessonScan.update({ where: { id: existing.id }, data })
      : await tx.botLessonScan.create({ data: { turnKey: write.turnKey, ...data } });
    // A failed scan of part of this sitting (it was keyed by a later message before an older one arrived).
    await tx.botLessonScan.deleteMany({
      where: { turnKey: { in: write.ownerMessageIds.filter((id) => id !== write.turnKey) }, outcome: "error" },
    });

    const items = write.items.map((item) => ({ ...item }));
    const lessonIds: string[] = [];
    // The ids are chosen here, not by the database, so that two cards of one sitting that say the opposite can
    // point at each other in the very write that creates them. Without the pointers the first approval left the
    // second card a plain Approve, and both opposite lessons went live.
    const ids = write.creates.map(() => randomUUID());
    for (const [index, create] of write.creates.entries()) {
      const { lesson } = create;
      const opposed = [...new Set(create.opposes ?? [])].filter((other) => other !== index && ids[other] !== undefined);
      const conflicts = [...lesson.conflicts, ...opposed.map((other) => ({ with: "lesson" as const, ref: ids[other]!, why: SAME_SITTING_WHY }))];
      const row = await tx.botLesson.create({
        data: {
          id: ids[index]!,
          status: "pending",
          lane: create.lane,
          question: lesson.question,
          answer: lesson.answer,
          sku: lesson.sku,
          kind: lesson.kind,
          risks: create.risks,
          conflicts: conflicts.length > 0 ? asJson(conflicts) : Prisma.DbNull,
          scanId: scan.id,
          conversationId: lesson.conversationId,
          ownerMessageIds: lesson.ownerMessageIds,
          ownerQuote: lesson.ownerQuote,
          customerQuote: lesson.customerQuote,
          botSaid: lesson.botSaid,
          relation: lesson.relation,
          confidence: lesson.confidence,
          lastSeenAt: write.turnAt,
        },
        select: { id: true },
      });
      lessonIds.push(row.id);
      if (items[create.item]) items[create.item]!.lessonId = row.id;
    }
    for (const lessonId of write.repeats) {
      await tx.botLesson.updateMany({ where: { id: lessonId }, data: { seenCount: { increment: 1 } } });
      // A late, older sitting must not move "last said" backwards.
      await tx.botLesson.updateMany({ where: { id: lessonId, lastSeenAt: { lt: write.turnAt } }, data: { lastSeenAt: write.turnAt } });
    }
    if (lessonIds.length > 0) await tx.botLessonScan.update({ where: { id: scan.id }, data: { items: asJson(items) } });
    return { saved: true, scanId: scan.id, lessonIds };
  });
}

export type ScanErrorWrite = Pick<ScanWrite, "turnKey" | "conversationId" | "ownerMessageIds" | "turnAt" | "model" | "costUsd" | "promptVersion"> & {
  errorMessage: string;
};

/**
 * A sitting that could not be examined: one more attempt on its scan row. Returns the attempts so
 * far, or null when a settled scan already covers the sitting (then nothing is written).
 */
export async function saveScanError(write: ScanErrorWrite): Promise<number | null> {
  return locked(async (tx) => {
    const existing = await tx.botLessonScan.findUnique({ where: { turnKey: write.turnKey } });
    if (existing && isSettled(existing)) return null;
    const data = {
      conversationId: write.conversationId,
      ownerMessageIds: write.ownerMessageIds,
      turnAt: write.turnAt,
      outcome: "error",
      // Tries made under older instructions do not count against the new ones (see isSettled).
      attempts: (existing && existing.promptVersion >= write.promptVersion ? existing.attempts : 0) + 1,
      errorMessage: write.errorMessage.slice(0, 500),
      model: write.model,
      costUsd: Number(existing?.costUsd ?? 0) + (write.costUsd ?? 0),
      promptVersion: write.promptVersion,
    };
    if (existing) await tx.botLessonScan.update({ where: { id: existing.id }, data });
    else await tx.botLessonScan.create({ data: { turnKey: write.turnKey, ...data } });
    return data.attempts;
  });
}

/** Adds the cost of a later call about the same sitting (the generalisation check) to its scan row. */
export async function addScanCost(scanId: string, usd: number): Promise<void> {
  if (!(usd > 0)) return;
  await locked(async (tx) => {
    const scan = await tx.botLessonScan.findUnique({ where: { id: scanId }, select: { costUsd: true } });
    if (scan) await tx.botLessonScan.update({ where: { id: scanId }, data: { costUsd: Number(scan.costUsd ?? 0) + usd } });
  });
}
