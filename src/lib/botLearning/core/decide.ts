import { clip } from "./clip";
import { sourceFingerprint } from "./fingerprint";
import {
  RISKS,
  SIBLING_OVERLAP,
  contradicts,
  isBareConfirmation,
  lexicalRisks,
  lintLessonText,
  nearDuplicate,
  standsAgainstLesson,
  stemOverlap,
  supportRatio,
  swapsAWord,
  type LintProblem,
  type Risk,
} from "./lint";
import { CUSTOMER_ATTACHMENT_NOTE, OWNER_ATTACHMENT_NOTE } from "./notes";
import type { KnowledgeSnapshot } from "./prompt";
import { isOwnerInstructionsConflict, shortId } from "./prompt";
import { IGNORE_REASONS, type ConflictSource, type Extraction, type IgnoreReason, type LessonCandidate, type LessonKind, type Relation } from "./schema";
import type { TurnWindow, WindowLine } from "./sessions";

/**
 * What becomes of each thing the model proposed for a sitting. Pure code, first match wins
 * (decide.test.ts has one case per row):
 *
 *   1. no owner line cited, or a cited line is not one of this sitting's owner lines → ignored
 *   2. the text has a phone, a link, a masked token, a foreign word, is not Georgian or is too long → ignored
 *   3. the same as a lesson that exists, in any status → counted on that lesson, never a new card
 *      (but never the same as a lesson it reverses: the correction is a card, see below)
 *   4. contradicts a rule written in the bot's code → a "blocked" card
 *   5. for this customer only → ignored
 *   6. true only for a while → ignored
 *   7. already in an FAQ or a product's facts, or the bot had said the same → nothing new, unless it
 *      contradicts a lesson the bot uses: that lesson is then stale and the owner is shown it (row 8)
 *   8. contradicts an FAQ, a product's facts or another lesson → a "blocked" card that names EVERY such
 *      conflict (a stale lesson does not hide the FAQ beside it), except the very FAQ or product row 7 found
 *      the answer in
 *   9. anything risky → a "needs_ok" card
 *  10. otherwise → a "ready" card: the only lane that may go live without the owner (run.ts)
 *
 * Row 4 sits before 5 and 6 so that "the owner did what the bot may not" (a bank transfer, a
 * promised call) reaches him once as a decision, even when he did it for one customer. Row 3 sits
 * before everything that makes a card, so a card he dismissed never comes back.
 *
 * A correction is not a repeat. Policies change (delivery days, what comes in the box), and the
 * owner's correction of a lesson is worded almost like the lesson: core/lint.ts reads a changed
 * negation or number as another claim, and the conflict with an active or waiting lesson is added
 * by code whether or not the model noticed (it is shown only the newest 200 lessons), so a card
 * that reverses a lesson can never go live next to it by itself.
 *
 * The model's own flags can only make a lesson wait: every way to "ready" also passes the word
 * list, the support check and the product check of this file, none of which a model can set.
 */

export type Lane = "ready" | "needs_ok" | "blocked";

/**
 * A lesson a card or an active lesson contradicts. `ref`: the FAQ's number, a sku, a rule's id or a
 * lesson's id.
 *
 * An FAQ's number is its place in the stored list, and Settings can only add and remove FAQs, so
 * removing an earlier one moves every later one: `faqQuestion` names the FAQ for good. `seen`
 * fingerprints what the FAQ's answer, or the product's facts, said when the card was made and again
 * when it was approved over the conflict (store.ts), so the page can tell that the source was
 * edited since. Both are absent on a card an older build stored, and on any other kind of conflict.
 */
export type LessonConflict = { with: ConflictSource; ref: string; why: string; faqQuestion?: string; seen?: string };

/** A lesson that already exists, in any status. */
export type ExistingLesson = { id: string; status: string; question: string; answer: string; sku: string | null };

export type NewLesson = {
  question: string;
  answer: string;
  /** A catalog sku, or null for the whole shop. */
  sku: string | null;
  kind: LessonKind;
  conflicts: LessonConflict[];
  conversationId: string;
  ownerMessageIds: string[];
  /** The owner's own lines as stored (masked), joined with " / ": never the model's wording of them. */
  ownerQuote: string;
  customerQuote: string | null;
  botSaid: string | null;
  relation: Relation;
  confidence: number;
};

