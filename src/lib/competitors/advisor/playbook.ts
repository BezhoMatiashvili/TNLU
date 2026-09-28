import { z } from "zod";
import { prisma } from "@/lib/db";
import { WRITER_MODEL, generateStructured, mapLimit } from "@/lib/competitors/models";
import { loadMarketAds, type MarketAd } from "@/lib/competitors/marketData";
import { getCustomerVoice } from "@/lib/competitors/customerVoice";
import { inSegment, resolveSegment } from "@/lib/competitors/labels";
import { buildOfferFacts, productTypeOf } from "@/lib/competitors/offerFacts";
import { HOOK_DEVICE, JEV_CREATIVE, Playbook, type OfferFacts, type Teardown } from "@/lib/competitors/taxonomy";
import { medianOf } from "@/lib/competitors/scoring";
import { adCard, type ToolRun } from "@/lib/competitors/advisor/tools";
import { compactStats, marketOverview, segmentEvidence } from "@/lib/competitors/advisor/intel";
import { applyEvidence, capConfidence, fillAbTest, recentCostPerConversation } from "@/lib/competitors/advisor/evidence";
import { failsTruth, judgeDraft, reliesOnUnconfirmed, type DraftJudgement } from "@/lib/competitors/advisor/judge";
import { clip } from "@/lib/competitors/advisor/readings";
import { clampArrays, unbounded } from "@/lib/competitors/advisor/schemaTools";

/**
 * "What ad should I make for product X?" as a structured Playbook (taxonomy §8).
 *
 * Code assembles the context (product facts, family stats for competitors and our own ads, winner
 * teardowns, the market snapshot, customer objections, our own ads' costs) — it does not depend on
 * which tools the research loop happened to call. WRITER_MODEL writes the playbook. Then code takes
 * over again: every evidence number is overwritten by statKey and every strength capped by its
 * computed grade; market and A/B numbers are code-filled; each hook and script goes through Jev's
 * JEV_TRUTH against OfferFacts (one batched rewrite of the failures, then drop + flag) and each hook
 * is scored on thumb-stop and relevance and sorted.
 */

type Hook = Playbook["hooks"][number];
type Script = Playbook["scripts"][number];

export type LineCheck = { index: number; judgement: DraftJudgement | null; status: "ok" | "regenerated" | "warning" | "unchecked"; notes: string[] };
export type PlaybookChecks = {
  hooks: LineCheck[];
  scripts: LineCheck[];
  dropped: { kind: "hook" | "script"; text: string; reason: string }[];
  regenerated: number;
  /** Evidence rows whose strength code lowered, and other corrections code made. */
  corrections: string[];
  warnings: string[];
  context: { productType: string | null; segment: string; competitorWinners: number; ownAds: number; teardowns: number };
};

export type PlaybookContext = {
  facts: OfferFacts;
  productType: string | null;
  segmentLabel: string;
  evidence: Awaited<ReturnType<typeof segmentEvidence>>;
  market: { competitorAdsSeen: number; priceMinGel: number | null; priceMedianGel: number | null; priceMaxGel: number | null; pricedAdsN: number; priceType: string | null };
  winners: ReturnType<typeof adCard>[];
  teardowns: { adArchiveId: string; advertiser: string; teardown: Partial<Teardown> }[];
  ownAds: ReturnType<typeof adCard>[];
  ownCost: ReturnType<typeof recentCostPerConversation>;
  voice: Awaited<ReturnType<typeof getCustomerVoice>>;
  /** D's market overview, trimmed to what a writer uses. */
  overview: Record<string, unknown> | null;
};

/** Competitor single-camera prices of one product type: one price per creative family (its lowest). */
export function marketPrices(ads: Pick<MarketAd, "familyKey" | "productType" | "price">[], productType: string | null) {
  const byFamily = new Map<string, number>();
  for (const ad of ads) {
    if (ad.price === null || (productType && ad.productType !== productType)) continue;
    byFamily.set(ad.familyKey, Math.min(ad.price, byFamily.get(ad.familyKey) ?? Infinity));
  }
  const prices = [...byFamily.values()];
  return {
    priceMinGel: prices.length ? Math.min(...prices) : null,
    priceMedianGel: medianOf(prices),
    priceMaxGel: prices.length ? Math.max(...prices) : null,
    pricedAdsN: prices.length,
  };
}

