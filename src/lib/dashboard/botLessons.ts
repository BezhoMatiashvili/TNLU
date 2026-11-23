import { cache } from "react";
import { readSwitch } from "@/lib/bot/switches";
import { faqOfConflict } from "@/lib/botLearning/core/conflictSource";
import { sourceFingerprint } from "@/lib/botLearning/core/fingerprint";
import { formatGeneralLessons, lessonChars, lessonLinesBySku } from "@/lib/botLearning/core/format";
import { MAX_ANSWER_CHARS, MAX_QUESTION_CHARS, lintLessonText, type LintProblem } from "@/lib/botLearning/core/lint";
import { isCodeRuleConflict, isOwnerInstructionsConflict, type KnowledgeSnapshot } from "@/lib/botLearning/core/prompt";
import {
  CONFLICT_SOURCE_LABEL,
  LESSON_KIND_LABEL,
  LESSON_LANE_HINT,
  LESSON_LANE_LABEL,
  LESSON_RELATION_LABEL,
  LESSON_STATUS_LABEL,
  NOT_LEARNED_LABEL,
  OWNER_INSTRUCTIONS_SOURCE_LABEL,
  REVIEW_ERROR_LABEL,
  RISK_LABEL,
  budgetLine,
  labelOf,
} from "@/lib/botLearning/labels";
import type { Lane, LessonConflict, LessonRow, LessonStatus, ScanItemRow } from "@/lib/botLearning/store";
import type { BotLearningToggle } from "@/lib/botLearning/toggle";
import { formatTbilisiDay } from "./chatLabels";
import { formatTime } from "./format";

/**
 * The owner's side of bot learning (src/lib/botLearning): what the /lessons page, the Home To-do
 * row and the Claude tools (mcp-server/src/botLessonTools.ts) show of a lesson. One view model for
 * all three, so "why does this card wait" reads the same in the browser and in a chat with Claude.
 *
 * Everything the owner reads is worded here, on the server, and handed over as plain strings: the
 * page's client components import nothing from the learner (core/lint.ts builds look-behind
 * regular expressions when it loads, which an iPhone older than iOS 16.4 cannot parse).
 *
 * What a card may do mirrors store.ts reviewLesson, which stays the judge: it re-checks every rule
 * under its lock when the owner acts, and its refusal is shown as it is. This file only keeps a
 * button from being offered when the answer is already known to be no.
 *
 * Pure except the cache()d loaders at the bottom, which reach the database through dynamic imports
 * (the orders.ts pattern).
 */

export const LESSONS_HREF = "/lessons";
/** Where the FAQs and the owner's own prompt are edited. The Chatbot card there has no anchor. */
const SETTINGS_HREF = "/settings";
const WHOLE_SHOP = "The whole shop";

/** The shortest note an approval over a conflict needs (store.ts MIN_OVERRIDE_NOTE_CHARS; the test holds the two together). */
export const OVERRIDE_NOTE_MIN_CHARS = 5;
const OVERRIDE: OverrideView = {
  // Not "(I fixed the source)": that asserts a fix nothing verifies, and is false when the model's conflict was not real.
  label: "Approve anyway",
  prompt: "What did you fix, or why is it not a real conflict?",
  minNoteChars: OVERRIDE_NOTE_MIN_CHARS,
};

// ─── To-do ───────────────────────────────────────────────────────────────────────────────

/** What Home's To-do needs: how many cards wait for the owner, and since when the oldest has. */
export type PendingLessons = { count: number; oldestAt: Date | null };

// ─── One lesson as a card ────────────────────────────────────────────────────────────────

/** A catalog row as far as a lesson needs it: its name, and where the owner edits its facts. */
export type LessonProductInfo = {
  id: string;
  sku: string;
  name: string;
  nameKa: string | null;
  isBundle: boolean;
  isActive: boolean;
  archived: boolean;
};

/** What the bot knows today, to show next to a card what it contradicts. */
export type LessonKnowledge = {
  faqs: KnowledgeSnapshot["faqs"];
  rules: KnowledgeSnapshot["rules"];
  /** sku → the facts the bot has for that product (its description). */
  factsBySku: ReadonlyMap<string, string>;
  /**
   * sourceFingerprint of the owner's own instructions (never their text: it runs to pages), null when
   * he has none. Left out when it could not be read: then no lesson is said to be out of date because of them.
   */
  instructionsSeen?: string | null;
};

export type ConflictView = {
  key: string;
  /**
   * What kind of source it is, as the learner filed it. A "rule" is also the owner's own
   * instructions, which can be approved over: only the learner's isCodeRuleConflict says which.
   */
  with: LessonConflict["with"];
  /** "FAQ 2", "Product facts: …", "Your own instructions to the bot in Settings", "A rule in the bot's code", "Another lesson (the bot uses it)". */
  source: string;
  /**
   * How a sentence names the source when `source` alone would leave the owner counting: an FAQ the card
   * stored the question of is "FAQ 3 «the question»", because Settings numbers nothing and its entries are
   * found by their question. Absent where `source` already says it all (a card an older build stored has
   * no question to show).
   */
  named?: string;
  /** What that source says today; null when it is gone or is not shown. */
  says: string | null;
  /** Why the two disagree, as the model put it (English). */
  why: string;
  /** What the owner can do about it. */
  fix: string;
  link: { href: string; label: string } | null;
  /** An active lesson that approving this card retires in the same step. */
  replaceLessonId: string | null;
  /** It no longer stands in the way of approving (the other lesson is not in use). */
  settled: boolean;
  /**
   * What the owner should read that is not something to do: what the bot follows while the source and
   * the lesson differ (a lesson in use), or that the source was edited since (a waiting card, a lesson
   * in use). Null when there is nothing to add.
   */
  notice: string | null;
  /** A lesson in use whose source was edited after the owner approved it over that source: what to check. Null otherwise. */
  staleText: string | null;
};

