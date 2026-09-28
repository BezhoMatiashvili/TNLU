import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { enforceArchiveCap, loadCreativeFiles } from "@/lib/competitors/archive";
import { parseStoredAnalysis } from "@/lib/competitors/adDetail";
import {
  MIN_USEFUL_EDGE,
  chooseVideoThumb,
  imageDimensions,
  imageForModel,
  makeThumb,
  measureVideo,
  thumbAspect as thumbAspectOf,
  visualHash as visualHashOf,
  type KeyFrame,
  type VideoMeasurements,
} from "@/lib/competitors/media";
import {
  ModelError,
  READER_MODEL,
  READER_REASONING,
  VISION_MODEL,
  decide,
  defineQuestions,
  generateStructured,
  mapLimit,
  type ContentPart,
  type UsageDetail,
} from "@/lib/competitors/models";
import { GATE_QUESTIONS, PAGE_QUESTIONS, type AdReading } from "@/lib/competitors/schemas";
import {
  CREATIVE_READER_SYSTEM,
  CreativeReading,
  JEV_CREATIVE,
  JEV_MESSAGE,
  JEV_OFFER,
  OFFER_READER_SYSTEM,
  OfferCopyReading,
  PRODUCT_TYPE_V2,
  copyMetrics,
  mergedCutsPerTenSec,
  type StoredAdAnalysisV2,
} from "@/lib/competitors/taxonomy";
import { scoreAds } from "@/lib/competitors/scoring";

/**
 * The analysis stages of a scan, cheapest first so the expensive ones only see what deserves them:
 *
 *   1. gateAds       — Jev reads each new ad's TEXT (≈0.4s, ≈$0.0002) and decides whether it sells a
 *                      camera. A gadget shop's plasma pen or a retailer's phone never reaches Gemini.
 *   2. classifyPages — Jev decides, from the camera-matching ads it has, whether an advertiser is a
 *                      competitor and what kind (specialist vs gadget shop vs retailer).
 *   3. analyzeAd     — taxonomy v2 (taxonomy.ts): the creative is archived, measured (ffmpeg), WATCHED by
 *                      Gemini (call A: hook, beats, audio, people, demos, proof…), its offer and copy READ
 *                      (call B: prices, CTA, claims, specs, objections…), then JUDGED by Jev in three
 *                      themed requests. Gemini = facts, Jev = judgements, code = counts.
 *   4. rescoreAll    — recompute every ad's performance tier from observed behaviour (scoring.ts).
 */

/** Relevance at or above this counts as "sells a camera". */
export const RELEVANT_AT = 0.5;

const clip = (text: string | null | undefined, max: number) => (text ? (text.length > max ? `${text.slice(0, max)}…` : text) : null);
const round4 = (n: number) => Math.round(n * 10_000) / 10_000;

// ─── 1. text gate ────────────────────────────────────────────────────────────────────────

/** The gate uses the v2 product types (adds solar_wifi) so segments match the v2 analysis from the start. */
const GATE_V2 = defineQuestions({ relevant: GATE_QUESTIONS.relevant, productType: PRODUCT_TYPE_V2 });

export async function gateAds(limit = 400): Promise<{ gated: number; relevant: number; failed: number; cost: number }> {
  const ads = await prisma.competitorAd.findMany({
    where: { relevance: null, source: "ad_library" },
    select: { id: true, body: true, title: true, linkDescription: true, ctaText: true, linkUrl: true, page: { select: { name: true, categories: true } } },
    take: limit,
    orderBy: { firstSeenAt: "desc" },
  });
  let cost = 0;
  let relevant = 0;
  const results = await mapLimit(ads, 8, async (ad) => {
    const res = await decide(
      {
        advertiser: ad.page.name,
        advertiserCategories: ad.page.categories,
        adText: clip(ad.body, 1_500),
        headline: ad.title,
        linkDescription: clip(ad.linkDescription, 300),
        ctaButton: ad.ctaText,
        link: ad.linkUrl,
      },
      GATE_V2,
    );
    cost += res.cost ?? 0;
    const relevance = res.answers.relevant.noul;
    if (relevance >= RELEVANT_AT) relevant++;
    await prisma.competitorAd.update({
      where: { id: ad.id },
      data: { relevance, productType: res.answers.productType.choice },
    });
  });
  return { gated: ads.length, relevant, failed: results.filter((r) => !r.ok).length, cost };
}

// ─── 2. advertiser classification ────────────────────────────────────────────────────────

export async function classifyPages(): Promise<{ classified: number; competitors: number; cost: number }> {
  // Unclassified pages, plus auto-classified ones that have since shown a camera ad they had not
  // when last judged (a phone shop that starts selling cameras becomes a competitor).
  const pages = await prisma.competitorPage.findMany({
    where: {
      statusSource: "auto",
      status: { not: "self" },
      OR: [
        { classifiedAt: null },
        { ads: { some: { relevance: { gte: RELEVANT_AT } } }, status: "ignored" },
      ],
    },
    select: { pageId: true, name: true, categories: true, likeCount: true, classifiedAt: true },
  });
  let cost = 0;
  let competitors = 0;
  let classified = 0;
  await mapLimit(pages, 6, async (page) => {
    const ads = await prisma.competitorAd.findMany({
      where: { pageId: page.pageId, relevance: { not: null } },
      orderBy: [{ relevance: "desc" }, { lastSeenAt: "desc" }],
      take: 6,
      select: { body: true, title: true, relevance: true, productType: true, firstSeenAt: true },
    });
    if (ads.length === 0) return;
    if (page.classifiedAt && !ads.some((a) => (a.relevance ?? 0) >= RELEVANT_AT && a.firstSeenAt > page.classifiedAt!)) return;
    const res = await decide(
      {
        advertiser: page.name,
        categories: page.categories,
        pageLikes: page.likeCount,
        adsSeen: ads.map((a) => ({ text: clip(a.body, 400), headline: a.title, looksLikeCameraAd: a.relevance! >= RELEVANT_AT })),
      },
      PAGE_QUESTIONS,
    );
    cost += res.cost ?? 0;
    const sells = res.answers.sellsSecurityCameras.noul;
    const isCompetitor = sells >= RELEVANT_AT && res.answers.focus.choice !== "unrelated";
    if (isCompetitor) competitors++;
    classified++;
    await prisma.competitorPage.update({
      where: { pageId: page.pageId },
      data: {
        status: isCompetitor ? "competitor" : "ignored",
        relevance: sells,
        relevanceReason: res.answers.focus.choice,
        sells: [...new Set(ads.filter((a) => (a.relevance ?? 0) >= RELEVANT_AT && a.productType).map((a) => a.productType!))],
        classifiedAt: new Date(),
      },
    });
  });
  return { classified, competitors, cost };
}

