import { z } from "zod";

/**
 * What the model returns: one call per sitting (Extraction), and for a lesson about to go live
 * without the owner one more (Generalisation).
 *
 * No length or range limits here on purpose. Structured outputs do not enforce them, and the SDK
 * turns them into client-side validation that fails the WHOLE reply: one over-long answer would
 * throw away every other lesson of the sitting. Lengths and ranges are checked per lesson in
 * core/decide.ts instead.
 *
 * The model cites line numbers; it never copies the owner's words. Code takes the words from the
 * database rows (core/decide.ts), so a spelling the model "fixed" can never be shown as a quote.
 */

/** The topics the model can flag on a lesson: the first twelve of RISKS in core/lint.ts. */
export const TOUCHES = [
  "price",
  "discount_or_gift",
  "payment",
  "delivery_time",
  "stock_or_variant",
  "warranty_or_returns",
  "contact_or_callback",
  "link_or_media",
  "order_process",
  "third_party",
  "number_or_spec",
  "working_hours",
] as const;
export type Touch = (typeof TOUCHES)[number];

export const IGNORE_REASONS = ["courtesy", "order_specific", "personal_deal", "moment_only", "media_or_link", "unclear"] as const;
export type IgnoreReason = (typeof IGNORE_REASONS)[number];

export const LESSON_KINDS = ["fact", "policy", "manner"] as const;
export type LessonKind = (typeof LESSON_KINDS)[number];

export const RELATIONS = ["bot_did_not_know", "bot_said_differently", "bot_said_same", "no_bot_answer"] as const;
export type Relation = (typeof RELATIONS)[number];

export const CONFLICT_SOURCES = ["faq", "product", "rule", "lesson"] as const;
export type ConflictSource = (typeof CONFLICT_SOURCES)[number];

export const LessonCandidate = z.object({
  question: z.string(),
  answer: z.string(),
  sku: z.string().nullable(),
  skuEvidenceLine: z.number().int().nullable(),
  kind: z.enum(LESSON_KINDS),
  ownerLines: z.array(z.number().int()),
  customerLine: z.number().int().nullable(),
  botLine: z.number().int().nullable(),
  relation: z.enum(RELATIONS),
  ownerAddsContent: z.boolean(),
  touches: z.array(z.enum(TOUCHES)),
  timeLimited: z.boolean(),
  customerSpecific: z.boolean(),
  alreadyKnown: z.object({ where: z.enum(["none", "faq", "product", "lesson"]), ref: z.string().nullable() }),
  conflicts: z.array(z.object({ with: z.enum(CONFLICT_SOURCES), ref: z.string(), why: z.string() })),
  sameAsLessonId: z.string().nullable(),
  confidence: z.number(),
});
export type LessonCandidate = z.infer<typeof LessonCandidate>;

export const IgnoredLines = z.object({
  ownerLines: z.array(z.number().int()),
  reason: z.enum(IGNORE_REASONS),
  note: z.string(),
});
export type IgnoredLines = z.infer<typeof IgnoredLines>;

export const Extraction = z.object({
  lessons: z.array(LessonCandidate),
  ignored: z.array(IgnoredLines),
});
export type Extraction = z.infer<typeof Extraction>;

/**
 * The second look at a lesson that would go live by itself. It asks what "is this what the owner
 * said" cannot: would it still be true for another customer next month, and for the right product.
 */
export const Generalisation = z.object({
  /** Every claim of the answer is in the owner's lines. */
  supported: z.boolean(),
  /** What the answer, or the question's wording, says that the owner's lines do not. */
  addedClaims: z.array(z.string()),
  /** Right for a different customer asking the same thing a month from now. */
  generalizes: z.boolean(),
  /** Depends on something that changes within weeks: a promotion, stock, what an ad shows. */
  staleRisk: z.boolean(),
  /** The owner's lines could be about another product than the one the lesson is filed under. */
  wrongProductRisk: z.boolean(),
  note: z.string(),
});
export type Generalisation = z.infer<typeof Generalisation>;

/** Every check clean, or the lesson waits for the owner. */
export function passesGeneralisation(g: Generalisation): boolean {
  return g.supported && g.addedClaims.length === 0 && g.generalizes && !g.staleRisk && !g.wrongProductRisk;
}