/** Approving a card over what it contradicts: the button, and what the page asks before sending it. */
export type OverrideView = {
  /** The button. */
  label: string;
  /** What the note is asked for. */
  prompt: string;
  /** The store refuses a shorter note (store.ts MIN_OVERRIDE_NOTE_CHARS). */
  minNoteChars: number;
};

export type ApproveView = {
  allowed: boolean;
  label: string;
  /** Sent with the approval: the active lessons this card contradicts. */
  replaceLessonIds: string[];
  /** Why Approve is not offered as the card stands; null when it is. */
  blockedBy: string | null;
  /**
   * "Approve anyway", offered on a card held back by an FAQ, a product's facts, the owner's own
   * instructions or a lesson, none by a rule in the code, and with nothing else in the way. It keeps
   * every lesson in use: a replacement is Approve's.
   */
  anyway: OverrideView | null;
};

export type LessonCardView = {
  id: string;
  status: LessonStatus;
  statusText: string;
  lane: Lane;
  laneText: string;
  kindText: string;
  /** Georgian, as the bot would use it. */
  question: string;
  answer: string;
  sku: string | null;
  productName: string;
  productHref: string | null;
  /** The customer's own line; null when the model pointed at none. */
  customerQuote: string | null;
  /** The owner's own words, copied from the chat. */
  ownerQuote: string;
  botSaid: string | null;
  relationText: string;
  seenCount: number;
  /** "You said this 3 times, last on 2 Nov 2026". */
  saidText: string;
  /** Why it waits, in words. */
  risks: string[];
  conflicts: ConflictView[];
  /** What is wrong with the wording itself, in words: it must be edited before the bot may use it. */
  textProblems: string[];
  /** The job's or the owner's note on the card. */
  note: string | null;
  /**
   * A lesson in use that went live over an FAQ, a product's facts or his instructions, and that source
   * was edited since: it may be out of date, and where they differ the bot follows the source. Null for
   * every other card, and for a lesson whose source was never fingerprinted (it cannot be checked).
   */
  staleNote: string | null;
  /** "Approved by you on 6 Nov 2026"; null for a card nobody has decided on. */
  decidedText: string | null;
  edited: boolean;
  conversationId: string;
  conversationHref: string;
  /** What it takes of the lessons budget. */
  chars: number;
  /** Exactly what the bot's prompt holds for it (active) or would hold; null when the wording keeps it out. */
  promptLine: string | null;
  /** Where in the prompt that line sits. */
  promptPlace: string;
  approve: ApproveView;
  /**
   * Set while an FAQ, a product's facts or the owner's own instructions hold the card back and no
   * rule of the code does: it can only be approved anyway, so saving an edit of it must carry the note too.
   */
  needsOverride: OverrideView | null;
  canEdit: boolean;
  canReject: boolean;
  canRetire: boolean;
  canReopen: boolean;
};

const TEXT_PROBLEM: Record<LintProblem, string> = {
  empty: "The question or the answer is empty",
  // The owner who deleted only the currency word turned „220 ლარად“ into „220-ად“, and that went live as a price no order carries.
  price: "It has an amount: delete the number itself, not only the currency word",
  phone: "It has a phone number",
  bank_account: "It has a bank account number",
  link: "It has a link",
  masked_token: "It has a placeholder in [brackets]",
  latin_word: "It has a word in Latin letters that is not a product term",
  not_georgian: "It is not written in Georgian",
  foreign_script: "It has letters of another alphabet: only Georgian, and product terms in Latin letters, are allowed",
  label_shape: "It has a label like “A:” or “Q:” in it",
  question_too_long: `The question is longer than ${MAX_QUESTION_CHARS} characters`,
  answer_too_long: `The answer is longer than ${MAX_ANSWER_CHARS} characters`,
};

/** What keeps a wording out of the bot's prompt, in words; empty when nothing does. */
export function textProblemsOf(lesson: { question: string; answer: string }): string[] {
  return lintLessonText(lesson).map((problem) => TEXT_PROBLEM[problem]);
}

/**
 * Exactly what the bot's prompt holds for a lesson with this wording: the "Q: … A: …" a whole-shop
 * lesson adds after the FAQs, or the one line a product lesson adds under that product's facts.
 * Null when the wording fails the lint, because the prompt then leaves the lesson out. Taken from
 * the functions the prompt itself is built with (core/format.ts), never re-typed here.
 */
export function promptLineOf(lesson: { question: string; answer: string; sku: string | null }): string | null {
  const one = [{ id: "preview", question: lesson.question, answer: lesson.answer, sku: lesson.sku, decidedAt: null, createdAt: new Date(0) }];
  if (lesson.sku !== null) return lessonLinesBySku(one).get(lesson.sku)?.[0] ?? null;
  const section = formatGeneralLessons(one);
  if (section === null) return null;
  // The section is its heading, a blank line, then one block per lesson.
  const gap = section.indexOf("\n\n");
  return gap < 0 ? null : section.slice(gap + 2);
}

/** Where in the prompt a lesson's line sits. */
export function promptPlaceOf(sku: string | null, productName: string): string {
  return sku === null ? "after the FAQs, as an answer for the whole shop" : `under the facts of ${productName}`;
}

const nameOf = (product: Pick<LessonProductInfo, "name" | "nameKa">) => product.nameKa?.trim() || product.name;

