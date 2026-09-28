import type { Prisma } from "@prisma/client";
import type { z } from "zod";
import { prisma } from "@/lib/db";
import { loadCreativeFiles } from "@/lib/competitors/archive";
import { parseStoredAnalysis } from "@/lib/competitors/adDetail";
import { callCreativeHalves, pacingNote, rejudgeV1 } from "@/lib/competitors/analyze";
import { extractFrames, imageForModel, thumbAspect, type KeyFrame, type VideoMeasurements } from "@/lib/competitors/media";
import { DEEP_PERCEPTION, TEARDOWN_MODEL, decide, generateStructured, type ContentPart } from "@/lib/competitors/models";
import { offerFactsForProductType } from "@/lib/competitors/offerFacts";
import { clampArrays, unbounded } from "@/lib/competitors/advisor/schemaTools";
import { JEV_TRUTH, STATS_FEATURES, Teardown, statsFeaturesV2, type CreativeReading, type OfferFacts } from "@/lib/competitors/taxonomy";

/**
 * "Why it wins" teardowns of winning ads (taxonomy §6), in two steps:
 *   1. perception — Gemini (VISION_MODEL, the only model that accepts video) re-watches the archived
 *      video at DEEP_PERCEPTION reasoning. The deeper reading is kept inside the teardown and never
 *      replaces the ad's stored reading: stats must see every ad through the same extractor setting.
 *   2. analysis — TEARDOWN_MODEL (Opus) reasons over the readings, larger key frames (as images), the
 *      tier evidence, the ad's STATS features and OfferFacts (what TNLU may truthfully say), and writes
 *      the Teardown: creative DNA, mechanisms, annotated beats, what to steal, a truth check and a remake.
 * Jev's JEV_TRUTH then checks the remake against OfferFacts; a failing remake is regenerated once,
 * then flagged. Picks: competitor winners (≤ 2 per advertiser, one per concept) and our winners with
 * ≥ 20 conversations; re-run when the tier changed since the last teardown. Stored in
 * competitor_ad.teardown with a status the ad page polls.
 */

export type TeardownTruth = {
  unsupportedClaim: number;
  borrowsOtherProduct: number;
  unconfirmedTerm: number;
  regenerated: boolean;
  /** Still failing after one regeneration: shown with a warning, never to be shipped as is. */
  flagged: boolean;
};

export type TeardownResult = {
  teardown: Teardown;
  /** The deeper re-watch (null for images, or when the video is no longer available). */
  perception: CreativeReading | null;
  truth: TeardownTruth | null;
  /** The tier the evidence described when this was written. */
  tier: string | null;
  factsSku: string | null;
  sawVideo: boolean;
  frames: number;
  models: { perception: string | null; analysis: string; truth: string | null };
  costUsd: number;
};

export type StoredTeardown = {
  status: "running" | "done" | "error";
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
  steps: { at: string; msg: string }[];
  /** The last successful teardown (kept while a new one runs or after one fails). */
  result: TeardownResult | null;
};

const STALE_RUNNING_MS = 10 * 60_000;
const MIN_OWN_CONVERSATIONS = 20;

export function parseStoredTeardown(json: unknown): StoredTeardown | null {
  if (!json || typeof json !== "object" || Array.isArray(json)) return null;
  const t = json as Partial<StoredTeardown>;
  if (t.status !== "running" && t.status !== "done" && t.status !== "error") return null;
  return { status: t.status, startedAt: t.startedAt ?? "", finishedAt: t.finishedAt ?? null, error: t.error ?? null, steps: t.steps ?? [], result: t.result ?? null };
}

export const isTeardownRunning = (t: StoredTeardown | null, now = Date.now()) =>
  t?.status === "running" && now - new Date(t.startedAt).getTime() < STALE_RUNNING_MS;