// ─── 3. deep per-ad analysis (taxonomy v2) ───────────────────────────────────────────────

/** Typical competitor prices for one product type, from stored v2 readings (single-camera, current prices). */
export type MarketContext = { productType: string | null; medianGel: number | null; minGel: number | null; maxGel: number | null; n: number };

/** What analyze.ts stores: the taxonomy's StoredAdAnalysisV2 plus call accounting and reading warnings. */
export type StoredAnalysisV2 = StoredAdAnalysisV2 & {
  /** Token accounting of the two Gemini calls — `videoTokens` > 0 proves the video was watched. */
  usage: { creative: UsageDetail | null; offerCopy: UsageDetail | null };
  /** Anything the reader could not do as asked ("video not seen", "only a 64×64 preview"). */
  warnings: string[];
  marketContext: MarketContext | null;
};

export type CreativeMaterialInput = {
  advertiser: string;
  body: string | null;
  title: string | null;
  ctaText: string | null;
  ctaType: string | null;
  linkDescription: string | null;
  displayFormat: string | null;
  platforms: string[];
  media: { kind: "video" | "image"; bytes: Buffer; mimeType: string } | null;
  productTypeHint?: string | null;
  // Optional context the stored-ad path adds (the pre-flight checker leaves these out):
  /** The video's poster image, for the thumbnail. */
  poster?: Buffer | null;
  linkUrl?: string | null;
  landingDomain?: string | null;
  /** An older (v1) reading of the same creative: notes for call B and Jev when the media is gone. */
  v1Reading?: AdReading | null;
  /** A v2 creative reading made while the media could still be watched — reused instead of losing it. */
  storedCreative?: { reading: CreativeReading; sawMedia: "video" | "image"; model: string | null } | null;
  /** An ad's own row is left out of its market context. */
  excludeAdId?: string | null;
};

export type CreativeMaterialResult = {
  analysis: StoredAnalysisV2;
  measurements: VideoMeasurements | null;
  frames: KeyFrame[];
  thumb: Buffer | null;
  thumbAspect: string | null;
  visualHash: string | null;
  costUsd: number;
};

type CreativeReadingT = CreativeReading;

/** "Measured from the file" text for call A. Always sent: with it Gemini 3 times scenes exactly. */
export function pacingNote(m: VideoMeasurements): string {
  const merged = mergedCutsPerTenSec(m.cuts, m.durationSec);
  const mergedCount = merged !== null && m.durationSec ? Math.round((merged * m.durationSec) / 10) : null;
  return [
    `Measured from the file by ffmpeg — pacing information, NOT beat boundaries (merge rapid cuts, glitch transitions and word-by-word text into one beat):`,
    `duration ${m.durationSec ?? "?"} s; frame ${m.width ?? "?"}×${m.height ?? "?"} (${m.aspect ?? "?"}); ${m.hasAudio ? "has an audio track" : "NO audio track"}` +
      (m.loudnessLufs !== null ? `; loudness ${m.loudnessLufs} LUFS` : "") +
      (m.silentStartSec ? `; silent for the first ${m.silentStartSec} s` : "") +
      ".",
    `${m.cuts.length} hard cuts at ${m.cuts.join(", ") || "none"} s` +
      (mergedCount !== null ? ` (${mergedCount} after merging flurries closer than 0.35 s, i.e. ${merged} per 10 s).` : "."),
  ].join("\n");
}