/** The page where the owner edits a product's facts; an archived offer has none any more. */
function productHref(product: LessonProductInfo): string | null {
  if (product.archived) return null;
  return `${product.isBundle ? "/offers" : "/inventory"}/${encodeURIComponent(product.id)}`;
}

/** "by you" / "through Claude" / "automatically", for who decided or switched something. */
function byText(actor: string | null): string {
  if (actor === "owner") return "by you";
  if (actor === "mcp") return "through Claude";
  if (actor === "auto") return "automatically";
  return actor ? `by ${actor}` : "";
}

const words = (...parts: (string | null | undefined | false)[]) => parts.filter(Boolean).join(" ");
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);
const qa = (lesson: { question: string; answer: string }) => `Q: ${oneLine(lesson.question)}\nA: ${oneLine(lesson.answer)}`;
/** A conflict's source in the middle of a sentence: "FAQ 3" keeps its capitals, "A rule in the bot's code" does not. */
const inSentence = (source: string) => (/^FAQ\b/.test(source) ? source : source.charAt(0).toLowerCase() + source.slice(1));

function decidedTextOf(lesson: LessonRow): string | null {
  if (!lesson.decidedAt) return null;
  const on = `on ${formatTbilisiDay(lesson.decidedAt)}`;
  const by = byText(lesson.decidedBy);
  if (lesson.status === "active") return lesson.decidedBy === "auto" ? `Went live automatically ${on}` : words("Approved", by, on);
  if (lesson.status === "rejected") return words("Rejected", by, on);
  if (lesson.status === "retired") return words("Retired", by, on);
  return words("Reopened", by, on);
}

/**
 * The note on a card. The job writes "Not applied automatically: <reason>", where the reason is
 * the store's refusal code when the lesson itself could not go live (store.ts activateReadyLesson):
 * that code is put in words here.
 */
function noteTextOf(note: string | null): string | null {
  const text = note?.trim();
  if (!text) return null;
  const refused = /^(Not applied automatically): ([a-z_]+)$/.exec(text);
  if (refused && Object.prototype.hasOwnProperty.call(REVIEW_ERROR_LABEL, refused[2])) return `${refused[1]}: ${REVIEW_ERROR_LABEL[refused[2]]}`;
  return text;
}

type CardContext = {
  lessonsById: ReadonlyMap<string, LessonRow>;
  productsBySku: ReadonlyMap<string, LessonProductInfo>;
  knowledge: LessonKnowledge;
  budget: { used: number; max: number };
};

/** What a card's conflicts add up to, for the words next to each of them. */
type Held = {
  /** An FAQ, a product's facts, the owner's own instructions or a rule: no replacement of a lesson settles it. */
  standing: boolean;
  /** A rule written in the bot's code is among them: no note approves the card, it can only be dismissed. */
  rule: boolean;
};

const LESSON_STATE: Record<string, string> = {
  active: "the bot uses it",
  pending: "waiting for you",
  rejected: "rejected",
  retired: "retired",
};

const RULE_TOO = "The card also contradicts a rule in the bot's code, so it can only be dismissed.";

/** The line about a source that can be edited: what the bot follows meanwhile, and whether it changed after the card or the approval. */
function sourceNotice(
  status: LessonStatus,
  src: {
    /** How the card's conflict names it: "FAQ 3", "Product facts: …". */
    source: string;
    /** How a sentence names it: "this FAQ", "the product's facts", "your instructions". */
    its: string;
    /** Facts and instructions are plural in the sentence: "were edited", "agrees with them". */
    plural: boolean;
    follows: string;
    seen: string | undefined;
    now: string | null;
    gone?: string;
  },
): { notice: string | null; staleText: string | null } {
  // Only a source that was fingerprinted, and is still there, can be said to have changed.
  const edited = src.seen !== undefined && src.now !== null && src.now !== src.seen;
  const were = src.plural ? "were" : "was";
  const it = src.plural ? "them" : "it";
  if (status === "pending") {
    const subject = `${src.its.charAt(0).toUpperCase()}${src.its.slice(1)}`;
    return { notice: edited ? `${subject} ${were} edited after this card was made: check whether ${src.plural ? "they still contradict" : "it still contradicts"} it.` : null, staleText: null };
  }
  if (status !== "active") return { notice: null, staleText: null };
  const staleText = edited ? `${src.source} ${were} edited after you approved this lesson over ${it}: check that the lesson still agrees with ${it}, or retire the lesson.` : null;
  const standing = src.gone ?? `Approved over ${src.its}.${src.follows ? ` ${src.follows}` : ""}`;
  return { notice: staleText ? `${standing} ${staleText}` : standing, staleText };
}