export type IgnoreCode =
  | "no_owner_evidence"
  | "unusable_text"
  | "customer_specific"
  | "time_limited"
  | "duplicate_in_sitting"
  | "not_cited"
  | IgnoreReason;

/** The owner lines a decision is about, as stored. */
type Evidence = { ownerQuote: string; ownerMessageIds: string[] };

export type Decision =
  | ({ action: "ignore"; reason: IgnoreCode; detail?: string } & Evidence)
  // refText: for an FAQ, its question. The number is its place in the list and Settings renumbers it; the question stays.
  | ({ action: "known"; where: "faq" | "product" | "bot"; ref: string | null; refText?: string } & Evidence)
  | ({ action: "repeat"; lessonId: string } & Evidence)
  | {
      action: "create";
      lane: Lane;
      risks: Risk[];
      lesson: NewLesson;
      /**
       * Set by decideSitting only: the places, among the cards this reply makes (the "create" decisions in order,
       * which is the order of ScanWrite.creates), of the ones that say the opposite of this one. They do not exist
       * yet, so the store writes the pointers between them once they have ids (saveScan).
       */
      opposes?: number[];
    };

export type DecideContext = {
  window: TurnWindow;
  snapshot: KnowledgeSnapshot;
  /** Every lesson so far, rejected and retired ones too. */
  lessons: readonly ExistingLesson[];
};

/** Below this the model itself is not sure the lesson is general and rightly filed. */
export const MIN_CONFIDENCE = 0.8;
/** Below this share of the answer's words in the owner's own lines, the answer is somebody else's. */
export const MIN_SUPPORT = 0.6;

const collapse = (text: string) => text.replace(/\s+/g, " ").trim();
const HARD_PROBLEMS = (problems: readonly LintProblem[]) => problems.filter((problem) => problem !== "price");

function evidenceOf(lines: readonly WindowLine[]): Evidence {
  const ordered = [...lines].sort((a, b) => a.n - b.n);
  return {
    ownerQuote: ordered.map((line) => line.text).join(" / "),
    ownerMessageIds: ordered.flatMap((line) => (line.messageId ? [line.messageId] : [])),
  };
}

/** The cited lines when every one of them is an owner line this sitting examines; otherwise null. */
function ownerEvidence(cited: readonly number[], window: TurnWindow): WindowLine[] | null {
  const byNumber = new Map(window.lines.map((line) => [line.n, line]));
  const lines: WindowLine[] = [];
  for (const n of new Set(cited)) {
    const line = byNumber.get(n);
    if (!line || line.who !== "owner" || !line.target) return null;
    lines.push(line);
  }
  return lines.length > 0 ? lines : null;
}

/** An existing lesson by its id or by the 8 characters the model was shown; null when none or more than one fits. */
export function resolveLesson(ref: string | null | undefined, lessons: readonly ExistingLesson[]): ExistingLesson | null {
  const wanted = (ref ?? "").trim().replace(/^\[|\]$/g, "").toLowerCase();
  if (!wanted) return null;
  const exact = lessons.find((lesson) => lesson.id.toLowerCase() === wanted);
  if (exact) return exact;
  if (wanted.length < 8) return null;
  const byPrefix = lessons.filter((lesson) => shortId(lesson.id).toLowerCase() === wanted.slice(0, 8) && lesson.id.toLowerCase().startsWith(wanted));
  return byPrefix.length === 1 ? byPrefix[0]! : null;
}

type CheckedConflicts = { rule: LessonConflict[]; other: LessonConflict[]; unverified: boolean };

/**
 * The model's conflicts with their references checked: a rule id, an FAQ number, a sku or a lesson
 * that really exists. One it cannot point at is not a conflict the owner can act on; it only makes
 * the lesson wait. A conflict with a lesson he already rejected or retired is no conflict at all.
 */
