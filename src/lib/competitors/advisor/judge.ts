import { decide, defineQuestions } from "@/lib/competitors/models";
import { JEV_CREATIVE, JEV_OFFER, JEV_TRUTH, type OfferFacts } from "@/lib/competitors/taxonomy";

/**
 * Jev on OUR copy: the three truth checks against OfferFacts plus the attention / offer scales the
 * winning ads are judged on — one request, ≈0.4 s, <$0.001. Used by the advisor's check_copy tool,
 * the playbook post-check, ideas and the pre-flight checker, so a line is held to the same bar
 * wherever it was written.
 */

export const DRAFT_QUESTIONS = defineQuestions({
  ...JEV_TRUTH,
  thumbStop: JEV_CREATIVE.thumbStop,
  hookRelevance: JEV_CREATIVE.hookRelevance,
  nativeGeorgianQuality: JEV_CREATIVE.nativeGeorgianQuality,
  offerStrength: JEV_OFFER.offerStrength,
  ctaClarity: JEV_OFFER.ctaClarity,
});

export type DraftJudgement = {
  unsupportedClaim: number;
  borrowsOtherProduct: number;
  unconfirmedTerm: number;
  /** 0–3 scale positions. */
  thumbStop: number;
  hookRelevance: number;
  nativeGeorgianQuality: number;
  offerStrength: number;
  ctaClarity: number;
};

/** A line fails the truth check when Jev thinks it more likely than not promises something unbacked. */
export const TRUTH_THRESHOLD = 0.5;
export const failsTruth = (j: Pick<DraftJudgement, "unsupportedClaim" | "borrowsOtherProduct">) =>
  j.unsupportedClaim >= TRUTH_THRESHOLD || j.borrowsOtherProduct >= TRUTH_THRESHOLD;
export const reliesOnUnconfirmed = (j: Pick<DraftJudgement, "unconfirmedTerm">) => j.unconfirmedTerm >= TRUTH_THRESHOLD;

const round = (v: number, dp: number) => Math.round(v * 10 ** dp) / 10 ** dp;

/**
 * `ad` is whatever describes the copy: { primaryText, headline, cta, script } for a draft, or
 * { firstSecondVisual, lineKa, lineEn, onScreenTextKa } for a hook. Throws on a Jev failure.
 */
export async function judgeDraft(facts: OfferFacts, ad: Record<string, unknown>): Promise<{ judgement: DraftJudgement; cost: number }> {
  // The facts travel whole: Jev must see notTrue and needsOwnerConfirmation to answer the truth questions.
  const res = await decide({ productFacts: facts, ad }, DRAFT_QUESTIONS);
  const a = res.answers;
  return {
    judgement: {
      unsupportedClaim: round(a.unsupportedClaim.noul, 2),
      borrowsOtherProduct: round(a.borrowsOtherProduct.noul, 2),
      unconfirmedTerm: round(a.unconfirmedTerm.noul, 2),
      thumbStop: round(a.thumbStop.score, 1),
      hookRelevance: round(a.hookRelevance.score, 1),
      nativeGeorgianQuality: round(a.nativeGeorgianQuality.score, 1),
      offerStrength: round(a.offerStrength.score, 1),
      ctaClarity: round(a.ctaClarity.score, 1),
    },
    cost: res.cost ?? 0,
  };
}

/** Plain-English reading of a judgement, for a model or the owner. */
export function describeJudgement(j: DraftJudgement): string[] {
  const out: string[] = [];
  if (j.unsupportedClaim >= TRUTH_THRESHOLD) out.push(`promises something our product facts do not back (${Math.round(j.unsupportedClaim * 100)}%)`);
  if (j.borrowsOtherProduct >= TRUTH_THRESHOLD) out.push(`claims a feature of a different product (${Math.round(j.borrowsOtherProduct * 100)}%)`);
  if (j.unconfirmedTerm >= TRUTH_THRESHOLD) out.push(`relies on a term the owner has not confirmed (${Math.round(j.unconfirmedTerm * 100)}%)`);
  if (j.nativeGeorgianQuality < 2) out.push(`Georgian reads as non-native (${j.nativeGeorgianQuality}/3)`);
  if (j.ctaClarity < 2) out.push(`next step unclear (${j.ctaClarity}/3)`);
  return out;
}