function conflictView(conflict: LessonConflict, index: number, ctx: CardContext, held: Held, status: LessonStatus): ConflictView {
  const base = { key: `${conflict.with}:${conflict.ref}:${index}`, with: conflict.with, why: conflict.why, replaceLessonId: null, settled: false, notice: null, staleText: null };
  if (conflict.with === "faq") {
    const faq = faqOfConflict(conflict, ctx.knowledge.faqs);
    const asked = conflict.faqQuestion !== undefined ? oneLine(conflict.faqQuestion) : null;
    const missing =
      asked !== null
        ? `No FAQ with the question «${asked}» is in Settings now (it was removed, or its question was reworded).`
        : `No FAQ is numbered ${conflict.ref} in Settings now (FAQs are numbered by their place in the list, so removing an earlier one moves the rest).`;
    const fix = faq
      ? held.rule
        ? `If your reply is the right one, correct this FAQ in Settings (Chatbot, FAQs). ${RULE_TOO}`
        : "If your reply is the right one, correct this FAQ in Settings (Chatbot, FAQs) and then approve this card anyway. If the FAQ is right, reject the card. Until the FAQ says the same, the bot follows the FAQ where the two differ."
      : held.rule
        ? `${missing} ${RULE_TOO}`
        : `${missing} If you corrected it so that it says the same as this card, approve this card anyway; if it is still there under another wording, correct it first; otherwise reject the card.`;
    const source = faq ? `${CONFLICT_SOURCE_LABEL.faq} ${faq.n}` : asked !== null ? `The FAQ «${asked}»` : `${CONFLICT_SOURCE_LABEL.faq} ${conflict.ref}`;
    return {
      ...base,
      source,
      // The live question, as Settings spells it; only where the card stored one (an older card's place may not be the same FAQ now).
      ...(faq && asked !== null ? { named: `${source} «${oneLine(faq.q)}»` } : {}),
      says: faq ? qa({ question: faq.q, answer: faq.a }) : null,
      fix,
      link: { href: SETTINGS_HREF, label: "Open Settings" },
      ...sourceNotice(status, {
        source,
        its: "this FAQ",
        plural: false,
        follows: "The bot follows the FAQ where the two differ.",
        seen: conflict.seen,
        now: faq ? sourceFingerprint(faq.a) : null,
        gone: faq || asked === null ? undefined : "The FAQ this lesson was approved over is not in Settings any more (removed, or its question reworded): the lesson stands alone now.",
      }),
    };
  }
  if (conflict.with === "product") {
    const product = ctx.productsBySku.get(conflict.ref);
    const href = product ? productHref(product) : null;
    const fix = href
      ? held.rule
        ? `If your reply is the right one, correct the product's description: those are the facts the bot reads. ${RULE_TOO}`
        : "If your reply is the right one, correct the product's description (those are the facts the bot reads) and then approve this card anyway. If the facts are right, reject the card. Until the facts say the same, the bot follows the facts where the two differ."
      : held.rule
        ? `That product is no longer offered. ${RULE_TOO}`
        : "That product is no longer offered, so its facts cannot be corrected. Approve this card anyway if it is still right, or reject it.";
    const source = `${CONFLICT_SOURCE_LABEL.product}: ${product ? nameOf(product) : conflict.ref}`;
    return {
      ...base,
      source,
      says: ctx.knowledge.factsBySku.get(conflict.ref) ?? null,
      fix,
      link: href ? { href, label: "Open the product" } : null,
      ...sourceNotice(status, {
        source,
        its: "the product's facts",
        plural: true,
        follows: "The bot follows the facts where the two differ.",
        seen: conflict.seen,
        now: product ? sourceFingerprint(ctx.knowledge.factsBySku.get(conflict.ref) ?? null) : null,
      }),
    };
  }
  if (isOwnerInstructionsConflict(conflict)) {
    // Written by the owner, in Settings: fixed there and approved over like an FAQ. The page does not
    // carry the instructions themselves (they run to pages), so there is no text to show beside it.
    return {
      ...base,
      source: OWNER_INSTRUCTIONS_SOURCE_LABEL,
      says: null,
      fix: held.rule
        ? `If your reply is the right one, correct your instructions in Settings (Chatbot, System prompt). ${RULE_TOO}`
        : "If your reply is the right one, correct your instructions in Settings (Chatbot, System prompt) and then approve this card anyway. If your instructions are right, reject the card.",
      link: { href: SETTINGS_HREF, label: "Open Settings" },
      ...sourceNotice(status, {
        source: OWNER_INSTRUCTIONS_SOURCE_LABEL,
        its: "your instructions",
        plural: true,
        // No "the bot follows ...": whether a lesson may win over his own instructions is his question.
        follows: "",
        seen: conflict.seen,
        now: ctx.knowledge.instructionsSeen ?? null,
      }),
    };
  }
  if (isCodeRuleConflict(conflict)) {
    return {
      ...base,
      source: CONFLICT_SOURCE_LABEL.rule,
      says: ctx.knowledge.rules.find((rule) => rule.id === conflict.ref)?.text ?? null,
      fix: "A lesson cannot overrule a rule in the bot's code, not even anyway. If the rule itself should change, that is a change to the code. Dismiss this card.",
      link: null,
    };
  }
  const other = ctx.lessonsById.get(conflict.ref);
  const state = other ? (LESSON_STATE[other.status] ?? other.status) : "no longer there";
  const says = other ? qa(other) : null;
  const source = `${CONFLICT_SOURCE_LABEL.lesson} (${state})`;
  if (other?.status === "active") {
    return {
      ...base,
      source,
      says,
      fix: held.rule
        ? `That lesson stays as it is. ${RULE_TOO}`
        : held.standing
          ? 'Approving this card anyway keeps that lesson in use as well. To replace it instead, retire it first (it is listed under "The bot uses these"). Rejecting this card keeps it.'
          : "Approving this card retires that lesson in the same step; approving it anyway keeps both. Rejecting this card keeps only the old one.",
      link: { href: `#lesson-${other.id}`, label: "Show that lesson" },
      replaceLessonId: other.id,
    };
  }
  if (other?.status === "pending") {
    return {
      ...base,
      source,
      says,
      fix: "That one is waiting too: approve one of the two and reject the other.",
      link: { href: `#lesson-${other.id}`, label: "Show that card" },
      settled: true,
    };
  }
  return { ...base, source, says, fix: "That lesson is not in use any more, so it does not stand in the way.", link: null, settled: true };
}