const TEARDOWN_SYSTEM = `You are a senior performance-creative strategist. You explain why a Facebook/Instagram ad from Georgia WINS, from evidence, and how TNLU — a small Georgian seller of security cameras that sells through Messenger — can use it truthfully.

You get: the ad's text; an analyst's structured reading of the creative (hook, beats with times, on-screen text, speech, audio, demos, proof, offer, claims, specs); sometimes a deeper re-watch of the video; key frames as images with their times; the tier evidence (competitors: how long the advertiser kept the creative running and how often it relaunched it — Meta shows no spend; our own ads: real spend, conversations and a period-relative cost index); the ad's yes/no STATS features; and OfferFacts — what TNLU may truthfully claim.

Rules:
- Cite evidence as beat times ("0-3s") and verbatim quotes from the reading. Never invent an event that is not in the reading or the frames.
- Mechanisms explain WHY it works on a Georgian buyer; confidence "high" only when the evidence is unambiguous. The verdict cites the tier evidence.
- Annotate the reading's beats in order.
- truthCheck: every competitor claim or term the remake might borrow, checked against OfferFacts.
- remake: for TNLU's product in OfferFacts, in natural native Georgian (not a translation). Only claims backed by OfferFacts, each with its source; never a feature listed in OfferFacts.notTrue; anything in needsOwnerConfirmation gets needsConfirmation: true; the price only from OfferFacts.
- If OfferFacts is missing: weCan = needs_owner_confirmation everywhere, every claimsUsed.needsConfirmation = true, productSku = "unknown".
- Permanent traps: the solar-4g camera is NOT the PTZ model (no 360°, rotation or auto-tracking unless OfferFacts says so); pay on delivery outside Tbilisi is unconfirmed; never reuse another brand's footage, logo or unverifiable star ratings.`;

/**
 * The Teardown in two halves, each sent UNBOUNDED: Anthropic's strict mode compiles the schema into a
 * grammar and rejects big ones (E hit "grammar too large" with the Playbook), and bounded arrays are
 * unrolled into it. The analysis half is written first; the actions half (steal, truth check, remake)
 * sees it, and is the only half regenerated when the truth check fails. Caps are re-applied in code.
 */
export const TEARDOWN_ANALYSIS = Teardown.pick({ creativeDna: true, verdict: true, mechanisms: true, beats: true, hook: true, offer: true });
export const TEARDOWN_ACTIONS = Teardown.pick({ steal: true, improve: true, truthCheck: true, remake: true, risks: true });

/** The two halves → one Teardown, arrays clamped to the taxonomy's caps. */
export function mergeTeardownHalves(analysis: unknown, actions: unknown): Teardown {
  return Teardown.parse(clampArrays({ ...(analysis as object), ...(actions as object) }, Teardown));
}

async function writeHalf<S extends typeof TEARDOWN_ANALYSIS | typeof TEARDOWN_ACTIONS>(
  half: S,
  schemaName: string,
  user: ContentPart[],
): Promise<{ data: z.infer<S>; model: string; cost: number }> {
  const res = await generateStructured({ schema: unbounded(half), schemaName, system: TEARDOWN_SYSTEM, user, model: TEARDOWN_MODEL(), maxTokens: 12_000, temperature: 0.4 });
  return { data: half.parse(clampArrays(res.data, half)) as z.infer<S>, model: res.model, cost: res.cost ?? 0 };
}

type AdRow = Prisma.CompetitorAdGetPayload<{
  select: typeof AD_SELECT;
}>;

const AD_SELECT = {
  id: true, adArchiveId: true, source: true, pageId: true, body: true, title: true, ctaText: true, ctaType: true, linkUrl: true,
  landingDomain: true, displayFormat: true, platforms: true, productType: true, tier: true, score: true, scoreDetail: true,
  realMetrics: true, collationCount: true, startDate: true, isActive: true, analysis: true, analysisVersion: true,
  measurements: true, frames: true, media: true, archive: true, teardown: true, thumb: true,
  page: { select: { name: true } },
  concept: { select: { adCount: true, activeAdCount: true, launches: true, spanDays: true, firstStart: true } },
} satisfies Prisma.CompetitorAdSelect;

function tierEvidence(ad: AdRow): Record<string, unknown> {
  if (ad.source === "own") {
    return { kind: "our own ad — real results", tier: ad.tier, costIndex: ad.scoreDetail, realMetrics: ad.realMetrics };
  }
  return {
    kind: "competitor ad — observed behaviour (Meta publishes no spend for these)",
    tier: ad.tier,
    score: ad.score,
    scoring: ad.scoreDetail,
    concept: ad.concept,
    duplicatedTimes: ad.collationCount,
    placements: ad.platforms,
    startDate: ad.startDate.toISOString().slice(0, 10),
    stillRunning: ad.isActive,
  };
}

/** Frame times worth showing: the hook plus the middle of each beat, at least 0.8 s apart, at most 10. */
function frameTimes(reading: CreativeReading | null, durationSec: number | null): number[] {
  const mids = (reading?.beats ?? [])
    .filter((b) => b.startSec !== null && b.endSec !== null)
    .map((b) => (b.startSec! + b.endSec!) / 2);
  const all = [0.3, 1.5, 3, ...mids].filter((t) => !durationSec || t < durationSec - 0.1).sort((a, b) => a - b);
  const out: number[] = [];
  for (const t of all) if (!out.length || t - out[out.length - 1]! >= 0.8) out.push(Math.round(t * 10) / 10);
  return out.slice(0, 10);
}

