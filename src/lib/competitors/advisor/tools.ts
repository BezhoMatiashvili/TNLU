import { prisma } from "@/lib/db";
import { toToolSchema, type ToolDefinition } from "@/lib/competitors/models";
import { loadMarketAds, type MarketAd } from "@/lib/competitors/marketData";
import { getCustomerVoice } from "@/lib/competitors/customerVoice";
import { computeSegmentStats, latestInsight } from "@/lib/competitors/insights";
import { inSegment, resolveSegment } from "@/lib/competitors/labels";
import { buildOfferFacts, priceSource } from "@/lib/competitors/offerFacts";
import { mergedCutsPerTenSec, type Teardown } from "@/lib/competitors/taxonomy";
import type { VideoMeasurements } from "@/lib/competitors/media";
import { compactStats, competitorProfile, marketOverview } from "@/lib/competitors/advisor/intel";
import { describeJudgement, failsTruth, judgeDraft, reliesOnUnconfirmed } from "@/lib/competitors/advisor/judge";
import { recentCostPerConversation } from "@/lib/competitors/advisor/evidence";
import {
  claimsOf,
  clip,
  compactAnswers,
  durationOf,
  hookOf,
  readAnalysis,
  summaryOf,
  transcriptOf,
  v1ReadingOf,
  type Reading,
} from "@/lib/competitors/advisor/readings";
import { TOOL_ARGS, clampLimit, isToolName, parseToolArgs, type ToolArgs, type ToolName } from "@/lib/competitors/advisor/toolSchemas";

/**
 * The advisor's read-only tools over the database. Each returns compact JSON (long texts clipped,
 * every count with its n) and never throws: a failure comes back as a sentence the model can act on.
 * Nothing here writes, and nothing exposes a customer's name, phone or address — customer voice is
 * labels plus scrubbed LLM summaries (customerVoice.ts).
 */

export type ToolRun = { name: string; args: unknown; ok: boolean; output: string; summary: string; ms: number };

const MAX_OUTPUT = 16_000;