/**
 * Which approvals a waiting card is offered, mirroring the store (reviewLesson, judgeConflicts):
 *
 *   - nothing but lessons to replace in the way (or nothing at all): Approve, which retires the
 *     replaced lessons in the same step; and, when something is in the way, Approve anyway, which
 *     keeps every lesson in use;
 *   - an FAQ, a product's facts or the owner's own instructions in the way: only Approve anyway, on
 *     a note, once the owner fixed that source or knows the model was wrong;
 *   - a rule written in the bot's code anywhere among them (isCodeRuleConflict): neither. The
 *     learner never changes what the code decides.
 *
 * The wording, the product and the budget are checked either way, so a card that fails one of them
 * is offered neither, with the reason; fixing it is Edit's job.
 */
function approveView(lesson: LessonRow, conflicts: readonly ConflictView[], textProblems: readonly string[], productMissing: boolean, ctx: CardContext): ApproveView {
  const replaceLessonIds = conflicts.flatMap((conflict) => (conflict.replaceLessonId ? [conflict.replaceLessonId] : []));
  const label = replaceLessonIds.length === 0 ? "Approve" : replaceLessonIds.length === 1 ? "Approve and retire the old lesson" : "Approve and retire the old lessons";
  const view = (allowed: boolean, blockedBy: string | null, anyway: OverrideView | null = null): ApproveView => ({ allowed, label, replaceLessonIds, blockedBy, anyway });
  if (lesson.status !== "pending") return view(false, null);

  const inTheWay = conflicts.filter((conflict) => !conflict.settled);
  const standing = inTheWay.filter((conflict) => conflict.replaceLessonId === null);
  // Read off the stored conflicts, not the views: "a rule" is also the owner's own instructions, which a note approves over.
  if (lesson.conflicts.some(isCodeRuleConflict)) {
    return view(false, `It contradicts ${standing.map((conflict) => inSentence(conflict.named ?? conflict.source)).join(", ")}. A lesson cannot overrule a rule in the code: dismiss this card.`);
  }

  const wording = textProblems.length > 0 ? `Edit the wording first: ${textProblems.join("; ")}.` : productMissing ? `Its product (${lesson.sku}) is not in the catalog: choose the product with Edit.` : null;
  const full = (freed: number) =>
    ctx.budget.used - freed + lessonChars(lesson) > ctx.budget.max
      ? `The bot's lessons are full (${budgetLine(ctx.budget.used, ctx.budget.max)}) and this one takes ${lessonChars(lesson)}. Retire a lesson first, or shorten this one with Edit.`
      : null;
  const freed = replaceLessonIds.reduce((sum, id) => sum + lessonChars(ctx.lessonsById.get(id) ?? { question: "", answer: "" }), 0);

  if (standing.length === 0) {
    const blockedBy = wording ?? full(freed);
    // Approving anyway frees nothing: if it fits, so does the approval that replaces.
    return view(blockedBy === null, blockedBy, inTheWay.length > 0 && blockedBy === null && full(0) === null ? OVERRIDE : null);
  }
  const blockedBy = wording ?? full(0);
  if (blockedBy !== null) return view(false, blockedBy);
  return view(
    false,
    `It contradicts ${standing.map((conflict) => inSentence(conflict.named ?? conflict.source)).join(", ")}, so it cannot be approved as it is: fix that at its source and approve anyway, or reject this card.`,
    OVERRIDE,
  );
}

function cardView(lesson: LessonRow, ctx: CardContext): LessonCardView {
  const product = lesson.sku === null ? null : (ctx.productsBySku.get(lesson.sku) ?? null);
  const productName = lesson.sku === null ? WHOLE_SHOP : product ? nameOf(product) : lesson.sku;
  const rule = lesson.conflicts.some(isCodeRuleConflict);
  // An FAQ, a product's facts or the owner's own instructions: fixed where they are written, and only an override approves a card over them.
  const atSource = lesson.conflicts.some((conflict) => conflict.with === "faq" || conflict.with === "product" || isOwnerInstructionsConflict(conflict));
  const held: Held = { standing: rule || atSource, rule };
  const conflicts = lesson.conflicts.map((conflict, index) => {
    const view = conflictView(conflict, index, ctx, held, lesson.status);
    // On a card that was decided, a conflict is the record of what it went against: nothing is left to do about it.
    return lesson.status === "pending" ? view : { ...view, fix: "", replaceLessonId: null, settled: true };
  });
  const textProblems = textProblemsOf(lesson);
  const approve = approveView(lesson, conflicts, textProblems, lesson.sku !== null && product === null, ctx);
  return {
    id: lesson.id,
    status: lesson.status,
    statusText: labelOf(LESSON_STATUS_LABEL, lesson.status),
    lane: lesson.lane,
    laneText: labelOf(LESSON_LANE_LABEL, lesson.lane),
    kindText: labelOf(LESSON_KIND_LABEL, lesson.kind),
    question: lesson.question,
    answer: lesson.answer,
    sku: lesson.sku,
    productName,
    productHref: product ? productHref(product) : null,
    customerQuote: lesson.customerQuote,
    ownerQuote: lesson.ownerQuote,
    botSaid: lesson.botSaid,
    relationText: labelOf(LESSON_RELATION_LABEL, lesson.relation),
    seenCount: lesson.seenCount,
    saidText:
      lesson.seenCount > 1
        ? `You said this ${lesson.seenCount} times, last on ${formatTbilisiDay(lesson.lastSeenAt)}`
        : `You said this on ${formatTbilisiDay(lesson.lastSeenAt)}`,
    risks: lesson.risks.map((risk) => labelOf(RISK_LABEL, risk)),
    conflicts,
    textProblems,
    note: noteTextOf(lesson.decisionNote),
    staleNote: lesson.status === "active" ? (conflicts.find((conflict) => conflict.staleText !== null)?.staleText ?? null) : null,
    decidedText: decidedTextOf(lesson),
    edited: lesson.edited,
    conversationId: lesson.conversationId,
    conversationHref: `/conversations/${encodeURIComponent(lesson.conversationId)}`,
    chars: lessonChars(lesson),
    promptLine: promptLineOf(lesson),
    promptPlace: promptPlaceOf(lesson.sku, productName),
    approve,
    needsOverride: lesson.status === "pending" && atSource && !rule ? OVERRIDE : null,
    // Only a rule in the code leaves a waiting card as it is: everything else can be edited into shape.
    canEdit: lesson.status === "active" || (lesson.status === "pending" && !rule),
    canReject: lesson.status === "pending",
    canRetire: lesson.status === "active",
    canReopen: lesson.status === "rejected" || lesson.status === "retired",
  };
}