type Step = (msg: string) => Promise<void>;

async function writeTeardown(id: string, value: StoredTeardown, extra: Prisma.CompetitorAdUpdateInput = {}) {
  await prisma.competitorAd.update({ where: { id }, data: { teardown: value as unknown as Prisma.InputJsonValue, ...extra } });
}

/** Writes (or rewrites) one ad's teardown. Never throws; progress is written to the row as it goes. */
export async function teardownAd(id: string): Promise<{ ok: true; costUsd: number } | { ok: false; error: string; costUsd: number }> {
  const loaded = await prisma.competitorAd.findUnique({ where: { id }, select: AD_SELECT }).catch(() => null);
  if (!loaded) return { ok: false, error: "Ad not found.", costUsd: 0 };
  const previous = parseStoredTeardown(loaded.teardown);
  if (isTeardownRunning(previous)) return { ok: false, error: "A teardown of this ad is already running.", costUsd: 0 };
  // Money spent so far — reported on failure too, so runTeardowns' cap counts half-finished runs.
  let cost = 0;

  const state: StoredTeardown = { status: "running", startedAt: new Date().toISOString(), finishedAt: null, error: null, steps: [], result: previous?.result ?? null };
  const step: Step = async (msg) => {
    state.steps.push({ at: new Date().toISOString(), msg });
    await writeTeardown(id, state).catch(() => {});
  };
  try {
    await step("Started.");
    let ad = loaded;
    if (ad.analysisVersion !== 2) {
      await step("Re-judging the older reading with Jev v2 first…");
      const res = await rejudgeV1(id);
      if (!res.ok) throw new Error(`The ad has no usable analysis: ${res.error}`);
      ad = (await prisma.competitorAd.findUnique({ where: { id }, select: AD_SELECT }))!;
    }
    const parsed = parseStoredAnalysis(ad.analysis, ad.analysisVersion);
    if (parsed?.version !== 2) throw new Error("Analyse the ad first.");
    const analysis = parsed.v2;

    // 1. perception: re-watch the video at high reasoning effort.
    const files = await loadCreativeFiles(ad);
    const measurements = (ad.measurements as VideoMeasurements | null) ?? null;
    let perception: CreativeReading | null = null;
    let perceptionModel: string | null = null;
    if (files.main?.kind === "video") {
      await step("Gemini is re-watching the video in depth…");
      const parts: ContentPart[] = [
        { type: "text", text: `Advertiser: ${ad.page.name}\nAd text:\n${ad.body ?? "(none)"}\nHeadline: ${ad.title ?? "(none)"}\nButton: ${ad.ctaText ?? "(none)"}` },
        { type: "video_url", video_url: { url: `data:${files.main.mimeType};base64,${files.main.bytes.toString("base64")}` } },
      ];
      if (measurements) parts.push({ type: "text", text: pacingNote(measurements) });
      // The re-watch deepens the evidence; without it the stored reading + frames still carry the analysis.
      const deep = await callCreativeHalves(parts, { maxTokens: 16_000, reasoning: DEEP_PERCEPTION }).catch(async (err: unknown) => {
        await step(`The deep re-watch failed (${err instanceof Error ? err.message.slice(0, 160) : String(err)}); continuing from the stored reading.`);
        return null;
      });
      if (deep) {
        perception = deep.data;
        perceptionModel = deep.model;
        cost += deep.cost;
      }
    }

    // Frames: larger ones from the archived video, else the stored filmstrip; the image itself for image ads.
    const images: { label: string; jpeg: Buffer }[] = [];
    if (files.main?.kind === "video") {
      const frames = await extractFrames(files.main.bytes, frameTimes(perception ?? analysis.creative, measurements?.durationSec ?? null), 640);
      for (const f of frames) images.push({ label: `Frame at ${f.atSec} s`, jpeg: Buffer.from(f.jpegBase64, "base64") });
    }
    if (!images.length) {
      for (const f of ((ad.frames as KeyFrame[] | null) ?? []).slice(0, 6)) images.push({ label: `Frame at ${f.atSec} s`, jpeg: Buffer.from(f.jpegBase64, "base64") });
    }
    if (files.main?.kind === "image") {
      const jpeg = await imageForModel(files.main.bytes);
      if (jpeg) images.push({ label: "The ad's image", jpeg });
    }

    // Evidence the analysis model gets (text-only facts; numbers come from code).
    const features = statsFeaturesV2({
      displayFormat: ad.displayFormat,
      ctaType: ad.ctaType,
      measurements: measurements ? { aspect: measurements.aspect, durationSec: measurements.durationSec, cuts: measurements.cuts } : null,
      thumbAspect: ad.thumb ? await thumbAspect(Buffer.from(ad.thumb)) : null,
      v2: analysis.creative && analysis.offerCopy ? { creative: analysis.creative, offerCopy: analysis.offerCopy } : null,
      v1: analysis.v1Reading,
      jev: analysis.decisions,
    });
    const facts: OfferFacts | null = await offerFactsForProductType(ad.productType).catch(() => null);
    const context = {
      ad: {
        advertiser: ad.page.name,
        source: ad.source === "own" ? "TNLU's own ad" : "competitor ad",
        format: ad.displayFormat,
        productType: ad.productType,
        text: ad.body,
        headline: ad.title,
        button: ad.ctaText,
        link: ad.linkUrl ?? ad.landingDomain,
      },
      tierEvidence: tierEvidence(ad),
      measured: measurements,
      reading: { creative: analysis.creative, offerCopy: analysis.offerCopy, olderReading: analysis.creative ? null : analysis.v1Reading },
      deeperReWatch: perception,
      judgements: analysis.decisions,
      statsFeatures: Object.entries(features).map(([key, value]) => ({ feature: STATS_FEATURES[key as keyof typeof STATS_FEATURES].label, value })),
      offerFacts: facts ?? "MISSING — see the rules for this case.",
    };
    const baseParts: ContentPart[] = [{ type: "text", text: JSON.stringify(context) }];
    for (const img of images) {
      baseParts.push({ type: "text", text: `${img.label}:` }, { type: "image_url", image_url: { url: `data:image/jpeg;base64,${img.jpeg.toString("base64")}` } });
    }

    // 2. analysis (Opus) in two halves, then the truth check on the remake — its half regenerated once if it fails.
    await step(`The strategist is analysing the ad (${images.length} frames${perception ? ", deep re-watch" : ""})…`);
    const analysisHalf = await writeHalf(TEARDOWN_ANALYSIS, "teardown_analysis", baseParts);
    cost += analysisHalf.cost;
    const actionParts = (extra: string | null): ContentPart[] => [
      ...baseParts,
      {
        type: "text",
        text: `Your analysis of this ad (JSON):\n${JSON.stringify(analysisHalf.data)}\nNow write what TNLU should steal and do better, the truth check, the remake and the risks.${extra ? `\n${extra}` : ""}`,
      },
    ];
    await step("The strategist is writing the remake for our product…");
    let actions = await writeHalf(TEARDOWN_ACTIONS, "teardown_actions", actionParts(null));
    cost += actions.cost;
    let truth: TeardownTruth | null = null;
    let truthModel: string | null = null;
    if (facts) {
      for (let round = 0; round < 2; round++) {
        await step(round === 0 ? "Jev is checking the remake against our product facts…" : "Re-checking the regenerated remake…");
        const remake = actions.data.remake;
        const check = await decide(
          {
            productFacts: facts,
            ad: {
              primaryText: remake.primaryTextKa,
              headline: remake.headlineKa,
              button: remake.cta,
              offer: remake.offerUsed,
              script: remake.beats.map((b) => ({ onScreen: b.onScreenTextKa, voiceOver: b.voKa, visual: b.visual })),
              claims: remake.claimsUsed.map((c) => c.claim),
            },
          },
          JEV_TRUTH,
        );
        cost += check.cost ?? 0;
        truthModel = check.model;
        const a = check.answers;
        const failing = a.unsupportedClaim.noul >= 0.5 || a.borrowsOtherProduct.noul >= 0.5;
        truth = {
          unsupportedClaim: a.unsupportedClaim.noul,
          borrowsOtherProduct: a.borrowsOtherProduct.noul,
          unconfirmedTerm: a.unconfirmedTerm.noul,
          regenerated: round === 1,
          flagged: failing && round === 1,
        };
        if (!failing || round === 1) break;
        await step("The remake promised something our facts do not support — regenerating it once…");
        actions = await writeHalf(
          TEARDOWN_ACTIONS,
          "teardown_actions",
          actionParts(
            `A truth check flagged your previous remake (unsupported-claim probability ${a.unsupportedClaim.noul.toFixed(2)}, other-product-feature probability ${a.borrowsOtherProduct.noul.toFixed(2)}); its primary text was: ${remake.primaryTextKa}\nThe remake may only claim what offerFacts states.`,
          ),
        );
        cost += actions.cost;
      }
    }
    const written = { data: mergeTeardownHalves(analysisHalf.data, actions.data), model: actions.model };

    const result: TeardownResult = {
      teardown: written.data,
      perception,
      truth,
      tier: ad.tier,
      factsSku: facts?.sku ?? null,
      sawVideo: perception !== null,
      frames: images.length,
      models: { perception: perceptionModel, analysis: written.model, truth: truthModel },
      costUsd: Math.round(cost * 10_000) / 10_000,
    };
    state.status = "done";
    state.finishedAt = new Date().toISOString();
    state.result = result;
    state.steps.push({ at: state.finishedAt, msg: `Done ($${result.costUsd.toFixed(3)}).` });
    await writeTeardown(id, state, { teardownAt: new Date(), teardownModel: written.model });
    return { ok: true, costUsd: result.costUsd };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    state.status = "error";
    state.error = error.slice(0, 500);
    state.finishedAt = new Date().toISOString();
    await writeTeardown(id, state).catch(() => {});
    return { ok: false, error, costUsd: Math.round(cost * 10_000) / 10_000 };
  }
}