export async function buildPlaybookContext(sku: string): Promise<PlaybookContext> {
  const facts = await buildOfferFacts(sku);
  const product = await prisma.product.findUnique({ where: { sku }, select: { category: true, name: true, nameKa: true, description: true, bundleComponents: { select: { product: { select: { category: true, name: true, description: true } } } } } });
  const typeSource = product?.bundleComponents[0]?.product ?? product;
  const productType = typeSource ? productTypeOf(typeSource) : null;
  const segment = resolveSegment(productType);
  const [evidence, competitorAds, ownAll, voice, overview] = await Promise.all([
    segmentEvidence(productType),
    loadMarketAds("ad_library"),
    loadMarketAds("own"),
    getCustomerVoice({ productType }),
    marketOverview({ productType }).catch(() => null),
  ]);
  // The market page's price landscape for our exact product type, else the same rule computed here.
  const landscape = overview?.prices.find((p) => p.productType === productType) ?? null;
  const computed = marketPrices(competitorAds.filter((a) => inSegment(segment, a.productType)), productType);
  const inSeg = competitorAds.filter((a) => inSegment(segment, a.productType) && (a.analysis.v2 || a.analysis.v1));
  const winners = inSeg.filter((a) => a.tier === "winner").sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  const ownAds = ownAll
    .filter((a) => a.own && inSegment(segment, a.productType))
    .sort((a, b) => (a.own!.costIndex ?? 99) - (b.own!.costIndex ?? 99) || (a.own!.costPerConversation ?? 99) - (b.own!.costPerConversation ?? 99));
  // Teardowns of winners in the family, competitors' and our own best (at most 6).
  const teardownRows = await prisma.competitorAd.findMany({
    where: { id: { in: [...winners, ...ownAds.filter((a) => a.tier === "winner")].map((a) => a.id) }, teardownAt: { not: null } },
    select: { adArchiveId: true, teardown: true, page: { select: { name: true } } },
    take: 6,
  });
  return {
    facts,
    productType,
    segmentLabel: segment.label,
    evidence,
    market: {
      competitorAdsSeen: inSeg.length,
      ...(landscape ? { priceMinGel: landscape.minGel, priceMedianGel: landscape.medianGel, priceMaxGel: landscape.maxGel, pricedAdsN: landscape.n } : computed),
      priceType: productType,
    },
    winners: winners.slice(0, 8).map(adCard),
    teardowns: teardownRows.map((t) => {
      const td = t.teardown as Teardown;
      return { adArchiveId: t.adArchiveId, advertiser: t.page.name, teardown: { creativeDna: td.creativeDna, verdict: td.verdict, mechanisms: td.mechanisms, hook: td.hook, steal: td.steal } };
    }),
    ownAds: ownAds.slice(0, 10).map(adCard),
    ownCost: recentCostPerConversation(
      ownAll.filter((a) => a.own).map((a) => ({ spend: a.own!.spend, conversations: a.own!.conversations, lastDay: a.startDate ? new Date(a.startDate.getTime() + a.lifetimeDays * 86_400_000).toISOString().slice(0, 10) : null })),
    ),
    voice,
    overview: overview
      ? {
          totals: overview.totals,
          prices: overview.prices.map((p) => ({ productType: p.productType, n: p.n, minGel: p.minGel, medianGel: p.medianGel, maxGel: p.maxGel, note: p.note })),
          shareOfVoice: overview.shareOfVoice.slice(0, 6),
          scaling: overview.launches.scaling.slice(0, 5),
          offerTerms: overview.offerTerms,
          hookDevices: overview.hookDevices,
          archetypes: overview.archetypes,
          angles: overview.angles,
          channels: overview.channels,
          format: overview.format,
          evergreen: overview.evergreen.slice(0, 5).map((e) => ({ name: e.name, adArchiveIds: e.adArchiveIds.slice(0, 2), spanDays: e.spanDays, launches: e.launches, hookDevice: e.hookDevice })),
          whitespace: overview.whitespace,
          caveats: overview.caveats,
        }
      : null,
  };
}