// ─── What was not learned ────────────────────────────────────────────────────────────────

export type NotLearnedRow = {
  key: string;
  /** When the owner wrote it, Tbilisi time: "5 Nov 2026, 14:05". */
  when: string;
  /** The owner's lines as stored; empty for a reply that could not be examined. */
  ownerQuote: string;
  reason: string;
  /** Which FAQ or product already says it, the earlier lesson it repeats, or the model's remark. */
  detail: string | null;
  conversationId: string;
  conversationHref: string;
};

function notLearnedRows(items: readonly ScanItemRow[], ctx: CardContext): NotLearnedRow[] {
  const rows: NotLearnedRow[] = [];
  items.forEach((item, index) => {
    // A line that became a card is in the lists above.
    if (item.action === "create") return;
    let detail: string | null = item.note?.trim() || null;
    if (item.reason === "known_faq" && detail) detail = `${CONFLICT_SOURCE_LABEL.faq} ${detail}`;
    else if (item.reason === "known_product" && detail) {
      const product = ctx.productsBySku.get(detail);
      detail = product ? nameOf(product) : detail;
    } else if (item.action === "repeat") {
      const earlier = item.lessonId ? ctx.lessonsById.get(item.lessonId) : undefined;
      detail = earlier ? `${clip(oneLine(earlier.question), 80)} (${LESSON_STATE[earlier.status] ?? earlier.status})` : null;
    }
    rows.push({
      key: `${item.scanId}:${index}`,
      when: `${formatTbilisiDay(item.turnAt)}, ${formatTime(item.turnAt)}`,
      ownerQuote: item.ownerQuote,
      reason: labelOf(NOT_LEARNED_LABEL, item.reason),
      detail,
      conversationId: item.conversationId,
      conversationHref: `/conversations/${encodeURIComponent(item.conversationId)}`,
    });
  });
  return rows;
}

// ─── The job, as the page reports it ─────────────────────────────────────────────────────

/** sync_run.syncType of the learner's runs (lib/botLearning/run.ts BOT_LEARNING_SYNC_TYPE; the test holds the two together). */
export const LEARNING_SYNC_TYPE = "bot_learning";

/** Whether this server runs the job at all (lib/botLearning/scheduler.ts botLearningSchedulerEnabled; same test). */
export function learningJobRunsHere(env: Readonly<Record<string, string | undefined>>): boolean {
  return env.TNLU_BOT_LEARNING === "1";
}

/**
 * Whether BOT_LESSONS keeps every lesson out of the bot's prompt on this server. The store's own reading
 * of it (store.ts listActiveLessonsForPrompt), through the same reader: 0, off, false and no, in any case
 * and with spaces, are off. The page used to copy the store's old `=== "0"`, so after `BOT_LESSONS=off` it
 * would have said the lessons were in use while none reached a customer. The test holds the two together.
 */
export function lessonsSwitchedOff(env: Readonly<Record<string, string | undefined>>): boolean {
  return !readSwitch("BOT_LESSONS", true, env);
}

export type LearningRun = { status: string; startedAt: Date; errorMessage: string | null; rawLog: unknown };

export type LearningJobView = {
  /** One line on the last run, or on why there is none. */
  text: string;
  /** Something the owner should know about: a failed run, the daily cap, lessons switched off on the server. */
  problems: string[];
};