function adTextPart(input: CreativeMaterialInput): string {
  return [
    `Advertiser: ${input.advertiser}`,
    `Format: ${input.displayFormat ?? "unknown"}; placements: ${input.platforms.join(", ") || "unknown"}`,
    `Ad text (primary text):\n${input.body ?? "(none)"}`,
    `Headline: ${input.title ?? "(none)"}`,
    input.linkDescription ? `Link description: ${input.linkDescription}` : "",
    `Button: ${input.ctaText ?? "(none)"}${input.ctaType ? ` (${input.ctaType})` : ""}`,
    input.landingDomain ? `Landing page: ${input.landingDomain}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** Every time the reading gives, to sanity-check units against the measured duration. */
function readingTimes(r: CreativeReadingT): number[] {
  const times = [
    ...r.beats.flatMap((b) => [b.startSec, b.endSec]),
    ...r.textElements.map((t) => t.atSec),
    ...r.demonstrations.map((d) => d.atSec),
    ...r.proof.map((p) => p.atSec),
    r.hook.interruptAtSec,
    r.audio.firstSpeechSec,
    r.product.firstVisibleSec,
    r.product.firstFootageSec,
    r.branding.sellerFirstSec,
    r.moments.problemSec,
    r.moments.offerSec,
    r.moments.priceSec,
    r.moments.ctaSec,
  ];
  return times.filter((t): t is number => typeof t === "number" && Number.isFinite(t));
}

/**
 * Gemini 2.5 Flash once wrote a 36 s video's times as minutes (0.04 … 0.36 for 0:04 … 0:36). zod
 * cannot catch that, and every seconds-based judgement would silently break, so the latest time the
 * reading mentions must sit plausibly within the measured length.
 */
export function timeUnitProblem(times: number[], durationSec: number | null): string | null {
  if (!durationSec || durationSec < 8 || times.length === 0) return null;
  const latest = Math.max(...times);
  if (latest < durationSec * 0.35) return `the latest time it gives is ${latest} s in a ${durationSec} s video (minutes instead of seconds?)`;
  if (latest > durationSec * 1.5 + 2) return `it gives times up to ${latest} s in a ${durationSec} s video`;
  return null;
}

/**
 * Call A as two requests on the same media: Gemini 3 Flash's strict mode rejects the whole
 * CreativeReading (HTTP 400 "invalid argument", even with array bounds stripped — bisected
 * 2026-09-28), while each half passes. Both see the same video and cut list, so their times agree.
 */
const CREATIVE_A1 = CreativeReading.pick({ format: true, hook: true, beats: true, textElements: true, textStyle: true, audio: true });
const CREATIVE_A2 = CreativeReading.pick({
  people: true, setting: true, product: true, demonstrations: true, proof: true, branding: true, visualStyle: true, moments: true, summary: true,
});

type CallResult<T> = { data: T; model: string; cost: number; usage: UsageDetail };

export function addUsage(a: UsageDetail, b: UsageDetail): UsageDetail {
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    reasoningTokens: a.reasoningTokens + b.reasoningTokens,
    videoTokens: a.videoTokens + b.videoTokens,
    audioTokens: a.audioTokens + b.audioTokens,
    imageTokens: a.imageTokens + b.imageTokens,
  };
}

/** Both halves of call A, merged and capped. Exported for the teardown's deeper re-watch. */
export async function callCreativeHalves(
  parts: ContentPart[],
  opts: { maxTokens?: number; reasoning?: typeof READER_REASONING } = {},
): Promise<CallResult<CreativeReadingT>> {
  const args = {
    system: CREATIVE_READER_SYSTEM,
    user: parts,
    model: VISION_MODEL(),
    maxTokens: opts.maxTokens ?? 12_000,
    reasoning: opts.reasoning ?? READER_REASONING,
  };
  const [a1, a2] = await Promise.all([
    generateStructured({ ...args, schema: CREATIVE_A1, schemaName: "creative_reading_part1" }),
    generateStructured({ ...args, schema: CREATIVE_A2, schemaName: "creative_reading_part2" }),
  ]);
  const data = CreativeReading.parse({ ...a1.data, ...a2.data });
  return { data, model: a1.model, cost: (a1.cost ?? 0) + (a2.cost ?? 0), usage: addUsage(a1.usage, a2.usage) };
}

const callCreative = (parts: ContentPart[]) => callCreativeHalves(parts);

/**
 * Call A: Gemini watches the video (or looks at the image). Returns null — with a warning — when the
 * model demonstrably did not receive the video, rather than keeping a reading invented from the text.
 */
async function readCreative(
  input: CreativeMaterialInput,
  media: { kind: "video" | "image"; part: ContentPart },
  measured: VideoMeasurements | null,
  warnings: string[],
): Promise<{ result: (CallResult<CreativeReadingT> & { attempts: number }) | null; cost: number }> {
  const base: ContentPart[] = [{ type: "text", text: adTextPart(input) }, media.part];
  if (measured) base.push({ type: "text", text: pacingNote(measured) });
  if (media.kind === "image") base.push({ type: "text", text: "The creative is a single image: give exactly one beat with null times, and 0/null times elsewhere." });

  let cost = 0;
  let parts = base;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const res = await callCreative(parts);
    cost += res.cost;
    // Only trust a zero when the provider reported usage at all.
    const unseen = media.kind === "video" && res.usage.promptTokens > 0 && res.usage.videoTokens === 0 && res.usage.audioTokens === 0;
    const unitProblem = media.kind === "video" ? timeUnitProblem(readingTimes(res.data), measured?.durationSec ?? res.data.format.durationSec) : null;
    if (!unseen && !unitProblem) return { result: { ...res, cost, attempts: attempt }, cost };
    if (attempt === 2) {
      if (unseen) {
        warnings.push("The vision model reported 0 video tokens twice — it never received the video, so the creative reading was discarded.");
        return { result: null, cost };
      }
      throw new ModelError(`creative_reading: ${unitProblem} — twice.`, false);
    }
    parts = unitProblem
      ? [
          ...base,
          {
            type: "text",
            text: `IMPORTANT: every time is in SECONDS from the start, one decimal. The video is ${measured?.durationSec ?? res.data.format.durationSec} s long, so the beats must run from 0 to about that length.`,
          },
        ]
      : base;
  }
  return { result: null, cost };
}

type OfferNotes = { kind: "creative"; reading: CreativeReadingT } | { kind: "v1"; reading: AdReading } | null;

/** Call B: offer, CTA, claims, specs, objections and copy facts — from the text plus call A's notes. */
async function readOfferCopy(input: CreativeMaterialInput, notes: OfferNotes, image: Buffer | null): Promise<CallResult<OfferCopyReading>> {
  const text = [
    adTextPart(input),
    notes?.kind === "creative"
      ? `Analyst's notes on the ${notes.reading.format.kind === "image" ? "image" : "video"} (JSON, from watching it):\n${JSON.stringify(notes.reading)}`
      : notes?.kind === "v1"
        ? `Earlier analyst notes on the creative (JSON, older format — the creative itself can no longer be watched):\n${JSON.stringify(notes.reading)}`
        : "The creative could not be seen: read the text only, and use null or empty lists for anything only the creative could show.",
  ].join("\n\n");
  const parts: ContentPart[] = [{ type: "text", text }];
  if (image) parts.push({ type: "image_url", image_url: { url: `data:image/jpeg;base64,${image.toString("base64")}` } });
  const res = await generateStructured({
    schema: OfferCopyReading,
    schemaName: "offer_copy_reading",
    system: OFFER_READER_SYSTEM,
    user: parts,
    model: READER_MODEL(),
    maxTokens: 6_000,
    reasoning: READER_REASONING,
  });
  return { data: res.data, model: res.model, cost: res.cost ?? 0, usage: res.usage };
}

