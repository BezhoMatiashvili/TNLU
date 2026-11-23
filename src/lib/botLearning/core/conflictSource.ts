import type { LessonConflict } from "./decide";

/**
 * The FAQ a stored conflict names. An FAQ's number is its place in the stored list, and Settings can
 * only add and remove FAQs, so removing an earlier one moves every later one (SURF-3 of the review
 * of 7 Nov): a card blocked by "FAQ 10" then said nothing was left to contradict, or named another
 * FAQ. A conflict made by this build also carries the FAQ's question, and is found by that alone;
 * only a card an older build stored, which has none, is found by its place.
 */
export function faqOfConflict<T extends { n: number; q: string }>(conflict: Pick<LessonConflict, "ref" | "faqQuestion">, faqs: readonly T[]): T | undefined {
  if (conflict.faqQuestion !== undefined) {
    const wanted = conflict.faqQuestion.trim().toLowerCase();
    return faqs.find((faq) => faq.q.trim().toLowerCase() === wanted);
  }
  return faqs.find((faq) => String(faq.n) === conflict.ref);
}