/** A count out of a run's stored log, which is JSON and may be an older shape. */
const wholeNumber = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0);
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function learningJobView(args: {
  toggle: Pick<BotLearningToggle, "enabled">;
  lastRun: LearningRun | null;
  runsHere: boolean;
  /** BOT_LESSONS=0: every lesson is kept out of the prompt on this server (store.ts listActiveLessonsForPrompt). */
  lessonsOff: boolean;
}): LearningJobView {
  const { lastRun } = args;
  const problems: string[] = [];
  if (args.lessonsOff) problems.push("Lessons are switched off on this server (BOT_LESSONS=0): the bot uses none of them until that is removed.");
  if (args.toggle.enabled && !args.runsHere) {
    problems.push("Learning is on, but this server does not run the job (it runs only where TNLU_BOT_LEARNING=1), so no new cards are made here.");
  }
  if (!lastRun) {
    return { text: args.toggle.enabled && args.runsHere ? "No run yet: the job looks every 15 minutes." : "Your replies have not been examined yet.", problems };
  }
  const at = `${formatTbilisiDay(lastRun.startedAt)}, ${formatTime(lastRun.startedAt)}`;
  if (lastRun.status === "running") return { text: `Reading your replies now (started ${at}).`, problems };
  if (lastRun.status !== "success") {
    problems.push(`The last run failed (${at})${lastRun.errorMessage ? `: ${lastRun.errorMessage}` : "."}`);
    return { text: `Last run: ${at}.`, problems };
  }
  // A run that stopped early (the daily cap, its time limit) is a success that says why.
  if (lastRun.errorMessage) problems.push(`The last run stopped early: ${lastRun.errorMessage}.`);
  const log = lastRun.rawLog && typeof lastRun.rawLog === "object" && !Array.isArray(lastRun.rawLog) ? (lastRun.rawLog as Record<string, unknown>) : {};
  const examined = wholeNumber(log.sittings);
  const cards = wholeNumber(log.lessons);
  const live = wholeNumber(log.activated);
  // Some read and some not. When none could be, the run's own message above says so, once.
  const failed = wholeNumber(log.failed);
  if (failed > 0 && examined > 0) {
    problems.push(`${failed} of your replies could not be examined in the last run: they are tried again, three times in all.`);
  }
  const found =
    examined === 0
      ? "nothing new of yours to read"
      : `${plural(examined, "reply", "replies")} of yours read, ${plural(cards, "new card", "new cards")}${live > 0 ? `, ${live} of them live already` : ""}`;
  return { text: `Last run ${at}: ${found}.`, problems };
}

// ─── The page ────────────────────────────────────────────────────────────────────────────

export type BudgetView = {
  used: number;
  max: number;
  count: number;
  /** "1,240 of 3,000 characters". */
  text: string;
  /** 0–100, for the meter. */
  percent: number;
  /** ok | near (four fifths used) | full. */
  tone: "ok" | "near" | "full";
};

export function budgetView(budget: { used: number; max: number; count: number }): BudgetView {
  const share = budget.max > 0 ? budget.used / budget.max : 1;
  return {
    ...budget,
    text: budgetLine(budget.used, budget.max),
    percent: Math.min(100, Math.max(0, Math.round(share * 100))),
    tone: share >= 1 ? "full" : share >= 0.8 ? "near" : "ok",
  };
}

export type LessonsView = {
  toggle: BotLearningToggle;
  /** "Last changed by you on 6 Nov 2026, 14:05"; null when the switches were never touched. */
  toggleChangedText: string | null;
  job: LearningJobView;
  budget: BudgetView;
  /** Waiting cards by lane, in the order to read them: ready, needs OK, blocked. Empty lanes are left out. */
  waiting: { lane: Lane; title: string; hint: string; cards: LessonCardView[] }[];
  waitingCount: number;
  /** In the order the prompt lists them. */
  active: LessonCardView[];
  /** Of those, how many may be out of date (LessonCardView.staleNote). */
  staleCount: number;
  /** Rejected and retired, newest decision first. */
  setAside: LessonCardView[];
  notLearned: NotLearnedRow[];
  /** For the edit form's product field: every product still in the catalog. */
  productChoices: { sku: string; label: string }[];
  limits: { question: number; answer: number };
};

export type LessonsViewInput = {
  /** Every lesson, in the store's order (listLessons). */
  lessons: readonly LessonRow[];
  scanItems: readonly ScanItemRow[];
  budget: { used: number; max: number; count: number };
  toggle: BotLearningToggle;
  products: readonly LessonProductInfo[];
  knowledge: LessonKnowledge;
  lastRun: LearningRun | null;
  runsHere: boolean;
  lessonsOff: boolean;
};

const LANES: readonly Lane[] = ["ready", "needs_ok", "blocked"];
/** A lane this build does not know is read as the careful one, so its card is never left off the page. */
const laneOf = (card: LessonCardView): Lane => (LANES.includes(card.lane) ? card.lane : "needs_ok");

/** Everything the /lessons page shows, as plain data. Pure. */
export function buildLessonsView(input: LessonsViewInput): LessonsView {
  const ctx: CardContext = {
    lessonsById: new Map(input.lessons.map((lesson) => [lesson.id, lesson])),
    productsBySku: new Map(input.products.map((product) => [product.sku, product])),
    knowledge: input.knowledge,
    budget: input.budget,
  };
  const cards = input.lessons.map((lesson) => cardView(lesson, ctx));
  const pending = cards.filter((card) => card.status === "pending");
  const active = cards.filter((card) => card.status === "active");
  const changedAt = input.toggle.changedAt ? new Date(input.toggle.changedAt) : null;
  return {
    toggle: input.toggle,
    toggleChangedText:
      changedAt && !Number.isNaN(changedAt.getTime())
        ? words("Last changed", byText(input.toggle.changedBy), `on ${formatTbilisiDay(changedAt)}, ${formatTime(changedAt)}`)
        : null,
    job: learningJobView({ toggle: input.toggle, lastRun: input.lastRun, runsHere: input.runsHere, lessonsOff: input.lessonsOff }),
    budget: budgetView(input.budget),
    waiting: LANES.map((lane) => ({
      lane,
      title: labelOf(LESSON_LANE_LABEL, lane),
      hint: labelOf(LESSON_LANE_HINT, lane),
      cards: pending.filter((card) => laneOf(card) === lane),
    })).filter((group) => group.cards.length > 0),
    waitingCount: pending.length,
    active,
    staleCount: active.filter((card) => card.staleNote !== null).length,
    setAside: cards.filter((card) => card.status === "rejected" || card.status === "retired"),
    notLearned: notLearnedRows(input.scanItems, ctx),
    productChoices: input.products
      .filter((product) => !product.archived)
      .map((product) => ({ sku: product.sku, label: `${nameOf(product)} (${product.sku})${product.isActive ? "" : ", not active"}` }))
      .sort((a, b) => a.label.localeCompare(b.label)),
    limits: { question: MAX_QUESTION_CHARS, answer: MAX_ANSWER_CHARS },
  };
}