// ─── market context (J3) ────────────────────────────────────────────────────────────────

const MULTI_UNIT =
  /\b(kits?|sets?|packs?|bundles?|combo|system|nvr|dvr|recorder|pair)\b|\b(two|three|four|five|six|eight|ten)\b|\b\d+\s*(x|×|pcs|pieces|cameras|units|channels?)\b|\bx\s*\d/i;
const NOT_A_CAMERA = /\b(memory|sd|microsd|card|delivery|shipping|install(ation)?|mount(ing)?|bracket|monitor|cable|adapter|charger|subscription)\b/i;

/** A current price for ONE camera — not a kit, a set of 4, a memory card or the delivery fee. */
export function isSingleCameraPrice(p: { amountGel: number; item: string; kind: string }): boolean {
  return p.kind === "current" && p.amountGel > 0 && !MULTI_UNIT.test(p.item) && !NOT_A_CAMERA.test(p.item);
}

export function summarizePrices(prices: number[], productType: string | null): MarketContext {
  const sorted = [...prices].sort((a, b) => a - b);
  const n = sorted.length;
  const mid = Math.floor(n / 2);
  return {
    productType,
    n,
    medianGel: n ? (n % 2 ? sorted[mid]! : Math.round(((sorted[mid - 1]! + sorted[mid]!) / 2) * 100) / 100) : null,
    minGel: n ? sorted[0]! : null,
    maxGel: n ? sorted[n - 1]! : null,
  };
}

/** Each competitor ad counts once, with its cheapest single-camera current price. */
export async function marketContextFor(productType: string | null, excludeAdId: string | null = null): Promise<MarketContext> {
  if (!productType) return summarizePrices([], null);
  const rows = await prisma.$queryRaw<{ prices: unknown }[]>`
    SELECT analysis->'offerCopy'->'offer'->'prices' AS prices
    FROM competitor_ad
    WHERE source = 'ad_library' AND "analysisVersion" = 2 AND "productType" = ${productType}
      AND relevance >= ${RELEVANT_AT} AND id <> ${excludeAdId ?? ""}`;
  const perAd: number[] = [];
  for (const row of rows) {
    if (!Array.isArray(row.prices)) continue;
    const single = (row.prices as { amountGel?: unknown; item?: unknown; kind?: unknown }[])
      .filter((p) => typeof p.amountGel === "number" && typeof p.item === "string" && typeof p.kind === "string")
      .filter((p) => isSingleCameraPrice(p as { amountGel: number; item: string; kind: string }))
      .map((p) => p.amountGel as number);
    if (single.length) perAd.push(Math.min(...single));
  }
  return summarizePrices(perAd, productType);
}

// ─── Jev states (text only — media in a Jev state is billed as text and never seen) ─────────

const GEORGIAN = /[Ⴀ-ჿᲐ-Ჿ]/g;

/** Jev's input cap is ~32.8k tokens and Georgian costs ~0.88 tokens a character (English ~0.25–0.3). */
export function estimateJevTokens(value: unknown): number {
  const text = JSON.stringify(value) ?? "";
  const georgian = (text.match(GEORGIAN) ?? []).length;
  return Math.ceil(georgian * 0.9 + (text.length - georgian) * 0.3);
}

function clipDeep(value: unknown, maxString: number, maxArray: number): unknown {
  if (typeof value === "string") return value.length > maxString ? `${value.slice(0, maxString)}…` : value;
  if (Array.isArray(value)) return value.slice(0, maxArray).map((v) => clipDeep(v, maxString, maxArray));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clipDeep(v, maxString, maxArray)]));
  }
  return value;
}

/** Shrinks long strings (then arrays) until the state fits the budget, leaving room for the questions. */
export function fitJevState<T extends Record<string, unknown>>(state: T, budgetTokens = 16_000): T {
  if (estimateJevTokens(state) <= budgetTokens) return state;
  for (const [maxString, maxArray] of [[2_000, 30], [900, 20], [450, 14], [220, 10], [100, 8]] as const) {
    const clipped = clipDeep(state, maxString, maxArray) as T;
    if (estimateJevTokens(clipped) <= budgetTokens) return clipped;
  }
  return clipDeep(state, 60, 6) as T;
}

/**
 * v1 readings from Gemini 2.5 Flash can carry minute-scaled times. When they do not fit the measured
 * length, the times are dropped from what Jev sees rather than letting it judge "product by 3 s" on
 * nonsense (the rest of the reading is still good).
 */