function checkConflicts(c: LessonCandidate, ctx: DecideContext): CheckedConflicts {
  const out: CheckedConflicts = { rule: [], other: [], unverified: false };
  for (const conflict of c.conflicts) {
    const why = clip(collapse(conflict.why), 300);
    const ref = conflict.ref.trim();
    if (conflict.with === "rule") {
      const rule = ctx.snapshot.rules.find((r) => r.id === ref.toLowerCase());
      // His own instructions are edited like an FAQ, so the card remembers what they said; a rule of the code never changes.
      if (rule) out.rule.push({ with: "rule", ref: rule.id, why, ...(isOwnerInstructionsConflict({ with: "rule", ref: rule.id }) ? { seen: sourceFingerprint(ctx.snapshot.ownerInstructions) } : {}) });
      else out.unverified = true;
    } else if (conflict.with === "faq") {
      const n = faqNumber(ref, ctx.snapshot);
      const faq = n === null ? undefined : ctx.snapshot.faqs.find((entry) => entry.n === n);
      if (n !== null && faq) out.other.push({ with: "faq", ref: String(n), why, faqQuestion: faq.q, seen: sourceFingerprint(faq.a) });
      else out.unverified = true;
    } else if (conflict.with === "product") {
      const sku = catalogSku(ref, ctx.snapshot);
      if (sku) out.other.push({ with: "product", ref: sku, why, seen: sourceFingerprint(ctx.snapshot.products.find((product) => product.sku === sku)?.facts) });
      else out.unverified = true;
    } else {
      const lesson = resolveLesson(ref, ctx.lessons);
      if (!lesson) out.unverified = true;
      else if (lesson.status === "active" || lesson.status === "pending") out.other.push({ with: "lesson", ref: lesson.id, why });
    }
  }
  return out;
}

function faqNumber(ref: string | null | undefined, snapshot: KnowledgeSnapshot): number | null {
  const match = /\d+/.exec(ref ?? "");
  if (!match) return null;
  const n = Number(match[0]);
  return snapshot.faqs.some((faq) => faq.n === n) ? n : null;
}

/** The catalog's own spelling of a sku the model named, or null when the catalog has none like it. */
function catalogSku(ref: string | null | undefined, snapshot: KnowledgeSnapshot): string | null {
  const wanted = (ref ?? "").trim().toLowerCase();
  if (!wanted) return null;
  return snapshot.products.find((product) => product.sku.toLowerCase() === wanted)?.sku ?? null;
}

