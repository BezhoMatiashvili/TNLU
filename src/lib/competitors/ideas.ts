import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { WRITER_MODEL, generateStructured, mapLimit } from "@/lib/competitors/models";
import { AdVariants } from "@/lib/competitors/schemas";
import { latestInsight } from "@/lib/competitors/insights";
import { UnknownProductError, buildOfferFacts } from "@/lib/competitors/offerFacts";
import { judgeDraft, type DraftJudgement } from "@/lib/competitors/advisor/judge";
import { clip, hookOf, readAnalysis, summaryOf, transcriptOf, v1ReadingOf } from "@/lib/competitors/advisor/readings";

/**
 * Recreate or improve: WRITER_MODEL writes new ads for one of OUR products, modelled on a winning
 * competitor ad and/or the latest winners-vs-losers report. Each variant is then judged by Jev the
 * way competitor ads are — thumb-stop, hook relevance, native Georgian, offer strength, CTA clarity —
 * plus the three truth checks against OfferFacts, so the owner sees before spending a lari whether a
 * line promises something our product facts do not back.
 *
 * Truth rule, same as the bot's: a variant may only claim what OfferFacts states and quote our real
 * prices. Competitor claims are patterns to borrow, not facts about our camera.
 */

/** Jev's scores of a variant. Rows written before taxonomy v2 carry the old keys (hookStrength, localFeel…). */
export type IdeaJev = Partial<DraftJudgement> & {
  hookStrength?: number;
  offerClarity?: number;
  localFeel?: number;
  showsPrice?: number;
  hookType?: string;
  primaryAngle?: string;
};

export type IdeaVariant = AdVariants["variants"][number] & { jev?: IdeaJev };

export async function productChoices() {
  return prisma.product.findMany({
    where: { isActive: true, archivedAt: null },
    select: { sku: true, name: true, nameKa: true, salePriceGel: true, kind: true },
    orderBy: [{ kind: "asc" }, { name: "asc" }],
  });
}

type DescribedAd = { adArchiveId: string; body: string | null; analysis: unknown; analysisVersion: number | null; page: { name: string } };

function describe(ad: DescribedAd): string {
  const r = readAnalysis(ad.analysis, ad.analysisVersion);
  const v1 = v1ReadingOf(r);
  const t = transcriptOf(r);
  return JSON.stringify({
    adArchiveId: ad.adArchiveId,
    advertiser: ad.page.name,
    text: clip(ad.body, 900),
    hook: hookOf(r),
    summary: summaryOf(r),
    scenes: r.v2?.creative?.beats.slice(0, 10).map((b) => `${b.startSec ?? "–"}-${b.endSec ?? "–"}s ${b.purpose}: ${b.visual}${b.speech ? ` | says: ${b.speech}` : ""}`) ?? v1?.timeline.slice(0, 10),
    voiceover: clip(t.ka ?? t.en, 800),
    offer: r.v2?.offerCopy?.offer ?? v1?.offer ?? null,
  });
}

const AD_SELECT = { adArchiveId: true, body: true, analysis: true, analysisVersion: true, tier: true, page: { select: { name: true } } } as const;

export async function generateIdeas(args: { productSku: string; sourceAdId?: string | null; instructions?: string | null }): Promise<{ id: string } | { error: string }> {
  let facts;
  try {
    facts = await buildOfferFacts(args.productSku);
  } catch (err) {
    if (err instanceof UnknownProductError) return { error: "Product not found." };
    throw err;
  }

  const source = args.sourceAdId ? await prisma.competitorAd.findUnique({ where: { id: args.sourceAdId }, select: AD_SELECT }) : null;
  const insight = await latestInsight();
  const winners = await prisma.competitorAd.findMany({
    where: { tier: "winner", analysisError: null, analyzedAt: { not: null }, page: { status: "competitor" } },
    orderBy: { score: "desc" },
    take: source ? 3 : 6,
    select: AD_SELECT,
  });

  const res = await generateStructured({
    schema: AdVariants,
    schemaName: "ad_variants",
    model: WRITER_MODEL(),
    maxTokens: 8_000,
    temperature: 0.7,
    system: `You write Facebook/Instagram ads for TNLU Security, a Georgian seller of security cameras that closes sales in Messenger.
Write natural, native Georgian (not translated-sounding), short and sales-driven. Hook in the first line / first 3 seconds.
TRUTH RULES: claim only what PRODUCT FACTS state (facts[]); never anything in notTrue (a sibling product's features); never promise a term in needsOwnerConfirmation. Quote only our real prices; a gift or included item only when advertising that offer at its price. Never copy a competitor's brand, logo, model name or exact wording — borrow the pattern, not the text.
Each variant must be meaningfully different (different hook and angle), and must say which winning patterns from the evidence it uses.`,
    user: `PRODUCT FACTS: ${JSON.stringify(facts)}

${source ? `RECREATE AND IMPROVE THIS COMPETITOR AD (${source.tier ?? "unrated"}, by ${source.page.name}):\n${describe(source)}\n` : ""}
${insight ? `WHAT SEPARATES WINNERS FROM LOSERS (latest report):\n${JSON.stringify({ headline: insight.report.headline, differentiators: insight.report.differentiators, copyThis: insight.report.copyThis, avoidThis: insight.report.avoidThis, opportunities: insight.report.opportunities })}\n` : ""}
OTHER WINNING COMPETITOR ADS:
${winners.map(describe).join("\n")}

${args.instructions ? `OWNER'S INSTRUCTIONS: ${args.instructions}` : ""}`,
  });

  // Judge each variant on the same scales as competitor ads, plus the truth checks.
  const checked = await mapLimit(res.data.variants, 3, (v) =>
    judgeDraft(facts, { primaryText: v.primaryText, headline: v.headline, button: v.cta, creativePlan: v.creativeBrief, videoScript: v.videoScript }),
  );
  const variants: IdeaVariant[] = res.data.variants.map((v, i) => {
    const c = checked[i];
    return c?.ok ? { ...v, jev: c.value.judgement } : v;
  });

  const idea = await prisma.competitorAdIdea.create({
    data: {
      sourceAdId: args.sourceAdId ?? null,
      productSku: facts.sku,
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
