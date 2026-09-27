import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { WRITER_MODEL, decide, generateStructured, mapLimit } from "@/lib/competitors/models";
import { AD_QUESTIONS, AdVariants, type StoredAdAnalysis } from "@/lib/competitors/schemas";
import { latestInsight } from "@/lib/competitors/insights";

/**
 * Recreate or improve: Gemini 2.5 Pro writes new ads for one of OUR products, modelled on a winning
 * competitor ad and/or the latest winners-vs-losers report. Each variant is then put through the same
 * Jev judgements used on competitor ads (hook strength, offer clarity, local feel…), so the owner sees
 * the variants scored on the scale that separated winners from losers — before spending a lari.
 *
 * Truth rule, same as the bot's: a variant may only claim what our product description says and only
 * quote our real price. Competitor claims are patterns to borrow, not facts about our camera.
 */

const JEV_CHECK = {
  unsupportedClaim: {
    type: "noul",
    instructions: "Does the ad promise anything that is NOT supported by the product facts (a feature, gift, included item, warranty, delivery or payment term, or a different price)?",
    criteria: {
      true: "It promises at least one thing the product facts do not state.",
      false: "Every promise in it is backed by the product facts.",
    },
  },
  hookStrength: AD_QUESTIONS.hookStrength,
  offerClarity: AD_QUESTIONS.offerClarity,
  localFeel: AD_QUESTIONS.localFeel,
  showsPrice: AD_QUESTIONS.showsPrice,
  hookType: AD_QUESTIONS.hookType,
  primaryAngle: AD_QUESTIONS.primaryAngle,
} as const;

const SAME_PRODUCT = {
  sameProduct: {
    type: "noul",
    instructions: "Is this ad advertising exactly `product` (not one of `otherProducts`)?",
    criteria: {
      true: "The product shown and its claims match `product`.",
      false: "It advertises one of the other products, several products, or it is unclear.",
    },
  },
} as const;

/** Which of Jev's product types count as "the same kind of camera" as one of our product categories. */
const OWN_TYPES_BY_CATEGORY: Record<string, string[]> = {
  solar: ["solar_4g", "sim_4g"],
  "4g": ["sim_4g", "solar_4g"],
  wifi: ["wifi_outdoor", "wifi_indoor"],
  car: ["dash_cam"],
};

export type IdeaVariant = AdVariants["variants"][number] & {
  jev?: { unsupportedClaim?: number; hookStrength: number; offerClarity: number; localFeel: number; showsPrice: number; hookType: string; primaryAngle: string };
};

export async function productChoices() {
  return prisma.product.findMany({
    where: { isActive: true, archivedAt: null },
    select: { sku: true, name: true, nameKa: true, salePriceGel: true, kind: true },
    orderBy: [{ kind: "asc" }, { name: "asc" }],
  });
}