/** One proposed lesson to its outcome. See the file comment for the order. */
export function decide(c: LessonCandidate, ctx: DecideContext): Decision {
  // 1. Only the owner's own lines of this sitting are evidence. Customer text can become the question, nothing else.
  const cited = ownerEvidence(c.ownerLines, ctx.window);
  if (!cited) return { action: "ignore", reason: "no_owner_evidence", ownerQuote: "", ownerMessageIds: [] };
  const evidence = evidenceOf(cited);
  const ownerTexts = cited.map((line) => line.text);

  // 2. Text that could never be shown to a customer. A GEL amount alone is not here: the owner can edit it out (row 9).
  const question = collapse(c.question);
  const answer = collapse(c.answer);
  const problems = lintLessonText({ question, answer });
  const hard = HARD_PROBLEMS(problems);
  if (hard.length > 0) return { action: "ignore", reason: "unusable_text", detail: hard.join(", "), ...evidence };

  // The product, in the catalog's spelling; a sku the catalog lacks files nothing.
  const sku = catalogSku(c.sku, ctx.snapshot);
  const family = sku ? (ctx.snapshot.products.find((product) => product.sku === sku)?.family ?? sku) : null;

  // 3. Said before: by the model's pointer, or because the answer is all but the same. Never "the
  // same" as a lesson this answer reverses, whatever its status and whatever the model points at:
  // the correction would be counted as a repeat of the very lesson it corrects, and hidden. Nor as
  // a lesson in use or waiting that the model itself reports this contradicts.
  const reported = new Set(
    c.conflicts.flatMap((conflict) => {
      const lesson = conflict.with === "lesson" ? resolveLesson(conflict.ref, ctx.lessons) : null;
      return lesson && (lesson.status === "active" || lesson.status === "pending") ? [lesson.id] : [];
    }),
  );
  // The owner going back to a wording he had retired (A, then B instead, then A again) reverses the lesson in
  // use: a retired lesson was taken out, it is not "said before" while another says the opposite. A rejected one
  // stays rejected whatever else is in use: the owner said no to exactly that.
  const reversesLive = ctx.lessons.some((lesson) => (lesson.status === "active" || lesson.status === "pending") && contradicts({ answer, sku }, lesson));
  const unlessOpposed = (lesson: ExistingLesson | null) =>
    lesson && !reported.has(lesson.id) && !contradicts({ answer, sku }, lesson) && !(reversesLive && lesson.status === "retired") ? lesson : null;
  // The model's pointer stays authoritative (it saw both texts); the wording alone is only "the same" when no
  // word of the answer has been put in place of another word of the lesson (swapsAWord).
  const same =
    unlessOpposed(resolveLesson(c.sameAsLessonId, ctx.lessons)) ??
    unlessOpposed(c.alreadyKnown.where === "lesson" ? resolveLesson(c.alreadyKnown.ref, ctx.lessons) : null) ??
    ctx.lessons.find((lesson) => unlessOpposed(lesson) !== null && nearDuplicate({ answer, sku }, lesson) && !swapsAWord({ answer, sku }, lesson)) ??
    null;
  if (same) return { action: "repeat", lessonId: same.id, ...evidence };

  const conflicts = checkConflicts(c, ctx);
  // The same words with another negation or number reverse a lesson the bot uses or is about to
  // use, and the same words with one of them swapped may correct it, whether or not the model said
  // so: found by code, so the owner is asked to replace the old lesson and a model that missed it
  // cannot put two opposite lessons live. A rejected or retired lesson is not in use: the reversal
  // of one is simply a new card.
  for (const lesson of ctx.lessons) {
    if (lesson.status !== "active" && lesson.status !== "pending") continue;
    const why = standsAgainstLesson({ answer, sku }, lesson);
    if (why === null) continue;
    if (conflicts.other.some((known) => known.with === "lesson" && known.ref === lesson.id)) continue;
    conflicts.other.push({ with: "lesson", ref: lesson.id, why });
  }
  const customerLine = lineOf(c.customerLine, "customer", ctx.window);
  const botLine = lineOf(c.botLine, "bot", ctx.window);
  const confidence = Number.isFinite(c.confidence) ? Math.round(Math.min(1, Math.max(0, c.confidence)) * 100) / 100 : 0;
  const lesson = (found: LessonConflict[]): NewLesson => ({
    question,
    answer,
    sku,
    kind: c.kind,
    conflicts: found,
    conversationId: ctx.window.conversationId,
    ownerMessageIds: evidence.ownerMessageIds,
    ownerQuote: evidence.ownerQuote,
    customerQuote: customerLine?.text ?? null,
    botSaid: botLine?.text ?? null,
    relation: c.relation,
    confidence,
  });

  const risks = new Set<Risk>(c.touches);
  for (const risk of lexicalRisks(`${question}\n${answer}\n${evidence.ownerQuote}`)) risks.add(risk);
  if (!c.ownerAddsContent || isBareConfirmation(evidence.ownerQuote)) risks.add("bare_confirmation");
  // A nudge or a question back („ხომ არ მიგიღიათ გადაწყვეტილება ?“) states nothing a customer could be told.
  if (ownerTexts.some((text) => text.includes("?"))) risks.add("owner_question");
  if (problems.includes("price")) risks.add("price_in_text");
  if (c.kind === "policy") risks.add("kind_policy");
  if (c.kind === "manner") risks.add("kind_manner");
  if (confidence < MIN_CONFIDENCE) risks.add("low_confidence");
  if (supportRatio(answer, ownerTexts) < MIN_SUPPORT) risks.add("weak_support");
  if (ctx.window.productsNamed.length > 1) risks.add("several_products");
  if (c.sku !== null && c.sku.trim() !== "" && !sku) risks.add("unknown_product");
  // The product has to be named in the excerpt by something code can read, not only by the model.
  // A photo names nothing, the owner's or the customer's: "ამას აქვს ღამის ხედვა" after a photo of another
  // camera is about that camera, and no word of the excerpt says which, however clearly the greeting named
  // another. A customer's voice note, file or shared link is the same ("ესეთს აქვს ორმხრივი აუდიო?" under a
  // photo of some other camera): what the owner answered is in it, and the model is told to delete "this"
  // from the question. The customer's counts only when it came before the owner's last examined line: one
  // sent after it cannot be what he answered. (A thumbs-up is stored with no text and is shown as the same
  // note, so a like before the answer holds the card too: it fails closed.)
  const lastOwnerLine = Math.max(...cited.map((line) => line.n));
  const attachment = ctx.window.lines.some(
    (line) => line.who === "note" && (line.text.startsWith(OWNER_ATTACHMENT_NOTE) || (line.text === CUSTOMER_ATTACHMENT_NOTE && line.n < lastOwnerLine)),
  );
  if ((family && !ctx.window.productsNamed.includes(family)) || attachment) risks.add("product_not_evidenced");
  // A fact filed under the whole shop is told for every product, and a chat shows one: it may be true of that camera only.
  // Also when the chat names no product at all: having no evidence is not a reason to skip the check.
  if (!sku && c.kind === "fact") risks.add("whole_shop_scope");
  if (conflicts.unverified) risks.add("unverified_conflict");
  // Close to a lesson in use or waiting (same product, half the words in common) without being its repeat, and no
  // conflict names it: whether the new answer corrects the old one is the owner's to say, so it is never "ready",
  // which goes live next to the lesson it may correct. A short one-word correction is just below the overlap that
  // makes it a swap, and was filed ready with no risk at all (T2-DEDUP-1).
  if (
    ctx.lessons.some(
      (known) =>
        (known.status === "active" || known.status === "pending") &&
        (known.sku ?? null) === (sku ?? null) &&
        stemOverlap(answer, known.answer) >= SIBLING_OVERLAP &&
        !conflicts.other.some((conflict) => conflict.with === "lesson" && conflict.ref === known.id),
    )
  ) {
    risks.add("unverified_conflict");
  }
  const ordered = () => RISKS.filter((risk) => risks.has(risk));

  // 4. The owner did what the bot's code forbids the bot.
  if (conflicts.rule.length > 0) {
    return { action: "create", lane: "blocked", risks: ordered(), lesson: lesson([...conflicts.rule, ...conflicts.other]) };
  }
  // 5, 6. One customer's arrangement, or true only for now.
  if (c.customerSpecific) return { action: "ignore", reason: "customer_specific", ...evidence };
  if (c.timeLimited) return { action: "ignore", reason: "time_limited", ...evidence };

  // 7. Nothing new. A place the model cannot point at is not proof: the lesson is kept and waits.
  // Unless it contradicts a lesson the bot uses: a delivery or a box that changed is already in the
  // FAQ or the facts the owner edited, and the lesson approved before is the one that went stale.
  // Nothing else would ever show him that lesson again. (What the card then shows is row 8's: every
  // conflict that is a real one, not only the lesson.)
  const stale = conflicts.other.filter((conflict) => conflict.with === "lesson" && ctx.lessons.some((known) => known.id === conflict.ref && known.status === "active"));
  const nothingNew = (known: Decision): Decision | null => (stale.length === 0 ? known : null);
  if (c.alreadyKnown.where === "faq") {
    const n = faqNumber(c.alreadyKnown.ref, ctx.snapshot);
    if (n !== null) {
      const known = nothingNew({ action: "known", where: "faq", ref: String(n), refText: ctx.snapshot.faqs.find((faq) => faq.n === n)?.q, ...evidence });
      if (known) return known;
    } else risks.add("unverified_known");
  } else if (c.alreadyKnown.where === "product") {
    const sameSku = catalogSku(c.alreadyKnown.ref, ctx.snapshot);
    if (sameSku) {
      const known = nothingNew({ action: "known", where: "product", ref: sameSku, ...evidence });
      if (known) return known;
    } else risks.add("unverified_known");
  } else if (c.alreadyKnown.where === "lesson") {
    // Named a lesson that does not exist (row 3 found none).
    risks.add("unverified_known");
  }
  if (c.relation === "bot_said_same") {
    const known = nothingNew({ action: "known", where: "bot", ref: null, ...evidence });
    if (known) return known;
  }

  // 8. Contradicts what the bot tells customers today: the owner fixes the source, or replaces the old lesson.
  // A stale lesson must not hide a real conflict beside it: an answer that contradicts a lesson in use AND an FAQ,
  // a product's facts or a waiting lesson is a card the owner can approve only after dealing with each of them
  // (the page's "replace the old lesson" alone would have left the FAQ saying the old thing, and the bot
  // following it; R2-LEARN-1). The one conflict that is no conflict is the one against the very source `alreadyKnown`
  // names: the answer is in that FAQ or product, so it cannot contradict it.
  const knownFaq = c.alreadyKnown.where === "faq" ? faqNumber(c.alreadyKnown.ref, ctx.snapshot) : null;
  const knownSku = c.alreadyKnown.where === "product" ? catalogSku(c.alreadyKnown.ref, ctx.snapshot) : null;
  const namedByKnown = (conflict: LessonConflict) =>
    (knownFaq !== null && conflict.with === "faq" && conflict.ref === String(knownFaq)) || (knownSku !== null && conflict.with === "product" && conflict.ref === knownSku);
  const shown = stale.length > 0 ? conflicts.other.filter((conflict) => !namedByKnown(conflict)) : conflicts.other;
  if (shown.length > 0) return { action: "create", lane: "blocked", risks: ordered(), lesson: lesson(shown) };

  // 9, 10.
  const found = ordered();
  return { action: "create", lane: found.length > 0 ? "needs_ok" : "ready", risks: found, lesson: lesson([]) };
}