const SYSTEM = `You are a senior direct-response creative strategist writing the ad playbook for TNLU, a small Georgian online shop that sells security cameras through Facebook/Instagram ads. Ads open a Messenger chat, where the sale closes; the courier delivers.

TRUTH (hard rules — every line is machine-checked against productFacts, and failing lines are rewritten or dropped):
- Claim only what productFacts.facts states. Never claim anything in productFacts.notTrue (a sibling product's features). Never promise a term listed in productFacts.needsOwnerConfirmation — put it in offer.needsOwnerConfirmation instead.
- Prices: only productFacts.priceGel or an offer's price. Gifts or included items only when advertising that offer at its price.
- Competitor ads are patterns to borrow, never facts about our camera. Never copy a competitor's brand, logo, model name or exact wording.
- If a strong idea needs footage we do not have (night footage, app live view, a real installation), put it in visualBrief.assetsToShoot — never fake it with stock or another brand's footage.

EVIDENCE:
- Statistics come from the given stats rows only; reference them by statKey (the feature key). Code overwrites every number and caps strength by the computed grade, so do not inflate. One advertiser's template is anecdotal whatever its percentages.
- Competitor winners are inferred from behaviour (kept running, duplicated); our own ads are real money — for our market, trust own-ad evidence first.
- Cite example ads by adArchiveId.

GEORGIAN: every Georgian line must be natural, native Georgian as a Georgian seller would say it — short, spoken, no calques or machine-translated phrasing. Standard spelling (მეხსიერების ბარათი; შესაძენად). The first second must stop a muted scroller and say whose problem this is.

FORMAT: 3-5 distinct hooks (different devices), 1-2 complete scripts (≤ 10 beats, 15-35 s, Georgian VO + English gloss), a shootable visual brief, one A/B test that changes ONE variable. Keep English fields short and concrete.`;

