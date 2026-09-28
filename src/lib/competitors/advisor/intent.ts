import { decide, type ChoiceAnswer } from "@/lib/competitors/models";

/**
 * What the owner is asking for, decided by one cheap Jev request (≈0.4 s, <$0.001) before the
 * advisor starts: it chooses the answer's shape. "make_ad" gets a structured Playbook after the
 * research loop; the other two get a written answer only.
 */

export const INTENTS = ["make_ad", "question", "critique"] as const;
export type Intent = (typeof INTENTS)[number];

const INTENT_QUESTION = {
  type: "choice",
  instructions:
    "The owner of a small Georgian security-camera shop asks their ad advisor this question (Georgian or English). What do they want?",
  criteria: {
    make_ad:
      "Guidance to CREATE an ad: what ad, hook, script, video, offer, copy or format to make or test for a product; how to beat competitors with a new ad.",
    question:
      "Facts or analysis about the market: competitors, their ads, prices, trends, who is growing, what customers ask — not asking what to make.",
    critique:
      "A review of OUR existing ads or a draft: why one did well or badly, what to fix, how our ads compare.",
  },
} as const;

export type IntentAnswer = ChoiceAnswer<Intent>;

/** Below this probability the question is ambiguous: answer in writing rather than force a playbook. */
export const PLAYBOOK_MIN_PROBABILITY = 0.5;

/**
 * Pure: Jev's answer + the product the thread is about → the answer's shape. A playbook needs a
 * product (its truth rules are per product) and a confident "make an ad" reading.
 */
export function mapIntent(answer: IntentAnswer | null, productSku: string | null): { intent: Intent; playbook: boolean; needsProduct: boolean } {
  const intent: Intent = answer && INTENTS.includes(answer.choice) ? answer.choice : "question";
  const p = answer?.probabilities?.[intent] ?? answer?.confidence ?? (answer ? 1 : 0);
  const wantsAd = intent === "make_ad" && p >= PLAYBOOK_MIN_PROBABILITY;
  return { intent, playbook: wantsAd && productSku !== null, needsProduct: wantsAd && productSku === null };
}

export type ProductOption = { sku: string; label: string };

/**
 * One Jev request: the intent, and — when the owner did not pick a product — which of ours the
 * question is about ("none" when it is about the market in general). Never throws: a Jev outage
 * falls back to a written answer about the selected product.
 */
export async function classifyQuestion(
  question: string,
  products: ProductOption[],
  selectedSku: string | null,
): Promise<{ answer: IntentAnswer | null; productSku: string | null; cost: number }> {
  const productCriteria: Record<string, string> = { none: "No particular product, or several / the market in general." };
  for (const p of products) productCriteria[p.sku] = p.label;
  try {
    const res = await decide(
      { question: question.slice(0, 2_000), ourProducts: products.map((p) => p.label) },
      selectedSku
        ? { intent: INTENT_QUESTION }
        : { intent: INTENT_QUESTION, product: { type: "choice", instructions: "Which of the shop's products is the question about?", criteria: productCriteria } },
    );
    const answers = res.answers as { intent: IntentAnswer; product?: ChoiceAnswer<string> };
    let productSku = selectedSku;
    if (!productSku && answers.product && answers.product.choice !== "none") {
      const p = answers.product.probabilities?.[answers.product.choice] ?? answers.product.confidence ?? 1;
      if (p >= 0.5 && products.some((x) => x.sku === answers.product!.choice)) productSku = answers.product.choice;
    }
    return { answer: answers.intent, productSku, cost: res.cost ?? 0 };
  } catch {
    return { answer: null, productSku: selectedSku, cost: 0 };
  }
}
