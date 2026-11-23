import { lintLessonText } from "./lint";

/**
 * Active lessons as the bot's prompt shows them. Two places, because the catalog tells the bot
 * that "the facts under each product are the whole truth about it" (lib/sales/catalog.ts): a
 * product lesson listed anywhere else would be exactly the feature it is told never to add. So a
 * lesson with a sku goes under that product's facts (lessonLinesBySku), and only whole-shop lessons
 * get a section of their own after the FAQs (formatGeneralLessons).
 *
 * Pure, and stable byte for byte: lessons are ordered by when they were approved, so approving one
 * appends to the prompt instead of reshuffling it (the system prompt is one cached block).
 */

/**
 * Every active lesson together, question plus answer. About 2,700 tokens at 0.9 a Georgian
 * character, sent with every reply and every tool round: roughly $7–15 a month at the bot's ~65
 * answers a day. Enforced when a lesson is approved (store.ts), never by cutting the prompt, so no
 * lesson silently drops out.
 */
export const MAX_ACTIVE_LESSON_CHARS = 3_000;

/** What the prompt needs of an active lesson. */
export type PromptLesson = {
  id: string;
  question: string;
  answer: string;
  /** Product.sku, or null for the whole shop. */
  sku: string | null;
  /** When it was approved: the prompt's order. */
  decidedAt: Date | null;
  createdAt: Date;
};

/** What a lesson costs in the prompt, counted the same way at approval and for the page's meter. */
export function lessonChars(lesson: { question: string; answer: string }): number {
  return lesson.question.trim().length + lesson.answer.trim().length;
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/**
 * The lessons that may be shown, oldest approval first. A lesson that fails the lint is left out:
 * it passed when it was approved, so this only bites after the lint itself was tightened or a row
 * was edited by hand, and then a price or a phone number must not reach every customer.
 */
function renderable(lessons: readonly PromptLesson[]): PromptLesson[] {
  return lessons
    .filter((lesson) => lintLessonText(lesson).length === 0)
    .sort((a, b) => {
      const byTime = (a.decidedAt ?? a.createdAt).getTime() - (b.decidedAt ?? b.createdAt).getTime();
      return byTime !== 0 ? byTime : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
}

/**
 * Lessons add to what the bot knows; they never override the FAQs. The owner edits his FAQs whenever
 * the shop changes (delivery days, what comes in the box), and a lesson approved weeks earlier is a
 * second copy of text he keeps editing elsewhere: nothing re-checks it. Introduced as "true ... use
 * them like the FAQs above" it stood as an equal of the FAQ that had since been corrected, and the
 * bot answered with either (STALE-1 of the review of 7 Nov). So the order is fixed here, where the
 * contradiction is printed: where a lesson disagrees with an FAQ, the FAQ is current and the lesson
 * is out of date. (A product's facts get the same sentence under the product: lib/sales/catalog.ts.)
 *
 * The owner's own instructions are NOT ranked here. His example (the lesson that gives the shop's
 * number, approved over the prompt line that promises a colleague) is a lesson meant to win over
 * them, and whether it may is his question, not a rule this file may settle.
 *
 * This is also what "Approve anyway" means on the lessons page: the owner has corrected the FAQ or
 * the facts so that nothing disagrees any more; until he has, the source wins whatever he approves.
 */
export const GENERAL_LESSONS_HEADER =
  "Answers the owner gave customers himself. They are true for the whole shop and they add to the FAQs above, never override them: " +
  "where one of them disagrees with an FAQ, the FAQ is current and wins, and the answer is out of date.";

/**
 * The whole-shop lessons as a prompt section, or null when there are none — so a bot without
 * lessons gets exactly the prompt it had before lessons existed.
 */
export function formatGeneralLessons(lessons: readonly PromptLesson[]): string | null {
  const general = renderable(lessons).filter((lesson) => lesson.sku === null);
  if (general.length === 0) return null;
  return [GENERAL_LESSONS_HEADER, ...general.map((lesson) => `Q: ${oneLine(lesson.question)}\nA: ${oneLine(lesson.answer)}`)].join("\n\n");
}

/**
 * The product lessons, by sku as the lesson stores it, each as one "Q: … A: …" line for under that
 * product's facts. Empty when there are none.
 */
export function lessonLinesBySku(lessons: readonly PromptLesson[]): Map<string, string[]> {
  const bySku = new Map<string, string[]>();
  for (const lesson of renderable(lessons)) {
    if (lesson.sku === null) continue;
    const line = `Q: ${oneLine(lesson.question)} A: ${oneLine(lesson.answer)}`;
    const lines = bySku.get(lesson.sku);
    if (lines) lines.push(line);
    else bySku.set(lesson.sku, [line]);
  }
  return bySku;
}