function contextBlock(ctx: PlaybookContext, question: string, strategistAnswer: string | null, gathered: ToolRun[]): string {
  // Market, stats, own ads and customer voice are already in the context above; of the research only
  // the ads the strategist opened one by one add something (and every token is paid twice — two writers).
  const extras = gathered
    .filter((g) => g.ok && g.name === "get_ad")
    .slice(0, 4)
    .map((g) => `get_ad: ${clip(g.output, 1_800)}`)
    .join("\n");
  return [
    `OWNER'S QUESTION: ${question}`,
    `PRODUCT FACTS (productFacts): ${JSON.stringify(ctx.facts)}`,
    `SEGMENT: ${ctx.segmentLabel}`,
    `MARKET (code-computed; single-camera prices of ${ctx.market.priceType ?? "this segment"}, one per creative family): ${JSON.stringify(ctx.market)}`,
    ctx.overview ? `MARKET OVERVIEW (shares are over creative families, with k/n): ${clip(JSON.stringify(ctx.overview), 9_000)}` : "",
    `COMPETITOR STATS (winners vs the rest, per creative family): ${JSON.stringify(compactStats(ctx.evidence.competitors))}`,
    `OUR OWN ADS STATS (real cost per conversation): ${JSON.stringify(compactStats(ctx.evidence.own))}`,
    `COMPETITOR WINNERS IN THIS FAMILY: ${JSON.stringify(ctx.winners)}`,
    `WINNER TEARDOWNS: ${JSON.stringify(ctx.teardowns)}`,
    `OUR OWN ADS IN THIS FAMILY (best period-adjusted cost first): ${JSON.stringify(ctx.ownAds)}`,
    `OUR RECENT COST PER CONVERSATION: ${JSON.stringify(ctx.ownCost)}`,
    `CUSTOMER VOICE (what buyers in our chats object to): ${JSON.stringify({ chats: ctx.voice.chats, objections: ctx.voice.objections.slice(0, 8), useCases: ctx.voice.useCases.slice(0, 6), lines: ctx.voice.lines, notes: ctx.voice.notes })}`,
    strategistAnswer ? `THE STRATEGIST'S WRITTEN ANSWER (stay consistent with it): ${clip(strategistAnswer, 6_000)}` : "",
    extras ? `MORE RESEARCH FROM THIS CONVERSATION:\n${extras}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

function hookAd(h: Hook) {
  return { kind: "video ad opening (first 3 seconds, sound off)", firstSecondVisual: h.firstSecondVisual, lineKa: h.lineKa, lineEn: h.lineEn, onScreenTextKa: h.onScreenTextKa };
}
function scriptAd(s: Script) {
  return {
    kind: "complete video ad",
    primaryText: s.primaryTextKa,
    headline: s.headlineKa,
    button: s.cta,
    voiceOver: s.beats.map((b) => b.voKa).filter(Boolean).join(" "),
    onScreenText: s.beats.map((b) => b.onScreenTextKa).filter(Boolean).join(" | "),
    visuals: clip(s.beats.map((b) => b.visual).join(" / "), 1_500),
  };
}

/**
 * What the writer fills: the Playbook minus every field code computes (market numbers, evidence k/n and
 * distinct sources, the offer's price, the A/B sample size and budget). Asking a model for numbers that
 * are overwritten anyway wastes tokens — and Anthropic's strict mode rejects a schema with more than 16
 * nullable parameters, which the full Playbook has (18).
 */
const EvidenceDraft = Playbook.shape.evidence.element.omit({ winnersK: true, winnersN: true, othersK: true, othersN: true, distinctSources: true });
export const PlaybookDraft = Playbook.omit({ productSku: true }).extend({
  market: Playbook.shape.market.omit({ competitorAdsSeen: true, priceMinGel: true, priceMedianGel: true, priceMaxGel: true, pricedAdsN: true }).describe("Market patterns and white space (code adds the numbers)."),
  evidence: z.array(EvidenceDraft).max(8).describe("The evidence the recommendation rests on, strongest first. Reference stats rows by statKey; code fills the counts."),
  offer: Playbook.shape.offer.omit({ priceGel: true }).describe("Offer and price recommendation (code adds the price from productFacts)."),
  abTest: Playbook.shape.abTest.omit({ minConversationsPerVariant: true, budgetPerVariant: true }).describe("The A/B test to run first (code adds sample size and budget)."),
});
export type PlaybookDraft = z.infer<typeof PlaybookDraft>;

// Even unbounded, the whole draft is "too large a grammar" for the provider, so it is written in two
// halves in parallel — strategy and creative — from the same context, and merged by code.
const StrategyDraft = PlaybookDraft.pick({ summary: true, market: true, evidence: true, strategy: true, offer: true, placements: true, avoid: true, abTest: true, confidence: true, caveats: true });
const CreativeDraft = PlaybookDraft.pick({ hooks: true, scripts: true, visualBrief: true });

/** A written draft as a full Playbook, with every code-computed field empty until correctPlaybook fills it. */
export function fromDraft(draft: PlaybookDraft, sku: string): Playbook {
  return {
    ...draft,
    productSku: sku,
    market: { ...draft.market, competitorAdsSeen: 0, priceMinGel: null, priceMedianGel: null, priceMaxGel: null, pricedAdsN: 0 },
    evidence: draft.evidence.map((e) => ({ ...e, winnersK: null, winnersN: null, othersK: null, othersN: null, distinctSources: null })),
    offer: { ...draft.offer, priceGel: null },
    abTest: { ...draft.abTest, minConversationsPerVariant: 0, budgetPerVariant: null },
  };
}

const Rewrite = z.object({
  hooks: z.array(Playbook.shape.hooks.element).max(5).describe("The rewritten hooks, same order as asked; empty if none were asked."),
  scripts: z.array(Playbook.shape.scripts.element).max(2).describe("The rewritten scripts, same order as asked; empty if none were asked."),
});

type Judged = { judgement: DraftJudgement | null; cost: number };

async function judgeAll(facts: OfferFacts, hooks: Hook[], scripts: Script[]): Promise<{ hooks: Judged[]; scripts: Judged[]; cost: number }> {
  const jobs = [...hooks.map((h) => hookAd(h)), ...scripts.map((s) => scriptAd(s))];
  const res = await mapLimit(jobs, 6, (ad) => judgeDraft(facts, ad));
  const judged: Judged[] = res.map((r) => (r.ok ? { judgement: r.value.judgement, cost: r.value.cost } : { judgement: null, cost: 0 }));
  return { hooks: judged.slice(0, hooks.length), scripts: judged.slice(hooks.length), cost: judged.reduce((s, j) => s + j.cost, 0) };
}

const truthNotes = (j: DraftJudgement | null) =>
  !j
    ? ["Jev could not check this line — review it by hand."]
    : [
        ...(j.unsupportedClaim >= 0.5 ? [`may promise something our facts do not back (${Math.round(j.unsupportedClaim * 100)}%)`] : []),
        ...(j.borrowsOtherProduct >= 0.5 ? [`may claim a sibling product's feature (${Math.round(j.borrowsOtherProduct * 100)}%)`] : []),
        ...(reliesOnUnconfirmed(j) ? [`relies on a term the owner has not confirmed (${Math.round(j.unconfirmedTerm * 100)}%) — do not ship until confirmed`] : []),
      ];

/** A hook device outside HOOK_DEVICE (writers sometimes use a STATS key) mapped back onto it. */
export function normalizeDevice(device: string, lineKa: string): string {
  if (Object.hasOwn(HOOK_DEVICE.criteria, device)) return device;
  if (/question|problem/.test(device)) return /\?\s*$/.test(lineKa.split(/[.!]/)[0] ?? "") || lineKa.includes("?") ? "direct_question" : "problem_scene";
  if (/camera|incident|cctv/.test(device)) return "caught_on_camera";
  if (/price|deal|discount/.test(device)) return "price_or_deal";
  if (/demo/.test(device)) return "demo_in_action";
  if (/greet|seller|unbox/.test(device)) return /unbox/.test(device) ? "unboxing_reveal" : "seller_greeting";
  return "other";
}
const normalizeArchetype = (a: string) => (Object.hasOwn(JEV_CREATIVE.creativeArchetype.criteria, a) ? a : "other");

/** Code's corrections to a written playbook, before the Jev checks. Pure; exported for tests. */
export function correctPlaybook(pb: Playbook, ctx: Pick<PlaybookContext, "facts" | "market" | "evidence" | "ownCost">, knownAdIds: Set<string>): { playbook: Playbook; corrections: string[] } {
  const corrections: string[] = [];
  const evidence = applyEvidence(pb.evidence, ctx.evidence.rows);
  evidence.forEach((row, i) => {
    if (row.strength !== pb.evidence[i]!.strength) corrections.push(`"${clip(row.finding, 80)}": strength ${pb.evidence[i]!.strength} → ${row.strength} (computed grade).`);
  });
  const ids = (list: string[]) => list.filter((id) => knownAdIds.has(id));
  const offerNames = new Map(ctx.facts.offers.map((o) => [o.name.toLowerCase(), o]));
  const offer = offerNames.get(pb.offer.recommended.toLowerCase());
  let recommended = pb.offer.recommended;
  let priceGel: number | null = offer ? offer.priceGel : ctx.facts.priceGel;
  if (!offer && !/alone|only|ცალკე|product/i.test(recommended) && recommended.toLowerCase() !== ctx.facts.name.toLowerCase()) {
    corrections.push(`Recommended offer "${clip(recommended, 60)}" is not one of our offers — replaced with the product alone at ${ctx.facts.priceGel} ₾.`);
    recommended = "product alone";
    priceGel = ctx.facts.priceGel;
  }
  const needs = [...new Set([...ctx.facts.needsOwnerConfirmation, ...pb.offer.needsOwnerConfirmation])].slice(0, 4);
  const confidence = capConfidence(pb.confidence, evidence);
  if (confidence !== pb.confidence) corrections.push(`Confidence ${pb.confidence} → ${confidence}: the evidence does not support more.`);
  return {
    playbook: {
      ...pb,
      productSku: ctx.facts.sku,
      market: {
        ...pb.market,
        competitorAdsSeen: ctx.market.competitorAdsSeen,
        priceMinGel: ctx.market.priceMinGel,
        priceMedianGel: ctx.market.priceMedianGel,
        priceMaxGel: ctx.market.priceMaxGel,
        pricedAdsN: ctx.market.pricedAdsN,
      },
      evidence: evidence.map((row) => ({ ...row, exampleAdIds: ids(row.exampleAdIds) })),
      hooks: pb.hooks.map((h) => ({ ...h, device: normalizeDevice(h.device, h.lineKa), basedOnAdIds: ids(h.basedOnAdIds) })),
      scripts: pb.scripts.map((sc) => ({ ...sc, archetype: normalizeArchetype(sc.archetype) })),
      offer: { ...pb.offer, recommended, priceGel, needsOwnerConfirmation: needs },
      abTest: fillAbTest(pb.abTest, ctx.ownCost),
      confidence,
    },
    corrections,
  };
}

export async function composePlaybook(args: {
  sku: string;
  question: string;
  strategistAnswer: string | null;
  gathered: ToolRun[];
  say: (msg: string) => Promise<void>;
  context?: PlaybookContext;
  /** What the turn has spent before the playbook, and its cap: the rewrite of failing lines is skipped past it. */
  budget?: { spentUsd: number; capUsd: number };
}): Promise<{ playbook: Playbook; checks: PlaybookChecks; costUsd: number; model: string }> {
  const ctx = args.context ?? (await buildPlaybookContext(args.sku));
  await args.say(`Writing the playbook with ${WRITER_MODEL()} from ${ctx.winners.length} competitor winners, ${ctx.ownAds.length} of our ads and ${ctx.voice.chats} customer chats…`);
  const user = contextBlock(ctx, args.question, args.strategistAnswer, args.gathered);
  // Unbounded for the provider's grammar compiler; the taxonomy's caps are applied right after.
  const [strategyPart, creativePart] = await Promise.all([
    generateStructured({
      schema: unbounded(StrategyDraft),
      schemaName: "ad_playbook_strategy",
      model: WRITER_MODEL(),
      system: `${SYSTEM}

THIS PART: the strategy half — summary, market patterns and white space, evidence rows, strategy, offer, placements, what to avoid, the A/B test (describe its variants in words: a hook device, an opening, an offer framing), confidence and caveats. Another writer produces the hooks, scripts and visual brief from the same research and the strategist's answer.`,
      user,
      maxTokens: 8_000,
      temperature: 0.6,
    }),
    generateStructured({
      schema: unbounded(CreativeDraft),
      schemaName: "ad_playbook_creative",
      model: WRITER_MODEL(),
      system: `${SYSTEM}

THIS PART: the creative half — 3-5 hooks, 1-2 complete scripts and the visual brief, following the strategist's answer. Another writer produces the evidence, offer and A/B test from the same research.`,
      user,
      maxTokens: 12_000,
      temperature: 0.7,
    }),
  ]);
  let cost = (strategyPart.cost ?? 0) + (creativePart.cost ?? 0);
  const written = { model: creativePart.model };

  const draft = clampArrays({ ...strategyPart.data, ...creativePart.data } as PlaybookDraft, PlaybookDraft);
  const allIds = [...new Set([...draft.evidence.flatMap((e) => e.exampleAdIds), ...draft.hooks.flatMap((h) => h.basedOnAdIds)])];
  const known = allIds.length
    ? await prisma.competitorAd.findMany({ where: { adArchiveId: { in: allIds } }, select: { adArchiveId: true } })
    : [];
  const { playbook: corrected, corrections } = correctPlaybook(fromDraft(draft, args.sku), ctx, new Set(known.map((k) => k.adArchiveId)));
  let hooks = corrected.hooks;
  let scripts = corrected.scripts;

  await args.say(`Checking ${hooks.length} hooks and ${scripts.length} scripts with Jev (truth, thumb-stop, native Georgian)…`);
  const judged = await judgeAll(ctx.facts, hooks, scripts);
  cost += judged.cost;
  const failing = (list: Judged[]) => list.map((j, i) => (j.judgement && failsTruth(j.judgement) ? i : -1)).filter((i) => i >= 0);
  let regenerated = 0;
  const failedHooks = failing(judged.hooks);
  const failedScripts = failing(judged.scripts);
  const status = { hooks: hooks.map((): LineCheck["status"] => "ok"), scripts: scripts.map((): LineCheck["status"] => "ok") };

  const overBudget = args.budget ? args.budget.spentUsd + cost >= args.budget.capUsd : false;
  if ((failedHooks.length || failedScripts.length) && overBudget) {
    corrections.push("The turn's cost cap was reached, so lines that failed the truth check were removed instead of rewritten.");
  }
  if ((failedHooks.length || failedScripts.length) && !overBudget) {
    await args.say(`Rewriting ${failedHooks.length + failedScripts.length} line(s) that failed the truth check…`);
    try {
      const rewritten = await generateStructured({
        schema: unbounded(Rewrite),
        schemaName: "playbook_rewrite",
        model: WRITER_MODEL(),
        system: SYSTEM,
        user: `PRODUCT FACTS (productFacts): ${JSON.stringify(ctx.facts)}

These parts of the playbook failed an automatic truth check against productFacts (they promise something the facts do not back, or borrow a sibling product's feature). Rewrite each one keeping its idea and device, using only productFacts. Return them in the same order.
HOOKS TO REWRITE: ${JSON.stringify(failedHooks.map((i) => hooks[i]))}
SCRIPTS TO REWRITE: ${JSON.stringify(failedScripts.map((i) => scripts[i]))}`,
        maxTokens: 12_000,
        temperature: 0.4,
      });
      cost += rewritten.cost ?? 0;
      const rewrite = { data: clampArrays(rewritten.data, Rewrite) };
      const newHooks = [...hooks];
      const newScripts = [...scripts];
      failedHooks.forEach((idx, k) => {
        const h = rewrite.data.hooks[k];
        if (h) newHooks[idx] = { ...h, basedOnAdIds: hooks[idx]!.basedOnAdIds };
      });
      failedScripts.forEach((idx, k) => {
        const s = rewrite.data.scripts[k];
        if (s) newScripts[idx] = s;
      });
      const rejudged = await judgeAll(
        ctx.facts,
        failedHooks.map((i) => newHooks[i]!),
        failedScripts.map((i) => newScripts[i]!),
      );
      cost += rejudged.cost;
      failedHooks.forEach((idx, k) => {
        judged.hooks[idx] = rejudged.hooks[k]!;
        status.hooks[idx] = "regenerated";
      });
      failedScripts.forEach((idx, k) => {
        judged.scripts[idx] = rejudged.scripts[k]!;
        status.scripts[idx] = "regenerated";
      });
      hooks = newHooks;
      scripts = newScripts;
      regenerated = failedHooks.length + failedScripts.length;
    } catch (err) {
      corrections.push(`The rewrite of failing lines did not complete (${err instanceof Error ? clip(err.message, 120) : "error"}); they are dropped.`);
    }
  }

  // Drop what still fails; keep the rest with their Jev scores. Hooks are sorted by thumb-stop + relevance.
  const dropped: PlaybookChecks["dropped"] = [];
  const keptHooks: { hook: Hook; check: LineCheck }[] = [];
  hooks.forEach((hook, i) => {
    const j = judged.hooks[i]!.judgement;
    if (j && failsTruth(j)) {
      dropped.push({ kind: "hook", text: hook.lineKa, reason: truthNotes(j).join("; ") });
      return;
    }
    keptHooks.push({ hook, check: { index: i, judgement: j, status: !j ? "unchecked" : reliesOnUnconfirmed(j) ? "warning" : status.hooks[i]!, notes: truthNotes(j) } });
  });
  keptHooks.sort((a, b) => (b.check.judgement ? b.check.judgement.thumbStop + b.check.judgement.hookRelevance : -1) - (a.check.judgement ? a.check.judgement.thumbStop + a.check.judgement.hookRelevance : -1));
  const keptScripts: { script: Script; check: LineCheck }[] = [];
  scripts.forEach((script, i) => {
    const j = judged.scripts[i]!.judgement;
    if (j && failsTruth(j)) {
      dropped.push({ kind: "script", text: script.name, reason: truthNotes(j).join("; ") });
      return;
    }
    keptScripts.push({ script, check: { index: i, judgement: j, status: !j ? "unchecked" : reliesOnUnconfirmed(j) ? "warning" : status.scripts[i]!, notes: truthNotes(j) } });
  });

  const warnings: string[] = [];
  if (dropped.length) warnings.push(`${dropped.length} line(s) still failed the truth check after a rewrite and were removed.`);
  if (!keptHooks.length) warnings.push("No hook passed the truth check — add the product's real specs (advisor notes) and ask again.");
  if (ctx.evidence.competitors.winnerAdvertisers <= 1 && ctx.evidence.competitors.winnersN > 0) {
    warnings.push("Every competitor winner in this segment comes from one advertiser: their pattern is one template, not a market rule.");
  }
  const caveats = [...corrected.caveats, ...(ctx.market.pricedAdsN < 3 ? [`Only ${ctx.market.pricedAdsN} competitor ad(s) in this product type show a price.`] : [])].slice(0, 6);

  const playbook: Playbook = { ...corrected, hooks: keptHooks.map((k) => k.hook), scripts: keptScripts.map((k) => k.script), caveats };
  return {
    playbook,
    checks: {
      hooks: keptHooks.map((k) => k.check),
      scripts: keptScripts.map((k) => k.check),
      dropped,
      regenerated,
      corrections,
      warnings,
      context: {
        productType: ctx.productType,
        segment: ctx.segmentLabel,
        competitorWinners: ctx.winners.length,
        ownAds: ctx.ownAds.length,
        teardowns: ctx.teardowns.length,
      },
    },
    costUsd: Math.round(cost * 10_000) / 10_000,
    model: written.model,
  };
}