type Candidate = { id: string; pageId: string; conceptId: string | null; tier: string | null; teardown: unknown; source: string };

/** Which winners need a (new) teardown, in priority order. Pure, for tests. */
export function pickTeardownTargets(
  competitors: Candidate[],
  own: (Candidate & { conversations: number })[],
  limit: number,
): string[] {
  const done = (c: Candidate) => {
    const t = parseStoredTeardown(c.teardown);
    return t?.result && t.result.tier === c.tier ? t : null;
  };
  const picked: string[] = [];
  const perPage = new Map<string, number>();
  const concepts = new Set<string>();
  for (const c of [...competitors, ...own]) {
    if (done(c)) {
      perPage.set(c.pageId, (perPage.get(c.pageId) ?? 0) + 1);
      if (c.conceptId) concepts.add(c.conceptId);
    }
  }
  for (const c of competitors) {
    if (done(c) || isTeardownRunning(parseStoredTeardown(c.teardown))) continue;
    if ((perPage.get(c.pageId) ?? 0) >= 2 || (c.conceptId && concepts.has(c.conceptId))) continue;
    picked.push(c.id);
    perPage.set(c.pageId, (perPage.get(c.pageId) ?? 0) + 1);
    if (c.conceptId) concepts.add(c.conceptId);
  }
  for (const c of own) {
    if (c.conversations < MIN_OWN_CONVERSATIONS || done(c) || isTeardownRunning(parseStoredTeardown(c.teardown))) continue;
    if (c.conceptId && concepts.has(c.conceptId)) continue;
    picked.push(c.id);
    if (c.conceptId) concepts.add(c.conceptId);
  }
  return picked.slice(0, limit);
}