export async function generateIdeas(args: { productSku: string; sourceAdId?: string | null; instructions?: string | null }): Promise<{ id: string } | { error: string }> {
  const product = await prisma.product.findUnique({
    where: { sku: args.productSku },
    select: { id: true, sku: true, name: true, nameKa: true, description: true, salePriceGel: true, freeDelivery: true, kind: true, category: true },
  });
  if (!product) return { error: "Product not found." };

  // What we may truthfully say: the product row, the offers (kits) that contain it, and the claims
  // TNLU's own ads for this kind of camera already make publicly (Gemini's reading of them).
  const offers = await prisma.product.findMany({
    where: { kind: "bundle", isActive: true, archivedAt: null, bundleComponents: { some: { productId: product.id } } },
    select: { name: true, nameKa: true, salePriceGel: true, freeDelivery: true, bundleComponents: { select: { quantity: true, product: { select: { name: true } } } } },
  });
  // Sibling products (including inactive ones like the rotating solar camera) are named so neither
  // Gemini nor Jev borrows their features — a PTZ ad's "360° rotation" is not a fact about solar-4g.
  const siblings = await prisma.product.findMany({
    where: { id: { not: product.id }, kind: "item", archivedAt: null },
    select: { sku: true, name: true, nameKa: true, description: true },
  });
  const ownTypes = OWN_TYPES_BY_CATEGORY[product.category ?? ""] ?? [];
  const ownAds = ownTypes.length
    ? await prisma.competitorAd.findMany({ where: { source: "own", productType: { in: ownTypes }, analyzedAt: { not: null }, analysisError: null }, select: { analysis: true, body: true }, take: 30 })
    : [];
  // Jev decides, per own ad, whether it advertises THIS product — only those ads' claims count as facts.
  const sameProduct = await mapLimit(ownAds, 8, async (ad) => {
    const reading = (ad.analysis as StoredAdAnalysis | null)?.reading;
    const res = await decide(
      {
        product: { sku: product.sku, name: product.name, description: product.description },
        otherProducts: siblings.map((p) => ({ sku: p.sku, name: p.name, description: p.description })),
        ad: { productShown: reading?.productShown, productModel: reading?.productModel, claims: reading?.claims, text: ad.body?.slice(0, 800) },
      },
      SAME_PRODUCT,
    );
    return res.answers.sameProduct.noul >= 0.6 ? (reading?.claims ?? []) : [];
  });
  const ownClaims = [...new Set(sameProduct.flatMap((r) => (r.ok ? r.value : [])))].slice(0, 25);
  const facts = {
    product: product.nameKa ?? product.name,
    description: product.description,
    priceGel: Number(product.salePriceGel),
    freeDelivery: product.freeDelivery,
    offersContainingIt: offers.map((o) => ({
      name: o.nameKa ?? o.name,
      priceGel: Number(o.salePriceGel),
      freeDelivery: o.freeDelivery,
      contains: o.bundleComponents.map((c) => `${c.quantity}× ${c.product.name}`),
    })),
    claimsOurOwnAdsAlreadyMake: ownClaims,
    differentProductsDoNotBorrowFrom: siblings.map((p) => `${p.nameKa ?? p.name}${p.description ? ` — ${p.description}` : ""}`),
  };

  const source = args.sourceAdId
    ? await prisma.competitorAd.findUnique({
        where: { id: args.sourceAdId },
        select: { adArchiveId: true, body: true, title: true, analysis: true, tier: true, scoreDetail: true, page: { select: { name: true } } },
      })
    : null;
  const insight = await latestInsight();
  const winners = await prisma.competitorAd.findMany({
    where: { tier: "winner", analysisError: null, analyzedAt: { not: null }, page: { status: "competitor" } },
    orderBy: { score: "desc" },
    take: source ? 3 : 6,
    select: { adArchiveId: true, body: true, analysis: true, page: { select: { name: true } } },
  });

  const describe = (ad: { adArchiveId: string; body: string | null; analysis: unknown; page: { name: string } }) => {
    const a = ad.analysis as StoredAdAnalysis | null;
    return JSON.stringify({
      adArchiveId: ad.adArchiveId,
      advertiser: ad.page.name,
      text: ad.body?.slice(0, 900),
      hook: a?.reading.hook,
      scenes: a?.reading.timeline.slice(0, 12),
      voice: a?.reading.audio.voice,
      voiceover: a?.reading.audio.voiceoverTranscript,
      music: a?.reading.audio.music,
      offer: a?.reading.offer,
    });
  };

  const res = await generateStructured({
    schema: AdVariants,
    schemaName: "ad_variants",
    model: WRITER_MODEL(),
    maxTokens: 8_000,
    temperature: 0.7,
    system: `You write Facebook/Instagram ads for TNLU Security, a Georgian seller of security cameras that closes sales in Messenger.
Write natural, native Georgian (not translated-sounding), short and sales-driven. Hook in the first line / first 3 seconds.
TRUTH RULES: only claim what PRODUCT FACTS state — its description, the claims our own ads already make, and the offers that contain it (a gift or included item is only allowed when you are advertising that offer, at that offer's price). Quote only our real prices. Never copy a competitor's brand, logo, model name or exact wording — borrow the pattern, not the text.
Each variant must be meaningfully different (different hook and angle), and must say which winning patterns from the evidence it uses.`,
    user: `PRODUCT FACTS: ${JSON.stringify(facts)}

${source ? `RECREATE AND IMPROVE THIS COMPETITOR AD (${source.tier ?? "unrated"}, by ${source.page.name}):\n${describe({ ...source, page: source.page })}\n` : ""}
${insight ? `WHAT SEPARATES WINNERS FROM LOSERS (latest report):\n${JSON.stringify({ headline: insight.report.headline, differentiators: insight.report.differentiators, copyThis: insight.report.copyThis, avoidThis: insight.report.avoidThis, opportunities: insight.report.opportunities })}\n` : ""}
OTHER WINNING COMPETITOR ADS:
${winners.map(describe).join("\n")}

${args.instructions ? `OWNER'S INSTRUCTIONS: ${args.instructions}` : ""}`,
  });

  // Score each variant with the same Jev judgements used on competitor ads.
  const checked = await mapLimit(res.data.variants, 3, async (v) => {
    const j = await decide(
      { productFacts: facts, ad: { text: v.primaryText, headline: v.headline, ctaButton: v.cta, creativePlan: v.creativeBrief, videoScript: v.videoScript } },
      JEV_CHECK,
    );
    return {
      unsupportedClaim: j.answers.unsupportedClaim.noul,
      hookStrength: j.answers.hookStrength.score,
      offerClarity: j.answers.offerClarity.score,
      localFeel: j.answers.localFeel.noul,
      showsPrice: j.answers.showsPrice.noul,
      hookType: j.answers.hookType.choice,
      primaryAngle: j.answers.primaryAngle.choice,
    };
  });
  const variants: IdeaVariant[] = res.data.variants.map((v, i) => {
    const c = checked[i];
    return c?.ok ? { ...v, jev: c.value } : v;
  });

  const idea = await prisma.competitorAdIdea.create({
    data: {
      sourceAdId: args.sourceAdId ?? null,
      productSku: product.sku,
      model: res.model,
      instructions: args.instructions ?? null,
      variants: variants as unknown as Prisma.InputJsonValue,
    },
  });
  return { id: idea.id };
}

export async function listIdeas(take = 20) {
  const rows = await prisma.competitorAdIdea.findMany({ orderBy: { createdAt: "desc" }, take });
  return rows.map((r) => ({ ...r, variants: r.variants as unknown as IdeaVariant[] }));
}