export function v1ForJev(v1: AdReading, durationSec: number | null): Record<string, unknown> {
  const times = [
    ...v1.timeline.flatMap((s) => [s.startSec, s.endSec]),
    v1.timing.productFirstSeenSec,
    v1.timing.priceFirstShownSec,
    v1.timing.callToActionSec,
    v1.timing.brandOrLogoSec,
  ].filter((t): t is number => typeof t === "number");
  const broken = timeUnitProblem(times, durationSec ?? v1.timing.durationSec) !== null;
  return {
    productShown: v1.productShown,
    productModel: v1.productModel,
    hook: v1.hook,
    timeline: broken ? v1.timeline.map(({ shot, onScreenText, speech }) => ({ shot, onScreenText, speech })) : v1.timeline,
    audio: v1.audio,
    timing: broken ? { durationSec: durationSec ?? v1.timing.durationSec, note: "scene times unreliable in this older reading" } : v1.timing,
    visuals: v1.visuals,
  };
}

type JevContext = {
  input: CreativeMaterialInput;
  creative: CreativeReadingT | null;
  offerCopy: OfferCopyReading | null;
  v1: AdReading | null;
  measured: VideoMeasurements | null;
  sawMedia: "video" | "image" | "text";
  market: MarketContext;
};

export function creativeState({ input, creative, offerCopy, v1, measured, sawMedia }: JevContext): Record<string, unknown> {
  return fitJevState({
    advertiser: input.advertiser,
    format: input.displayFormat,
    placements: input.platforms,
    measured: measured
      ? {
          durationSec: measured.durationSec,
          aspect: measured.aspect,
          hasAudio: measured.hasAudio,
          mergedCutsPerTenSec: mergedCutsPerTenSec(measured.cuts, measured.durationSec),
          loudnessLufs: measured.loudnessLufs,
          silentStartSec: measured.silentStartSec,
        }
      : null,
    headline: input.title,
    copyStart: clip(input.body, 600),
    creativeReading: creative,
    olderCreativeReading: creative ? null : v1 ? v1ForJev(v1, measured?.durationSec ?? null) : null,
    languageIssues: offerCopy?.copy.languageIssues ?? [],
    note:
      sawMedia === "text" && !creative && !v1
        ? "Nobody could watch this creative: judge only from the text; where the creative decides the answer, lean to the cautious option."
        : null,
  });
}

export function messageState({ input, creative, offerCopy, v1, measured }: JevContext): Record<string, unknown> {
  return fitJevState({
    advertiser: input.advertiser,
    headline: input.title,
    copy: clip(input.body, 2_500),
    hook: creative
      ? { firstSecond: creative.hook.firstFrame.description, ...creative.hook.first3s }
      : v1
        ? v1.hook
        : null,
    spokenEnglish: creative?.audio.transcriptEnglish ?? v1?.audio.voiceoverEnglish ?? null,
    onScreenText: creative?.textElements.map((t) => ({ text: t.text, kind: t.kind })) ?? null,
    claims: offerCopy?.claims ?? v1?.claims ?? [],
    specConflicts: offerCopy?.specs.conflicts ?? [],
    objectionLines: offerCopy?.objections ?? [],
    useCases: offerCopy?.useCases ?? [],
    proof: creative?.proof ?? null,
    people: creative?.people.description ?? v1?.visuals.people ?? null,
    setting: creative ? { primary: creative.setting.primary, others: creative.setting.others, localCues: creative.setting.localCues } : (v1?.visuals.setting ?? null),
    copyOutline: offerCopy?.copy.outline ?? [],
    summary: offerCopy?.summary ?? v1?.summary ?? null,
    visualStory: creative?.summary ?? null,
    olderReadingTimeline: !creative && v1 ? (v1ForJev(v1, measured?.durationSec ?? null).timeline as unknown) : null,
  });
}

export function offerState({ input, creative, offerCopy, v1, market }: JevContext): Record<string, unknown> {
  return fitJevState({
    advertiser: input.advertiser,
    button: input.ctaText,
    buttonType: input.ctaType,
    link: input.linkUrl ?? null,
    landingDomain: input.landingDomain ?? null,
    headline: input.title,
    linkDescription: clip(input.linkDescription, 300),
    copy: clip(input.body, 1_500),
    product: offerCopy?.product ?? (v1 ? { name: v1.productShown, modelOrBrand: v1.productModel } : null),
    offer: offerCopy?.offer ?? v1?.offer ?? null,
    cta: offerCopy?.cta ?? null,
    specs: offerCopy?.specs ?? null,
    claims: offerCopy ? null : (v1?.claims ?? null),
    priceAndOfferText:
      creative?.textElements.filter((t) => ["price_or_badge", "offer_or_terms", "cta", "brand_or_contact", "rating_or_review"].includes(t.kind)) ?? null,
    marketContext: market,
  });
}

// ─── the reusable core: analyse one creative (never writes the DB) ───────────────────────

/**
 * Taxonomy-v2 analysis of one creative: ffmpeg → call A (watch) → call B (read) → copy metrics →
 * market context → Jev J1/J2/J3 in parallel. Used for stored ads (analyzeAd) and for our own drafts
 * (the pre-flight checker). Throws on a model failure; never touches the database.
 */