/** Teardowns for winners that lack a current one, until `limit` or the cost cap (COMPETITOR_TEARDOWN_MAX_USD, default $1). */
export async function runTeardowns(limit: number): Promise<{ done: number; costUsd: number }> {
  const cap = Number(process.env.COMPETITOR_TEARDOWN_MAX_USD) || 1;
  const select = { id: true, pageId: true, conceptId: true, tier: true, teardown: true, source: true, realMetrics: true, scoreDetail: true } as const;
  const [competitors, own] = await Promise.all([
    prisma.competitorAd.findMany({
      where: { source: "ad_library", tier: "winner", page: { status: "competitor" } },
      select,
      orderBy: { score: { sort: "desc", nulls: "last" } },
    }),
    prisma.competitorAd.findMany({ where: { source: "own", tier: "winner" }, select, orderBy: { score: { sort: "desc", nulls: "last" } } }),
  ]);
  const ownRows = own.map((o) => ({ ...o, conversations: (o.realMetrics as { conversations?: number } | null)?.conversations ?? 0 }));
  const targets = pickTeardownTargets(competitors, ownRows, limit);
  let done = 0;
  let costUsd = 0;
  for (const id of targets) {
    if (costUsd >= cap) break;
    const res = await teardownAd(id);
    costUsd += res.costUsd;
    if (res.ok) done++;
  }
  return { done, costUsd: Math.round(costUsd * 10_000) / 10_000 };
}
