import type { KnowledgeSnapshot } from "./prompt";

/**
 * bot_faqs as numbered entries. The number is the entry's place in the stored list, so "FAQ 2" means
 * the second stored entry even when an entry before it is blank. A place is not an identity: Settings
 * can only add and remove FAQs, so removing an earlier one moves every later one, and a card that
 * contradicts an FAQ also keeps its question (core/conflictSource.ts finds it by that).
 *
 * Pure, and here rather than in snapshot.ts so that store.ts, which the reply path reads, can use it
 * without importing the snapshot loader.
 */
export function parseFaqs(value: unknown): KnowledgeSnapshot["faqs"] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry, index) => {
    if (!entry || typeof entry !== "object") return [];
    const { q, a } = entry as Record<string, unknown>;
    return typeof q === "string" && typeof a === "string" && q.trim() && a.trim() ? [{ n: index + 1, q: q.trim(), a: a.trim() }] : [];
  });
}