export async function analyzeCreativeMaterial(input: CreativeMaterialInput): Promise<CreativeMaterialResult> {
  const warnings: string[] = [];
  const media = input.media;
  let cost = 0;

  const measuredRun = media?.kind === "video" ? await measureVideo(media.bytes) : null;
  const measured = measuredRun?.measurements ?? null;
  const frames = measuredRun?.frames ?? [];

  let thumb: Buffer | null = null;
  let modelPart: ContentPart | null = null;
  let imageForB: Buffer | null = null;
  if (media?.kind === "video") {
    thumb = await chooseVideoThumb(input.poster ?? null, frames);
    const mime = media.mimeType.startsWith("video/") ? media.mimeType : "video/mp4";
    modelPart = { type: "video_url", video_url: { url: `data:${mime};base64,${media.bytes.toString("base64")}` } };
  } else if (media?.kind === "image") {
    thumb = await makeThumb(media.bytes);
    const size = await imageDimensions(media.bytes);
    if (size && Math.max(size.width, size.height) < MIN_USEFUL_EDGE) {
      warnings.push(`Only a ${size.width}×${size.height} preview of the image is available — too small to read, so the creative was not analysed.`);
    } else {
      const jpeg = await imageForModel(media.bytes);
      if (jpeg) {
        modelPart = { type: "image_url", image_url: { url: `data:image/jpeg;base64,${jpeg.toString("base64")}` } };
        imageForB = jpeg;
      }
    }
  }

  // Call A — or the stored reading of a creative that can no longer be watched.
  let creative: CreativeReadingT | null = null;
  let creativeUsage: UsageDetail | null = null;
  let visionModel: string | null = null;
  let sawMedia: "video" | "image" | "text" = "text";
  if (media && modelPart) {
    const { result, cost: readCost } = await readCreative(input, { kind: media.kind, part: modelPart }, measured, warnings);
    cost += readCost;
    if (result) {
      creative = result.data;
      creativeUsage = result.usage;
      visionModel = result.model;
      sawMedia = media.kind;
      if (result.attempts > 1) warnings.push("The first creative reading was re-read (implausible times or the video was not received).");
    }
  } else if (input.storedCreative) {
    creative = input.storedCreative.reading;
    visionModel = input.storedCreative.model;
    sawMedia = input.storedCreative.sawMedia;
    warnings.push("The media could not be fetched; the creative reading from an earlier analysis was kept.");
  }

  // Call B.
  const notes: OfferNotes = creative ? { kind: "creative", reading: creative } : input.v1Reading ? { kind: "v1", reading: input.v1Reading } : null;
  const offer = await readOfferCopy(input, notes, sawMedia === "image" ? imageForB : null);
  cost += offer.cost;

  // Code + Jev.
  const metrics = copyMetrics(input.body);
  const market = await marketContextFor(input.productTypeHint ?? null, input.excludeAdId ?? null);
  const ctx: JevContext = { input, creative, offerCopy: offer.data, v1: input.v1Reading ?? null, measured, sawMedia, market };
  const [j1, j2, j3] = await Promise.all([
    decide(creativeState(ctx), JEV_CREATIVE),
    decide(messageState(ctx), JEV_MESSAGE),
    decide(offerState(ctx), JEV_OFFER),
  ]);
  cost += (j1.cost ?? 0) + (j2.cost ?? 0) + (j3.cost ?? 0);

  const analysis: StoredAnalysisV2 = {
    schemaVersion: 2,
    creative,
    offerCopy: offer.data,
    v1Reading: input.v1Reading ?? null,
    copyMetrics: metrics,
    decisions: { creative: j1.answers, message: j2.answers, offer: j3.answers },
    models: { vision: visionModel, reader: offer.model, decisions: j1.model },
    sawMedia,
    costUsd: round4(cost),
    usage: { creative: creativeUsage, offerCopy: offer.usage },
    warnings,
    marketContext: market,
  };
  return {
    analysis,
    measurements: measured,
    frames,
    thumb,
    thumbAspect: thumb ? await thumbAspectOf(thumb) : null,
    visualHash: thumb ? await visualHashOf(thumb) : null,
    costUsd: round4(cost),
  };
}

// ─── stored ads ──────────────────────────────────────────────────────────────────────────

const AD_SELECT = {
  id: true, adArchiveId: true, body: true, title: true, ctaText: true, ctaType: true, displayFormat: true, platforms: true,
  linkUrl: true, linkDescription: true, landingDomain: true, media: true, archive: true, productType: true,
  analysis: true, analysisVersion: true, measurements: true,
  page: { select: { name: true } },
} satisfies Prisma.CompetitorAdSelect;

type AdRow = Prisma.CompetitorAdGetPayload<{ select: typeof AD_SELECT }>;

function inputFor(ad: AdRow): Omit<CreativeMaterialInput, "media"> {
  return {
    advertiser: ad.page.name,
    body: ad.body,
    title: ad.title,
    ctaText: ad.ctaText,
    ctaType: ad.ctaType,
    linkDescription: ad.linkDescription,
    displayFormat: ad.displayFormat,
    platforms: ad.platforms,
    productTypeHint: ad.productType,
    linkUrl: ad.linkUrl,
    landingDomain: ad.landingDomain,
    excludeAdId: ad.id,
  };
}

async function recordFailure(id: string, err: unknown): Promise<{ ok: false; error: string }> {
  const error = err instanceof Error ? err.message : String(err);
  await prisma.competitorAd.update({ where: { id }, data: { analysisError: error.slice(0, 500), analyzedAt: new Date() } }).catch(() => {});
  return { ok: false, error };
}

/**
 * Full v2 analysis of a stored ad: archived media first (else a fresh download, archived on the way;
 * our own ads' URLs come from the Marketing API sync), then analyzeCreativeMaterial, then everything
 * is stored. When the media is gone: the stored v2 creative reading is kept if there is one, else the
 * text (plus any v1 reading) is read and judged. Never throws.
 */