// ─── A refusal, in words ─────────────────────────────────────────────────────────────────

/** store.ts LessonError as far as its wording needs it (structural, so this file stays free of the store). */
export type ReviewRefusal = {
  code: string;
  message: string;
  details?: { problems?: readonly LintProblem[]; conflicts?: readonly (Pick<LessonConflict, "with" | "ref"> & { faqQuestion?: string })[] };
};

const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

/**
 * What a card contradicts, in a sentence: "FAQ 2", "the facts of solar-4g", "your own instructions
 * to the bot in Settings", "a rule in the bot's code", "another lesson the bot uses".
 */
export function conflictSourceText(conflict: Pick<LessonConflict, "with" | "ref"> & { faqQuestion?: string }): string {
  if (isOwnerInstructionsConflict(conflict)) return lowerFirst(OWNER_INSTRUCTIONS_SOURCE_LABEL);
  if (isCodeRuleConflict(conflict)) return lowerFirst(CONFLICT_SOURCE_LABEL.rule);
  // The question names the FAQ for good; its place is only what an older card has.
  return conflict.with === "faq"
    ? conflict.faqQuestion !== undefined
      ? `the FAQ «${oneLine(conflict.faqQuestion)}»`
      : `${CONFLICT_SOURCE_LABEL.faq} ${conflict.ref}`
    : conflict.with === "product"
      ? `the facts of ${conflict.ref}`
      : "another lesson the bot uses";
}

/**
 * What to tell the owner when a review is refused. The store's own sentence, except where it lists
 * codes (lint problems, what a card contradicts): those are put in words.
 */
export function reviewRefusalText(refusal: ReviewRefusal): string {
  const problems = refusal.details?.problems ?? [];
  if (refusal.code === "lint" && problems.length > 0) {
    return `The text cannot be shown to customers: ${problems.map((problem) => lowerFirst(TEXT_PROBLEM[problem] ?? problem)).join("; ")}. Edit it and approve again.`;
  }
  const conflicts = refusal.details?.conflicts ?? [];
  if (refusal.code === "conflicts" && conflicts.length > 0) {
    const list = [...new Set(conflicts.map(conflictSourceText))].join(", ");
    // A rule in the code cannot be fixed or overruled by the owner: say so instead of offering a way out there is not.
    // His own instructions are not that one: they can be fixed in Settings and approved over, like an FAQ.
    if (conflicts.some(isCodeRuleConflict)) {
      return `It contradicts ${list}. A lesson cannot overrule a rule in the code: reject this card.`;
    }
    const replaceable = conflicts.some((conflict) => conflict.with === "lesson");
    return `It still contradicts ${list}. Fix that at its source and approve anyway with a note${replaceable ? ", or approve it as a replacement of the other lesson" : ""}.`;
  }
  return refusal.message;
}

// ─── Loaders ─────────────────────────────────────────────────────────────────────────────

/** The cards waiting for the owner, for Home's To-do row. */
export const loadPendingLessons = cache(async (): Promise<PendingLessons> => {
  const { pendingLessonCounts } = await import("@/lib/botLearning/store");
  const counts = await pendingLessonCounts();
  return { count: counts.total, oldestAt: counts.oldestCreatedAt };
});

/** The newest run of the job. A page about lessons must not fail because its status line cannot be read. */
async function loadLastRun(): Promise<LearningRun | null> {
  try {
    const { prisma } = await import("@/lib/db");
    return await prisma.syncRun.findFirst({
      where: { syncType: LEARNING_SYNC_TYPE },
      orderBy: { startedAt: "desc" },
      select: { status: true, startedAt: true, errorMessage: true, rawLog: true },
    });
  } catch (err) {
    console.error("[bot-learning] the last run could not be read:", err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * The /lessons page and list_bot_lessons. Lessons, the budget and the scans come through the
 * learner's store; what a card contradicts is read from the same snapshot the learner compares
 * with (snapshot.ts), so "FAQ 2" here is the FAQ the card was checked against.
 */
export const loadLessonsView = cache(async (): Promise<LessonsView> => {
  const [store, { readBotLearningToggle }, { loadKnowledgeSnapshot }, { loadCatalog }] = await Promise.all([
    import("@/lib/botLearning/store"),
    import("@/lib/botLearning/toggle"),
    import("@/lib/botLearning/snapshot"),
    import("./catalog"),
  ]);
  const [lessons, scanItems, budget, toggle, snapshot, catalog, lastRun] = await Promise.all([
    store.listLessons(),
    store.recentScanItems(50),
    store.lessonBudget(),
    readBotLearningToggle(),
    loadKnowledgeSnapshot(),
    loadCatalog(),
    loadLastRun(),
  ]);
  return buildLessonsView({
    lessons,
    scanItems,
    budget,
    toggle,
    products: catalog.products,
    knowledge: {
      faqs: snapshot.faqs,
      rules: snapshot.rules,
      factsBySku: new Map(snapshot.products.flatMap((product) => (product.facts ? [[product.sku, product.facts] as const] : []))),
      instructionsSeen: snapshot.ownerInstructions ? sourceFingerprint(snapshot.ownerInstructions) : null,
    },
    lastRun,
    runsHere: learningJobRunsHere(process.env),
    lessonsOff: lessonsSwitchedOff(process.env),
  });
});