function lineOf(n: number | null, who: WindowLine["who"], window: TurnWindow): WindowLine | null {
  if (n === null) return null;
  const line = window.lines.find((candidate) => candidate.n === n);
  return line && line.who === who ? line : null;
}

const isIgnoreReason = (reason: string): reason is IgnoreReason => (IGNORE_REASONS as readonly string[]).includes(reason);

/**
 * Everything a sitting comes to, in order: the proposed lessons, then what the model set aside,
 * then the examined lines nothing mentioned. Every examined owner line ends up in a decision, so
 * the scan row can say why each was or was not learned.
 */
export function decideSitting(extraction: Extraction, ctx: DecideContext): Decision[] {
  const decisions: Decision[] = [];
  const created: Extract<Decision, { action: "create" }>[] = [];
  for (const candidate of extraction.lessons) {
    const decision = decide(candidate, ctx);
    if (decision.action === "create") {
      // The same answer twice in one reply of the model: one card. Not when one word of one is another in the
      // other: that is a correction, and the owner sees both.
      if (created.some((earlier) => nearDuplicate(earlier.lesson, decision.lesson) && !swapsAWord(earlier.lesson, decision.lesson))) {
        decisions.push({
          action: "ignore",
          reason: "duplicate_in_sitting",
          ownerQuote: decision.lesson.ownerQuote,
          ownerMessageIds: decision.lesson.ownerMessageIds,
        });
        continue;
      }
      // Two answers of one reply that say the opposite, or differ by one word (nearDuplicate no longer merges
      // them): the owner sees both, and neither may go live by itself next to the other. Neither card has an id
      // yet, so each remembers where the other will be, and the store writes the pointers (saveScan): without
      // them the first approval left the second one a plain Approve, and both opposite lessons went live.
      const opposed = created.filter((earlier) => contradicts(earlier.lesson, decision.lesson) || swapsAWord(earlier.lesson, decision.lesson));
      if (opposed.length > 0) {
        for (const side of [decision, ...opposed]) {
          if (side.lane === "ready") side.lane = "needs_ok";
          side.risks = RISKS.filter((risk) => risk === "unverified_conflict" || side.risks.includes(risk));
        }
        decision.opposes = opposed.map((earlier) => created.indexOf(earlier));
        for (const earlier of opposed) earlier.opposes = [...(earlier.opposes ?? []), created.length];
      }
      created.push(decision);
    }
    decisions.push(decision);
  }
  for (const entry of extraction.ignored) {
    const lines = ctx.window.lines.filter((line) => line.target && entry.ownerLines.includes(line.n));
    if (lines.length === 0) continue;
    const note = clip(collapse(entry.note), 300);
    decisions.push({
      action: "ignore",
      reason: isIgnoreReason(entry.reason) ? entry.reason : "unclear",
      ...(note ? { detail: note } : {}),
      ...evidenceOf(lines),
    });
  }
  const mentioned = new Set(decisions.flatMap((decision) => (decision.action === "create" ? decision.lesson.ownerMessageIds : decision.ownerMessageIds)));
  const left = ctx.window.lines.filter((line) => line.target && line.messageId !== null && !mentioned.has(line.messageId));
  if (left.length > 0) decisions.push({ action: "ignore", reason: "not_cited", ...evidenceOf(left) });
  return decisions;
}