export async function analyzeAd(id: string): Promise<{ ok: true; cost: number } | { ok: false; error: string }> {
  try {
    const ad = await prisma.competitorAd.findUnique({ where: { id }, select: AD_SELECT });
    if (!ad) return { ok: false, error: "Ad not found." };
    const previous = parseStoredAnalysis(ad.analysis, ad.analysisVersion);
    const v1Reading = previous?.version === 1 ? previous.v1.reading : (previous?.v2.v1Reading ?? null);
    const stored = previous?.version === 2 && previous.v2.creative && previous.v2.sawMedia !== "text" ? previous.v2 : null;

    const files = await loadCreativeFiles(ad);
    const result = await analyzeCreativeMaterial({
      ...inputFor(ad),
      media: files.main,
      poster: files.poster,
      v1Reading,
      storedCreative: stored ? { reading: stored.creative!, sawMedia: stored.sawMedia as "video" | "image", model: stored.models.vision } : null,
    });
    const { analysis } = result;
    await prisma.competitorAd.update({
      where: { id },
      data: {
        analysis: analysis as unknown as Prisma.InputJsonValue,
        analysisVersion: 2,
        analysisModel: [analysis.models.vision, analysis.models.reader, analysis.models.decisions].filter(Boolean).join(" + "),
        analyzedAt: new Date(),
        analysisError: null,
        relevance: analysis.decisions.offer.relevant.noul,
        productType: analysis.decisions.offer.productType.choice,
        archive: files.archive.length ? (files.archive as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
        // A text-only re-read keeps the pictures and measurements an earlier run made.
        ...(result.thumb ? { thumb: new Uint8Array(result.thumb), visualHash: result.visualHash } : {}),
        ...(result.measurements
          ? {
              measurements: result.measurements as unknown as Prisma.InputJsonValue,
              frames: result.frames as unknown as Prisma.InputJsonValue,
            }
          : {}),
      },
    });
    if (files.downloaded) await enforceArchiveCap().catch(() => null);
    return { ok: true, cost: result.costUsd };
  } catch (err) {
    return recordFailure(id, err);
  }
}

/**
 * Jev v2 over an existing v1 reading — no Gemini (taxonomy §9.3a). Every STATS feature then exists on
 * every ad, judged by the same judge, whatever reading it has. Costs ~$0.001 an ad. `creative` and
 * `offerCopy` stay null until a full re-watch (pendingReanalysisIds) replaces them. Never throws.
 */
export async function rejudgeV1(id: string): Promise<{ ok: true; cost: number } | { ok: false; error: string }> {
  try {
    const ad = await prisma.competitorAd.findUnique({ where: { id }, select: AD_SELECT });
    if (!ad) return { ok: false, error: "Ad not found." };
    const previous = parseStoredAnalysis(ad.analysis, ad.analysisVersion);
    const v1 = previous?.version === 1 ? previous.v1 : null;
    const v1Reading = v1?.reading ?? (previous?.version === 2 ? previous.v2.v1Reading : null);
    if (!v1Reading) return { ok: false, error: "No v1 reading to re-judge." };
    if (previous?.version === 2 && previous.v2.creative) return { ok: false, error: "Already has a full v2 reading." };

    const input: CreativeMaterialInput = { ...inputFor(ad), media: null, v1Reading };
    const measured = (ad.measurements as VideoMeasurements | null) ?? null;
    const market = await marketContextFor(ad.productType, ad.id);
    const sawMedia = v1?.sawMedia ?? (previous?.version === 2 ? previous.v2.sawMedia : "text");
    const ctx: JevContext = { input, creative: null, offerCopy: null, v1: v1Reading, measured, sawMedia, market };
    const [j1, j2, j3] = await Promise.all([
      decide(creativeState(ctx), JEV_CREATIVE),
      decide(messageState(ctx), JEV_MESSAGE),
      decide(offerState(ctx), JEV_OFFER),
    ]);
    const jevCost = (j1.cost ?? 0) + (j2.cost ?? 0) + (j3.cost ?? 0);
    const analysis: StoredAnalysisV2 = {
      schemaVersion: 2,
      creative: null,
      offerCopy: null,
      v1Reading,
      copyMetrics: copyMetrics(ad.body),
      decisions: { creative: j1.answers, message: j2.answers, offer: j3.answers },
      models: { vision: v1?.visionModel ?? (previous?.version === 2 ? previous.v2.models.vision : null), reader: null, decisions: j1.model },
      sawMedia,
      costUsd: round4((v1?.costUsd ?? 0) + jevCost),
      usage: { creative: null, offerCopy: null },
      warnings: ["Judged by Jev v2 over the older (v1) reading; the creative has not been re-watched yet."],
      marketContext: market,
    };
    await prisma.competitorAd.update({
      where: { id },
      data: {
        analysis: analysis as unknown as Prisma.InputJsonValue,
        analysisVersion: 2,
        analysisModel: `${j1.model} over the v1 reading (${analysis.models.vision ?? "unknown reader"})`,
        analyzedAt: new Date(),
        analysisError: null,
        relevance: j3.answers.relevant.noul,
        productType: j3.answers.productType.choice,
      },
    });
    return { ok: true, cost: round4(jevCost) };
  } catch (err) {
    return recordFailure(id, err);
  }
}

/** Ads whose stored analysis is still v1 (the Jev-only backfill's input). */
export async function v1AnalysisIds(limit = 1_000): Promise<string[]> {
  const rows = await prisma.competitorAd.findMany({
    where: { analysisVersion: 1, analysis: { not: Prisma.DbNull } },
    select: { id: true },
    take: limit,
  });
  return rows.map((r) => r.id);
}

/**
 * Relevant ads still waiting for a reading, newest first. Failed ones are retried after a day
 * (their media URLs will have been refreshed by then if the ad is still live).
 */
export async function pendingAnalysisIds(limit: number, source: "ad_library" | "own" = "ad_library"): Promise<string[]> {
  const dayAgo = new Date(Date.now() - 86_400_000);
  const rows = await prisma.competitorAd.findMany({
    where: {
      source,
      relevance: { gte: RELEVANT_AT },
      page: { status: source === "own" ? "self" : "competitor" },
      // Our low-spend ads ("new") prove nothing either way — spend the analysis on ads that have a
      // real cost-per-result verdict (own ads are tiered before this runs).
      ...(source === "own" ? { tier: { in: ["winner", "average", "loser"] } } : {}),
      OR: [{ analyzedAt: null }, { analysisError: { not: null }, analyzedAt: { lt: dayAgo } }],
    },
    orderBy: [{ isActive: "desc" }, { lastSeenAt: "desc" }],
    take: limit,
    select: { id: true },
  });
  return rows.map((r) => r.id);
}

const TIER_PRIORITY: Record<string, number> = { winner: 0, loser: 0, average: 1, new: 2 };

/**
 * Ads worth a full v2 re-watch: a v1 reading, or a v2 record that is only Jev over a v1 reading —
 * AND a creative that can still be watched (archived, one of our ads, or a competitor ad the scan
 * saw in the last 3 days). Winners and losers first: they are what the stats compare.
 */
export async function pendingReanalysisIds(limit: number): Promise<string[]> {
  const rows = await prisma.$queryRaw<
    { id: string; source: string; tier: string | null; isActive: boolean; lastSeenAt: Date; archived: boolean; needs: boolean }[]
  >`
    SELECT a.id, a.source, a.tier, a."isActive", a."lastSeenAt",
           (a.archive IS NOT NULL) AS archived,
           (a."analysisVersion" IS DISTINCT FROM 2 OR a.analysis->'offerCopy' IS NULL OR jsonb_typeof(a.analysis->'offerCopy') <> 'object') AS needs
    FROM competitor_ad a
    JOIN competitor_page p ON p."pageId" = a."pageId"
    WHERE a.relevance >= ${RELEVANT_AT}
      AND a.analysis IS NOT NULL
      AND ((a.source = 'own' AND p.status = 'self') OR (a.source = 'ad_library' AND p.status = 'competitor'))
      AND NOT (a."analysisError" IS NOT NULL AND a."analyzedAt" > now() - interval '1 day')`;
  const fresh = Date.now() - 3 * 86_400_000;
  return rows
    .filter((r) => r.needs && (r.archived || r.source === "own" || (r.isActive && r.lastSeenAt.getTime() > fresh)))
    .sort(
      (a, b) =>
        (TIER_PRIORITY[a.tier ?? ""] ?? 3) - (TIER_PRIORITY[b.tier ?? ""] ?? 3) ||
        Number(b.isActive) - Number(a.isActive) ||
        b.lastSeenAt.getTime() - a.lastSeenAt.getTime(),
    )
    .slice(0, limit)
    .map((r) => r.id);
}

// ─── 4. scoring ──────────────────────────────────────────────────────────────────────────

const TIER_RANK: Record<string, number> = { winner: 3, average: 2, loser: 1, new: 0 };

/**
 * Competitor tiers from observed behaviour, concept-aware: an ad inherits its creative concept's span
 * and relaunches (concepts.ts must have run first). Concept rows get their best ad's tier and score.
 */
export async function rescoreAll(now = new Date()): Promise<{ judgeAfterDays: number; learned: boolean; stops: number; counts: Record<string, number> }> {
  const ads = await prisma.competitorAd.findMany({
    where: { source: "ad_library", relevance: { gte: RELEVANT_AT }, page: { status: "competitor" } },
    select: {
      id: true, pageId: true, startDate: true, lastSeenAt: true, lastDeliveryDate: true, stoppedAt: true,
      isActive: true, collationCount: true, platforms: true, conceptId: true,
      concept: { select: { spanDays: true, launches: true, activeAdCount: true } },
    },
  });
  const { results, judgeAfterDays, learned, stops } = scoreAds(
    ads.map((a) => ({
      ...a,
      platformCount: a.platforms.length,
      conceptSpanDays: a.concept?.spanDays ?? null,
      conceptLaunches: a.concept?.launches ?? null,
      conceptActive: a.concept ? a.concept.activeAdCount > 0 : null,
    })),
    now,
  );
  const counts: Record<string, number> = {};
  const byConcept = new Map<string, { tier: string; score: number | null }>();
  const conceptOf = new Map(ads.map((a) => [a.id, a.conceptId]));
  for (const r of results) {
    counts[r.tier] = (counts[r.tier] ?? 0) + 1;
    await prisma.competitorAd.update({
      where: { id: r.id },
      data: { score: r.score, tier: r.tier, scoreDetail: r.detail as unknown as Prisma.InputJsonValue },
    });
    const conceptId = conceptOf.get(r.id);
    if (!conceptId) continue;
    const best = byConcept.get(conceptId);
    if (!best || TIER_RANK[r.tier]! > TIER_RANK[best.tier]! || (r.tier === best.tier && (r.score ?? -1) > (best.score ?? -1))) {
      byConcept.set(conceptId, { tier: r.tier, score: r.score });
    }
  }
  for (const [conceptId, best] of byConcept) {
    await prisma.competitorConcept.update({ where: { id: conceptId }, data: { tier: best.tier, score: best.score } }).catch(() => {});
  }
  return { judgeAfterDays, learned, stops, counts };
}