function jsonOut(value: unknown): string {
  const text = JSON.stringify(value);
  return text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}…(truncated — ask for less, e.g. a smaller limit or one ad at a time)` : text;
}

const round = (v: number | null | undefined, dp = 2) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10 ** dp) / 10 ** dp);
const pct = (v: number | null | undefined) => (v === null || v === undefined ? null : Math.round(v * 1000) / 10);

// ─── descriptions the model reads ────────────────────────────────────────────────────────

const DESCRIPTIONS: Record<ToolName, string> = {
  list_products:
    "Our own catalog: every active product and offer (bundle) with SKU, names, price in GEL, stock and description. Start here to know what TNLU sells.",
  market_overview:
    "The competitor market for a product segment: competitors, live ads, single-camera price distribution with n, offer-term shares, hook/angle/archetype/format shares, video length, share of voice, launch velocity, evergreen concepts.",
  search_ads:
    "Find analysed ads (competitors' or our own) by product segment, tier, hook device, archetype, angle, channel, advertiser or text. Returns compact cards: id (cite as [[ad:<id>]]), advertiser, tier, days running, copies, concept launches, hook (Georgian + English), archetype, angle, offer, prices, CTA, format, summary; our own ads also carry real spend, conversations, cost per conversation, cost index, hook and hold rates.",
  get_ad:
    "Everything about one ad: the full reading (hook, beats, on-screen text, transcript, demos, proof, offer, CTA, claims, objections, language issues), Jev's judgements, the winner teardown if any, why it got its tier, and real metrics for our own ads.",
  winning_patterns:
    "Counted statistics: which yes/no features winners have more or less often than the rest, per product segment — k/n for both groups, difference in points, Fisher p, distinct advertisers (or own-ad families) behind the winners, and a code-computed evidence grade (anecdotal/weak/moderate/strong). source=ad_library for competitors (default), own for our ads.",
  own_ad_performance:
    "Our own ads with real money: spend, conversations, cost per conversation, period-adjusted cost index (1.0 = typical for its time; lower is better), tier, CTR, hook rate, hold rate, average watch %, and how each opens (hook device, archetype, angle).",
  customer_voice:
    "What real customers in our Messenger chats ask and object to, per product segment: objection and use-case shares (with chat counts and order rates), outcome counts, conversion, and a few scrubbed example lines. Never contains names or phone numbers.",
  competitor_profile: "One competitor's profile: what it sells, its strategy, its ads and how they perform.",
  latest_report: "The latest written 'what makes an ad win' report (headline, differentiators with evidence, do/avoid, opportunities, pricing).",
  offer_facts:
    "The ONLY source of truth for what TNLU may claim about a product: facts (with sources), price and priceSource, offers, notTrue (features of sibling products we must never claim), payOnDelivery / warranty / installation status, and needsOwnerConfirmation (terms that must not be promised yet).",
  check_copy:
    "Jev checks a draft line or ad copy for one of our products: truth against offer_facts (unsupported claim, borrowed feature, unconfirmed term, each a probability) and thumb-stop, hook relevance, native Georgian, offer strength and CTA clarity (0-3). Use it to improve your own Georgian copy before recommending it.",
};

export const TOOL_DEFINITIONS: ToolDefinition[] = (Object.keys(TOOL_ARGS) as ToolName[]).map((name) => ({
  name,
  description: DESCRIPTIONS[name],
  parameters: toToolSchema(TOOL_ARGS[name]),
}));

// ─── shared ad views ─────────────────────────────────────────────────────────────────────

function offerOf(r: Reading) {
  const o = r.v2?.offerCopy?.offer;
  if (o) {
    return {
      prices: o.prices.map((p) => `${p.amountGel} ₾ ${p.kind === "current" ? "" : `(${p.kind}) `}for ${p.item}`).slice(0, 4),
      discountPct: o.discountPercent,
      payment: o.payment,
      gifts: o.gifts,
      freeDelivery: o.freeDelivery,
      warrantyMonths: o.warrantyMonths,
      installation: o.installation,
      urgency: o.urgency === "none" ? null : o.urgency,
    };
  }
  const v1 = v1ReadingOf(r);
  return v1 ? { prices: v1.offer.pricesGel.map((p) => `${p} ₾`), discountPct: v1.offer.discountPercent, terms: v1.offer.terms.slice(0, 6) } : null;
}

/** One ad as a search result. */
export function adCard(ad: MarketAd) {
  const hook = hookOf(ad.analysis);
  const j = ad.jev;
  return {
    id: ad.id,
    adArchiveId: ad.adArchiveId,
    advertiser: ad.pageName,
    source: ad.source,
    productType: ad.productType,
    tier: ad.tier,
    active: ad.isActive,
    daysRunning: Math.round(ad.lifetimeDays),
    copies: ad.collationCount,
    conceptLaunches: ad.concept?.launches ?? null,
    format: ad.displayFormat,
    durationSec: ad.measurements?.durationSec ?? durationOf(ad.analysis),
    hookKa: clip(hook.ka, 160),
    hookEn: clip(hook.en, 200),
    hookDevice: j?.creative.hookDevice.choice ?? null,
    archetype: j?.creative.creativeArchetype.choice ?? null,
    angle: j?.message.primaryAngle.choice ?? null,
    channel: j?.offer.conversionChannel.choice ?? null,
    offer: offerOf(ad.analysis),
    singleCameraPrices: ad.singlePrices,
    cta: ad.ctaType,
    summary: clip(summaryOf(ad.analysis), 320),
    ...(ad.own
      ? {
          realMetrics: {
            spendUsd: round(ad.own.spend),
            conversations: ad.own.conversations,
            costPerConversationUsd: ad.own.costPerConversation,
            costIndex: round(ad.own.costIndex),
            hookRatePct: pct(ad.own.hookRate),
            holdRatePct: pct(ad.own.holdRate),
          },
        }
      : {}),
  };
}

function searchableText(ad: MarketAd): string {
  const t = transcriptOf(ad.analysis);
  const hook = hookOf(ad.analysis);
  return [ad.body, ad.pageName, summaryOf(ad.analysis), t.ka, t.en, hook.ka, hook.en].filter(Boolean).join("\n").toLowerCase();
}

const TIER_ORDER: Record<string, number> = { winner: 0, average: 1, new: 2, loser: 3 };

async function searchAds(args: ToolArgs<"search_ads">) {
  const sources: ("ad_library" | "own")[] = args.source === "ad_library" || args.source === "own" ? [args.source] : ["ad_library", "own"];
  const ads = (await Promise.all(sources.map((s) => loadMarketAds(s)))).flat();
  const segment = args.productType ? resolveSegment(args.productType) : null;
  const text = args.text?.toLowerCase();
  const advertiser = args.advertiser?.toLowerCase();
  const hits = ads.filter(
    (ad) =>
      (ad.analysis.v2 || ad.analysis.v1) &&
      (!segment || inSegment(segment, ad.productType)) &&
      (!args.tier || ad.tier === args.tier) &&
      (!args.hookDevice || ad.jev?.creative.hookDevice.choice === args.hookDevice) &&
      (!args.archetype || ad.jev?.creative.creativeArchetype.choice === args.archetype) &&
      (!args.angle || ad.jev?.message.primaryAngle.choice === args.angle) &&
      (!args.channel || ad.jev?.offer.conversionChannel.choice === args.channel) &&
      (!advertiser || ad.pageName.toLowerCase().includes(advertiser)) &&
      (!text || searchableText(ad).includes(text)),
  );
  hits.sort((a, b) => (TIER_ORDER[a.tier ?? ""] ?? 4) - (TIER_ORDER[b.tier ?? ""] ?? 4) || (b.score ?? 0) - (a.score ?? 0) || b.lifetimeDays - a.lifetimeDays);
  const limit = clampLimit(args.limit);
  const filters = Object.entries(args).filter(([k]) => k !== "limit").length;
  return {
    value: {
      matched: hits.length,
      shown: Math.min(limit, hits.length),
      segment: segment?.label ?? "all cameras",
      note: "Competitor tiers are inferred from behaviour (days running, copies, relaunches); our own ads' tiers come from real cost per conversation.",
      ...(hits.length === 0 && filters > 1 ? { hint: "No ad matches ALL these filters. Search again with fewer filters (use \"any\" or leave filters out)." } : {}),
      ads: hits.slice(0, limit).map(adCard),
    },
    summary: `${hits.length} ads matched, ${Math.min(limit, hits.length)} shown`,
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function getAd(args: ToolArgs<"get_ad">) {
  const ad = await prisma.competitorAd.findFirst({
    where: UUID.test(args.id) ? { id: args.id } : { adArchiveId: args.id },
    select: {
      id: true, adArchiveId: true, source: true, tier: true, score: true, scoreDetail: true, productType: true, isActive: true,
      startDate: true, lastDeliveryDate: true, stoppedAt: true, collationCount: true, platforms: true, displayFormat: true,
      ctaType: true, ctaText: true, title: true, body: true, landingDomain: true, analysis: true, analysisVersion: true,
      measurements: true, realMetrics: true, teardown: true, teardownModel: true,
      page: { select: { name: true } },
      concept: { select: { launches: true, adCount: true, spanDays: true, tier: true } },
    },
  });
  if (!ad) return { value: { error: `No ad with id ${args.id}. Use an id from search_ads.` }, summary: "not found" };
  const r = readAnalysis(ad.analysis, ad.analysisVersion);
  const c = r.v2?.creative;
  const o = r.v2?.offerCopy;
  const v1 = v1ReadingOf(r);
  const m = ad.measurements as VideoMeasurements | null;
  const teardown = ad.teardown as Teardown | null;
  const detail = ad.scoreDetail as { reason?: string } | null;
  const reading = c || o
    ? {
        hook: c
          ? {
              firstSecond: c.hook.firstFrame.description,
              captionText: c.hook.firstFrame.captionText,
              footageText: c.hook.firstFrame.diegeticText,
              first3sSpoken: c.hook.first3s.spoken,
              first3sEnglish: c.hook.first3s.spokenEnglish ?? c.hook.first3s.captionEnglish,
              whatHappens: c.hook.first3s.whatHappens,
              patternInterrupts: c.hook.patternInterrupts,
            }
          : null,
        beats: c?.beats.map((b) => clip(`${b.startSec ?? "–"}-${b.endSec ?? "–"}s ${b.purpose}/${b.shotType}: ${b.visual}${b.onScreenText ? ` | text: ${b.onScreenText}` : ""}${b.speech ? ` | says: ${b.speech}` : ""}`, 260)),
        onScreenText: c?.textElements.slice(0, 12).map((t) => `${t.kind}: ${clip(t.text, 120)}`),
        audio: c ? { voice: c.audio.voiceType, language: c.audio.voiceLanguage, music: c.audio.musicMood, transcript: clip(c.audio.transcript, 700), transcriptEnglish: clip(c.audio.transcriptEnglish, 700) } : null,
        people: c ? { presenter: c.people.presenterType, faceIn2s: c.people.faceInFirst2s, looksLocal: c.people.lookLocal } : null,
        setting: c?.setting.primary,
        product: c ? { shown: c.product.shown, firstVisibleSec: c.product.firstVisibleSec, firstFootageSec: c.product.firstFootageSec } : null,
        demonstrations: c?.demonstrations.map((d) => `${d.feature} (${d.evidence}): ${d.how}`),
        proof: c?.proof.map((p) => `${p.type} (${p.form}): ${clip(p.detail, 100)}`),
        otherBrands: c?.branding.otherBrands,
        offer: offerOf(r),
        cta: o ? { text: o.cta.text, english: o.cta.english, channels: o.cta.channels, keywordToSend: o.cta.keywordToSend } : null,
        claims: o?.claims.slice(0, 12).map((cl) => `${cl.category}: ${cl.claim}`),
        specConflicts: o?.specs.conflicts,
        objectionsAnswered: o?.objections.map((ob) => `${ob.objection}: ${clip(ob.quote, 140)}`),
        languageIssues: o?.copy.languageIssues.map((l) => `${l.quote} → ${l.correction ?? "?"} (${l.issue})`),
        summary: summaryOf(r),
      }
    : v1
      ? {
          hook: v1.hook,
          scenes: v1.timeline.slice(0, 10).map((s) => clip(`${s.startSec ?? "–"}-${s.endSec ?? "–"}s ${s.shot}${s.onScreenText ? ` | text: ${s.onScreenText}` : ""}${s.speech ? ` | says: ${s.speech}` : ""}`, 240)),
          audio: { voice: v1.audio.voice, transcriptEnglish: clip(v1.audio.voiceoverEnglish, 700), music: v1.audio.music },
          offer: offerOf(r),
          claims: claimsOf(r).map((x) => x.claim).slice(0, 12),
          summary: v1.summary,
          note: "Old (v1) reading: fewer details were recorded for this ad.",
        }
      : null;
  return {
    value: {
      id: ad.id,
      adArchiveId: ad.adArchiveId,
      advertiser: ad.page.name,
      source: ad.source,
      productType: r.v2?.decisions.offer.productType.choice ?? ad.productType,
      tier: ad.tier,
      tierReason: clip(detail?.reason, 240),
      active: ad.isActive,
      started: ad.startDate.toISOString().slice(0, 10),
      lastDelivery: ad.lastDeliveryDate?.toISOString().slice(0, 10) ?? null,
      copies: ad.collationCount,
      concept: ad.concept,
      platforms: ad.platforms,
      format: ad.displayFormat,
      measured: m ? { durationSec: m.durationSec, aspect: m.aspect, cutsPer10s: mergedCutsPerTenSec(m.cuts, m.durationSec), loudnessLufs: m.loudnessLufs } : null,
      headline: ad.title,
      button: ad.ctaText ?? ad.ctaType,
      landingDomain: ad.landingDomain,
      text: clip(ad.body, 1_500),
      reading,
      jev: r.v2 ? { creative: compactAnswers(r.v2.decisions.creative), message: compactAnswers(r.v2.decisions.message), offer: compactAnswers(r.v2.decisions.offer) } : null,
      teardown: teardown
        ? { dna: teardown.creativeDna, verdict: teardown.verdict, mechanisms: teardown.mechanisms, hook: teardown.hook, steal: teardown.steal, improve: teardown.improve, risks: teardown.risks }
        : null,
      realMetrics: ad.source === "own" ? ad.realMetrics : undefined,
    },
    summary: `${ad.page.name} · ${ad.tier ?? "untiered"}`,
  };
}

async function ownAdPerformance(args: ToolArgs<"own_ad_performance">) {
  const all = (await loadMarketAds("own")).filter((a) => a.own);
  const segment = args.productType ? resolveSegment(args.productType) : null;
  const ads = segment ? all.filter((a) => inSegment(segment, a.productType)) : all;
  const extra = await prisma.competitorAd.findMany({
    where: { id: { in: ads.map((a) => a.id) } },
    select: { id: true, realMetrics: true, rawSnapshot: true },
  });
  const extraById = new Map(extra.map((e) => [e.id, e]));
  const rows = ads
    .map((a) => {
      const m = (extraById.get(a.id)?.realMetrics ?? {}) as { ctr?: number | null; avgWatchPct?: number | null; firstDay?: string | null; lastDay?: string | null };
      const name = (extraById.get(a.id)?.rawSnapshot as { name?: string } | null)?.name ?? null;
      const hook = hookOf(a.analysis);
      return {
        id: a.id,
        adArchiveId: a.adArchiveId,
        name: clip(name, 60),
        productType: a.productType,
        tier: a.tier,
        ran: m.firstDay ? `${m.firstDay} → ${m.lastDay ?? "?"}` : null,
        spendUsd: round(a.own!.spend),
        conversations: a.own!.conversations,
        costPerConversationUsd: a.own!.costPerConversation,
        costIndex: round(a.own!.costIndex),
        ctrPct: m.ctr ?? null,
        hookRatePct: pct(a.own!.hookRate),
        holdRatePct: pct(a.own!.holdRate),
        avgWatchPct: m.avgWatchPct ?? null,
        format: a.displayFormat,
        aspect: a.aspect,
        hookDevice: a.jev?.creative.hookDevice.choice ?? null,
        archetype: a.jev?.creative.creativeArchetype.choice ?? null,
        angle: a.jev?.message.primaryAngle.choice ?? null,
        hookKa: clip(hook.ka, 120),
        hookEn: clip(hook.en, 160),
      };
    })
    .sort((x, y) => (x.costIndex ?? 99) - (y.costIndex ?? 99) || (x.costPerConversationUsd ?? 99) - (y.costPerConversationUsd ?? 99));
  const cost = recentCostPerConversation(
    rows.map((r) => ({ spend: r.spendUsd ?? 0, conversations: r.conversations, lastDay: r.ran?.split(" → ")[1] ?? null })),
  );
  const untyped = segment ? all.filter((a) => !a.productType).length : 0;
  return {
    value: {
      segment: segment?.label ?? "all our ads",
      ads: rows.length,
      totalSpendUsd: round(rows.reduce((s, r) => s + (r.spendUsd ?? 0), 0)),
      totalConversations: rows.reduce((s, r) => s + r.conversations, 0),
      recentCostPerConversationUsd: cost.costPerConversation,
      recentWindow: `${cost.window === "recent" ? "last 180 days" : "all time"}, ${cost.ads} ads, ${cost.conversations} conversations`,
      notes: [
        "Costs drift with the season and the account: compare costIndex (1.0 = typical for its time, lower = cheaper), not raw cost across years.",
        "Cost per conversation is not cost per order: hiding the price can buy cheap but empty chats.",
        ...(untyped ? [`${untyped} of our ads have no product type yet and are not in this segment.`] : []),
      ],
      rows: rows.slice(0, 25),
    },
    summary: `${rows.length} own ads`,
  };
}

async function listProducts() {
  const products = await prisma.product.findMany({
    where: { isActive: true, archivedAt: null },
    select: {
      sku: true, name: true, nameKa: true, kind: true, category: true, salePriceGel: true, freeDelivery: true, stockQty: true, description: true,
      bundleComponents: { select: { quantity: true, product: { select: { name: true, stockQty: true } } } },
    },
    orderBy: [{ kind: "asc" }, { name: "asc" }],
  });
  return {
    value: {
      priceSource: priceSource(),
      products: products.map((p) => {
        const stock = p.kind === "bundle"
          ? p.bundleComponents.length ? Math.min(...p.bundleComponents.map((c) => Math.floor(Math.max(0, c.product.stockQty) / c.quantity))) : 0
          : p.stockQty;
        return {
          sku: p.sku,
          name: p.name,
          nameKa: p.nameKa,
          kind: p.kind,
          category: p.category,
          priceGel: Number(p.salePriceGel),
          ...(p.kind === "bundle" ? { freeDelivery: p.freeDelivery, contains: p.bundleComponents.map((c) => `${c.quantity}× ${c.product.name}`) } : {}),
          inStock: stock > 0,
          stock,
          description: clip(p.description, 300),
        };
      }),
      note: "Claims about a product must come from offer_facts(sku), not from this list alone.",
    },
    summary: `${products.length} products`,
  };
}

async function checkCopy(args: ToolArgs<"check_copy">) {
  const facts = await buildOfferFacts(args.productSku);
  const { judgement } = await judgeDraft(facts, { primaryText: args.primaryText, headline: args.headline ?? null, script: args.script ?? null, button: "SEND_MESSAGE" });
  const problems = describeJudgement(judgement);
  return {
    value: {
      judgement,
      scales: "thumbStop, hookRelevance, nativeGeorgianQuality, offerStrength, ctaClarity: 0-3 (2+ is good). Truth fields: probability 0-1 (≥0.5 fails).",
      verdict: failsTruth(judgement) ? "fails the truth check — rewrite using only offer_facts" : reliesOnUnconfirmed(judgement) ? "relies on an unconfirmed term — remove it" : problems.length ? "usable, but improve" : "ok",
      problems,
    },
    summary: failsTruth(judgement) ? "truth check failed" : `thumb-stop ${judgement.thumbStop}/3, native ${judgement.nativeGeorgianQuality}/3`,
  };
}

// ─── dispatch ────────────────────────────────────────────────────────────────────────────

type Result = { value: unknown; summary: string };

async function execute(name: ToolName, args: unknown): Promise<Result> {
  switch (name) {
    case "list_products":
      return listProducts();
    case "market_overview": {
      const a = args as ToolArgs<"market_overview">;
      return { value: await marketOverview({ productType: a.productType ?? null }), summary: `market · ${a.productType ?? "all"}` };
    }
    case "search_ads":
      return searchAds(args as ToolArgs<"search_ads">);
    case "get_ad":
      return getAd(args as ToolArgs<"get_ad">);
    case "winning_patterns": {
      const a = args as ToolArgs<"winning_patterns">;
      const stats = await computeSegmentStats({ productType: a.productType ?? null, source: a.source === "own" ? "own" : "ad_library" });
      return { value: compactStats(stats), summary: `${stats.winnersN} winners vs ${stats.othersN} · ${stats.features.length} features` };
    }
    case "own_ad_performance":
      return ownAdPerformance(args as ToolArgs<"own_ad_performance">);
    case "customer_voice": {
      const a = args as ToolArgs<"customer_voice">;
      const voice = await getCustomerVoice({ productType: a.productType ?? null });
      return { value: voice, summary: `${voice.chats} chats` };
    }
    case "competitor_profile": {
      const a = args as ToolArgs<"competitor_profile">;
      const profile = await competitorProfile(a.advertiser);
      return { value: profile ?? { error: `No competitor matches "${a.advertiser}".` }, summary: profile ? "profile" : "not found" };
    }
    case "latest_report": {
      const insight = await latestInsight();
      if (!insight) return { value: { error: "No report has been generated yet." }, summary: "none" };
      return { value: { createdAt: insight.createdAt.toISOString().slice(0, 10), adCount: insight.adCount, report: insight.report }, summary: `report of ${insight.createdAt.toISOString().slice(0, 10)}` };
    }
    case "offer_facts": {
      const a = args as ToolArgs<"offer_facts">;
      const facts = await buildOfferFacts(a.sku);
      return { value: facts, summary: `${facts.facts.length} facts, ${facts.needsOwnerConfirmation.length} unconfirmed` };
    }
    case "check_copy":
      return checkCopy(args as ToolArgs<"check_copy">);
  }
}

/** "search_ads(productType=solar_4g, tier=winner)" — what the UI shows while a tool runs. */
export function describeCall(name: string, args: unknown): string {
  const parts = Object.entries((args ?? {}) as Record<string, unknown>)
    .filter(([k]) => k !== "primaryText" && k !== "script")
    .map(([k, v]) => `${k}=${typeof v === "string" ? clip(v, 40) : JSON.stringify(v)}`);
  return `${name}(${parts.join(", ")})`;
}

/** Runs one tool call from the model. Never throws. */
export async function runTool(name: string, argsJson: string): Promise<ToolRun> {
  const started = Date.now();
  if (!isToolName(name)) {
    return { name, args: null, ok: false, output: `Unknown tool "${name}". Available: ${Object.keys(TOOL_ARGS).join(", ")}.`, summary: "unknown tool", ms: 0 };
  }
  const parsed = parseToolArgs(name, argsJson);
  if (!parsed.ok) return { name, args: argsJson, ok: false, output: parsed.error, summary: "invalid arguments", ms: 0 };
  try {
    const res = await execute(name, parsed.args);
    return { name, args: parsed.args, ok: true, output: jsonOut(res.value), summary: res.summary, ms: Date.now() - started };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { name, args: parsed.args, ok: false, output: `The ${name} tool failed: ${clip(message, 300)}. Try other tools or answer with what you have.`, summary: "failed", ms: Date.now() - started };
  }
}
