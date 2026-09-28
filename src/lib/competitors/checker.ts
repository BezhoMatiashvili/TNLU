import type { Prisma } from "@prisma/client";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { WRITER_MODEL, generateStructured } from "@/lib/competitors/models";
import { analyzeCreativeMaterial } from "@/lib/competitors/analyze";
import { resolveInRoot } from "@/lib/competitors/archive";
import { loadMarketAds, type MarketAd } from "@/lib/competitors/marketData";
import { getCustomerVoice } from "@/lib/competitors/customerVoice";
import { OBJECTION_LABEL, labelOf, resolveSegment } from "@/lib/competitors/labels";
import { buildOfferFacts, productTypeOf } from "@/lib/competitors/offerFacts";
import { PreflightReport, statsFeaturesV2, type StatsFeatureKey } from "@/lib/competitors/taxonomy";
import { medianOf } from "@/lib/competitors/scoring";
import { featureChecks, nearest, ruleChecks, scoreChecks, type CheckRow, type Features } from "@/lib/competitors/checkerScore";
import { marketOverview, segmentEvidence } from "@/lib/competitors/advisor/intel";
import { judgeDraft, type DraftJudgement } from "@/lib/competitors/advisor/judge";
import { clip, hookOf, onScreenTextOf, transcriptOf } from "@/lib/competitors/advisor/readings";
import { clampArrays, unbounded } from "@/lib/competitors/advisor/schemaTools";

/**
 * Pre-flight check of one of OUR draft ads before money is spent (taxonomy §7). The draft is read
 * exactly like a competitor ad (B's analyzeCreativeMaterial: Gemini watches + reads, Jev J1-J3), its
 * STATS vector is compared with the winning profile of its product segment and with rules R1-R9,
 * then code scores it and picks the verdict. Also: the nearest winners, what comparable own ads
 * actually cost (an empirical range, not a prediction), which top customer objections it answers,
 * and its price against the market. WRITER_MODEL only words the fixes; code overwrites every number.
 *
 * Runs as a background job on a competitor_ad_check row (running → done | error, `steps` polled).
 */

export const CTA_TYPES = ["MESSAGE_PAGE", "WHATSAPP_MESSAGE", "SHOP_NOW", "LEARN_MORE", "ORDER_NOW", "CALL_NOW"] as const;
export const CTA_LABEL: Record<(typeof CTA_TYPES)[number], string> = {
  MESSAGE_PAGE: "Send message",
  WHATSAPP_MESSAGE: "Send WhatsApp message",
  SHOP_NOW: "Shop now",
  LEARN_MORE: "Learn more",
  ORDER_NOW: "Order now",
  CALL_NOW: "Call now",
};

export type CheckStep = { at: string; label: string; status: "running" | "done" | "error"; ms?: number };

export type Scorecard = {
  report: PreflightReport;
  features: Features;
  judgement: DraftJudgement | null;
  nearest: { id: string; adArchiveId: string; advertiser: string; source: string; tier: string | null; similarityPct: number; shared: StatsFeatureKey[]; differs: StatsFeatureKey[] }[];
  comparable: { id: string; adArchiveId: string; costPerConversation: number | null; costIndex: number | null; similarityPct: number }[];
  voice: { key: string; label: string; sharePct: number; chats: number; answered: boolean }[];
  voiceChats: number;
  price: { ourPriceGel: number; stated: boolean; marketMedianGel: number | null; marketMinGel: number | null; marketMaxGel: number | null; n: number; position: "below" | "around" | "above" | "unknown"; note: string | null };
  facts: { sku: string; priceGel: number; priceSource: string; needsOwnerConfirmation: string[] };
  segment: string;
  warnings: string[];
};

/** What the writer fills: words only. Everything numeric in the report comes from code. */
const PreflightDraft = z.object({
  headline: PreflightReport.shape.headline,
  checkNotes: z
    .array(
      z.object({
        statKey: z.string().describe("The check's statKey, exactly as given."),
        ours: z.string().describe("English, one short sentence: what the draft does here, concretely."),
        fix: z.string().nullable().describe("English: the concrete edit that turns a miss into a match; null for matched or neutral checks."),
      }),
    )
    .max(25)
    .describe("One note per check you were given, same statKeys."),
  truthIssues: PreflightReport.shape.truthIssues,
  languageFixes: PreflightReport.shape.languageFixes,
  topFixes: PreflightReport.shape.topFixes,
  testNext: PreflightReport.shape.testNext,
  costNote: z.string().describe("English, one sentence: what the comparable own-ad cost range means and does not mean (an empirical range from similar past ads, not a prediction)."),
});

const WRITER_SYSTEM = `You are a senior performance-marketing reviewer checking a DRAFT Facebook/Instagram ad for TNLU, a Georgian security-camera shop that sells through Messenger (sales close in chat; a courier delivers).
You get the draft, how it was read, the checks code computed (status, evidence counts, grade), the product facts, truth-check results, customer objections and market prices. Code has already decided every status, number and the verdict — never contradict them and never invent numbers.
Write: a one-sentence headline (the single most important change, or why it is ready); for every check a short "ours" and, for misses and risks, a concrete "fix"; truth issues ONLY for claims the product facts do not back (quote the draft's exact words); language fixes for real Georgian errors (misspellings, calques, Russianisms) with native corrections; the 3-5 highest-value edits as topFixes with Georgian before/after lines where it is a text change (the after line must be natural native Georgian and use only product facts); and the single best variable to A/B test next.
Truth: claims only from productFacts.facts; never productFacts.notTrue; never a needsOwnerConfirmation term.`;

function stepLog(checkId: string) {
  const steps: CheckStep[] = [];
  let chain: Promise<unknown> = Promise.resolve();
  const persist = () => {
    const snapshot = steps.map((s) => ({ ...s }));
    chain = chain.then(() => prisma.competitorAdCheck.update({ where: { id: checkId }, data: { steps: snapshot as unknown as Prisma.InputJsonValue } }).catch(() => undefined));
  };
  return {
    steps,
    start(label: string) {
      const s: CheckStep = { at: new Date().toISOString(), label, status: "running" };
      steps.push(s);
      persist();
      const t0 = Date.now();
      return (status: "done" | "error" = "done", suffix = "") => {
        s.status = status;
        s.ms = Date.now() - t0;
        if (suffix) s.label = `${s.label} ${suffix}`;
        persist();
      };
    },
    flush: () => chain,
  };
}

const MIME_BY_EXT: Record<string, string> = { mp4: "video/mp4", mov: "video/quicktime", jpg: "image/jpeg", png: "image/png", webp: "image/webp" };

/** Unverifiable ratings, reviews and customer counts ("4.9 ★", "1000 happy customers"). */
function unverifiableRatings(texts: string[], proof: { type: string; form: string; detail: string }[]): string[] {
  const out = proof
    .filter((p) => p.form === "stated_only" && ["star_rating", "review_or_comment_screenshot", "sales_or_customer_count"].includes(p.type))
    .map((p) => clip(p.detail, 60)!);
  for (const t of texts) {
    const m = /\b\d[.,]\d\s*\/\s*5\b|\d[.,]\d\s*★|★{3,}|⭐{3,}/.exec(t);
    if (m) out.push(m[0]);
  }
  return [...new Set(out)].slice(0, 4);
}

/** The draft's own words (copy, headline, voice, on-screen text), to verify a quoted truth issue exists. */
const normalise = (t: string) => t.toLowerCase().replace(/\s+/g, " ").trim();

export async function runCheck(checkId: string): Promise<void> {
  const log = stepLog(checkId);
  let cost = 0;
  const warnings: string[] = [];
  try {
    const row = await prisma.competitorAdCheck.findUnique({ where: { id: checkId } });
    if (!row || row.status !== "running") return;

    let done = log.start("Loading our product facts…");
    const facts = await buildOfferFacts(row.productSku);
    const product = await prisma.product.findUnique({
      where: { sku: row.productSku },
      select: { category: true, name: true, nameKa: true, description: true, bundleComponents: { select: { product: { select: { category: true, name: true, description: true } } } } },
    });
    const typeSource = product?.bundleComponents[0]?.product ?? product;
    const productType = typeSource ? productTypeOf(typeSource) : null;
    const segment = resolveSegment(productType);
    done();

    let media: { kind: "video" | "image"; bytes: Buffer; mimeType: string } | null = null;
    if (row.mediaFile && (row.mediaKind === "video" || row.mediaKind === "image")) {
      const abs = resolveInRoot(row.mediaFile);
      const bytes = abs ? await readFile(abs).catch(() => null) : null;
      if (bytes) media = { kind: row.mediaKind, bytes, mimeType: MIME_BY_EXT[row.mediaFile.split(".").pop() ?? ""] ?? (row.mediaKind === "video" ? "video/mp4" : "image/jpeg") };
      else warnings.push("The uploaded file could not be read back; the check used the text only.");
    }

    done = log.start(media ? `Watching the ${media.kind} and reading the copy (Gemini) — Jev judges it like a competitor ad…` : "Reading the copy (Gemini) — Jev judges it like a competitor ad…");
    const cta = (CTA_TYPES as readonly string[]).includes(row.cta ?? "") ? (row.cta as (typeof CTA_TYPES)[number]) : "MESSAGE_PAGE";
    const read = await analyzeCreativeMaterial({
      advertiser: "TNLU Security",
      body: row.primaryText,
      title: row.headline,
      ctaText: CTA_LABEL[cta],
      ctaType: cta,
      linkDescription: null,
      displayFormat: media?.kind === "video" ? "VIDEO" : media?.kind === "image" ? "IMAGE" : null,
      platforms: ["FACEBOOK", "INSTAGRAM"],
      media,
      productTypeHint: productType,
    });
    cost += read.costUsd;
    warnings.push(...read.analysis.warnings);
    const frames = read.frames.length ? read.frames : read.thumb ? [{ atSec: 0, jpegBase64: read.thumb.toString("base64") }] : [];
    await prisma.competitorAdCheck.update({
      where: { id: checkId },
      data: {
        reading: { creative: read.analysis.creative, offerCopy: read.analysis.offerCopy, copyMetrics: read.analysis.copyMetrics, sawMedia: read.analysis.sawMedia } as unknown as Prisma.InputJsonValue,
        decisions: read.analysis.decisions as unknown as Prisma.InputJsonValue,
        measurements: (read.measurements ?? undefined) as Prisma.InputJsonValue | undefined,
        frames: frames as unknown as Prisma.InputJsonValue,
      },
    });
    done("done", `(${read.analysis.sawMedia === "text" ? "text only" : `saw the ${read.analysis.sawMedia}`})`);

    const creative = read.analysis.creative;
    const offerCopy = read.analysis.offerCopy;
    const j = read.analysis.decisions;
    const features = statsFeaturesV2({
      displayFormat: media?.kind === "video" ? "VIDEO" : media?.kind === "image" ? "IMAGE" : null,
      ctaType: cta,
      measurements: read.measurements ? { aspect: read.measurements.aspect, durationSec: read.measurements.durationSec, cuts: read.measurements.cuts } : null,
      // A text-only draft has no frame shape to measure.
      thumbAspect: media ? read.thumbAspect : null,
      v2: creative && offerCopy ? { creative, offerCopy } : null,
      v1: null,
      jev: j,
    });
    if (!media) {
      // Without a creative, Jev's judgements of the picture are guesses from the text: do not score them.
      for (const k of ["thumb_stop_high", "product_by_3s", "face_first_2s", "shows_app_live_view", "shows_real_footage", "repurposed_foreign", "hook_caught_on_camera"] as StatsFeatureKey[]) delete features[k];
    }

    done = log.start(`Comparing with what wins in ${segment.label} (competitors and our own ads)…`);
    const reading = { v2: read.analysis, v1: null };
    const draftTexts = [row.primaryText ?? "", row.headline ?? "", transcriptOf(reading).ka ?? "", ...onScreenTextOf(reading)].filter(Boolean);
    const [evidence, competitorAds, ownAds, voice, overview, truth] = await Promise.all([
      segmentEvidence(productType),
      loadMarketAds("ad_library"),
      loadMarketAds("own"),
      getCustomerVoice({ productType }),
      marketOverview({ productType }).catch(() => null),
      judgeDraft(facts, { primaryText: row.primaryText, headline: row.headline, button: CTA_LABEL[cta], voiceOver: transcriptOf(reading).ka, onScreenText: onScreenTextOf(reading).slice(0, 20) }).catch(() => null),
    ]);
    cost += truth?.cost ?? 0;
    const featureRows = featureChecks(features, evidence.rows.competitors, evidence.rows.own);
    const rules = ruleChecks({
      truth: truth ? truth.judgement : null,
      hasMedia: Boolean(media),
      isVideo: media?.kind === "video",
      productInFirst3s: media ? j.creative.productInFirst3s.noul : null,
      vertical: media ? (features.vertical ?? null) : null,
      soundOffClear: media?.kind === "video" ? j.creative.soundOffClear.noul : null,
      ctaClarity: j.offer.ctaClarity.score,
      nativeGeorgianQuality: j.creative.nativeGeorgianQuality.score,
      languageIssues: offerCopy?.copy.languageIssues.length ?? 0,
      messenger: j.offer.conversionChannel.choice === "messenger" || cta === "MESSAGE_PAGE",
      otherBrands: creative?.branding.otherBrands ?? [],
      unverifiableRatings: unverifiableRatings(draftTexts, creative?.proof ?? []),
      sensationalBeforeAfter: j.creative.creativeArchetype.choice === "before_after" && j.message.emotionalDriver.choice === "fear_threat",
    });
    const rows: CheckRow[] = [...rules, ...featureRows];

    // Nearest winners (competitors and our own), by STATS vector; the same product family gets a bonus.
    const family = (ad: MarketAd) => resolveSegment(ad.productType).family;
    const winners = [...competitorAds, ...ownAds].filter((a) => a.tier === "winner" && Object.keys(a.features).length);
    const near = nearest(features, segment.family, winners.map((a) => ({ id: a.id, adArchiveId: a.adArchiveId, features: a.features, family: family(a), ad: a })), 3);
    // Comparable own ads: one per creative family (its biggest spender), the 5 nearest.
    const ownByFamily = new Map<string, MarketAd>();
    for (const a of ownAds.filter((x) => x.own && Object.keys(x.features).length)) {
      const cur = ownByFamily.get(a.familyKey);
      if (!cur || (a.own!.spend > cur.own!.spend)) ownByFamily.set(a.familyKey, a);
    }
    const comparable = nearest(features, segment.family, [...ownByFamily.values()].map((a) => ({ id: a.id, adArchiveId: a.adArchiveId, features: a.features, family: family(a), ad: a })), 5);
    const cpcs = comparable.map((c) => c.ad.own!.costPerConversation).filter((v): v is number => v !== null);
    const indices = comparable.map((c) => c.ad.own!.costIndex).filter((v): v is number => v !== null);

    // Customer voice: which of the segment's top objections the draft answers.
    const answered = new Set<string>((offerCopy?.objections ?? []).map((o) => o.objection));
    const voiceRows = voice.objections.filter((o) => o.key !== "other").slice(0, 6).map((o) => ({ key: o.key, label: labelOf(OBJECTION_LABEL, o.key), sharePct: o.sharePct, chats: o.chats, answered: answered.has(o.key) }));

    // Price position: the price the draft states (single item), else our catalog price.
    const stated = (offerCopy?.offer.prices ?? []).find((p) => p.kind === "current")?.amountGel ?? null;
    const ourPrice = stated ?? facts.priceGel;
    const landscape = overview?.prices.find((p) => p.productType === productType) ?? null;
    const median = landscape?.medianGel ?? null;
    const price: Scorecard["price"] = {
      ourPriceGel: ourPrice,
      stated: stated !== null,
      marketMedianGel: median,
      marketMinGel: landscape?.minGel ?? null,
      marketMaxGel: landscape?.maxGel ?? null,
      n: landscape?.n ?? 0,
      position: median === null ? "unknown" : ourPrice < median * 0.95 ? "below" : ourPrice > median * 1.05 ? "above" : "around",
      note: landscape?.note ?? (landscape ? null : "No competitor price for this product type yet."),
    };
    done();

    const provisional = scoreChecks(rows);
    done = log.start(`Writing the fixes (${WRITER_MODEL()})…`);
    const written = await generateStructured({
      schema: unbounded(PreflightDraft),
      schemaName: "preflight_notes",
      model: WRITER_MODEL(),
      system: WRITER_SYSTEM,
      user: [
        `DRAFT: ${JSON.stringify({ primaryText: row.primaryText, headline: row.headline, button: CTA_LABEL[cta], media: media?.kind ?? "none" })}`,
        `HOW IT WAS READ: ${clip(JSON.stringify({ hook: hookOf(reading), transcript: transcriptOf(reading), onScreenText: onScreenTextOf(reading).slice(0, 15), summary: offerCopy?.summary, languageIssues: offerCopy?.copy.languageIssues, objectionsAnswered: offerCopy?.objections, claims: offerCopy?.claims }), 8_000)}`,
        `PRODUCT FACTS (productFacts): ${JSON.stringify(facts)}`,
        `TRUTH CHECK (Jev, probabilities; ≥ 0.5 fails): ${JSON.stringify(truth?.judgement ?? "not available")}`,
        `CHECKS (computed by code — keep statuses): ${JSON.stringify(rows.map((r) => ({ statKey: r.statKey, category: r.category, status: r.status, ours: r.ours, winners: r.winnersN !== null ? `${r.winnersK}/${r.winnersN}` : null, others: r.othersN !== null ? `${r.othersK}/${r.othersN}` : null, ownEvidence: r.ownEvidence, grade: r.evidenceGrade, priority: r.priority })))}`,
        `SCORE ${provisional.scorePct}% · VERDICT ${provisional.verdict}`,
        `TOP CUSTOMER OBJECTIONS (${voice.chats} chats): ${JSON.stringify(voiceRows)}`,
        `PRICE: ${JSON.stringify(price)}`,
        `COMPARABLE OWN ADS: n=${comparable.length}, cost per conversation ${cpcs.length ? `${Math.min(...cpcs)}–${Math.max(...cpcs)} USD` : "unknown"}`,
      ].join("\n\n"),
      maxTokens: 8_000,
      temperature: 0.4,
    });
    cost += written.cost ?? 0;
    const notes = clampArrays(written.data, PreflightDraft);
    done();

    // The writer's truth issues count only when the quoted words are really in the draft.
    const haystack = normalise(draftTexts.join(" \n "));
    const truthIssues = notes.truthIssues.filter((t) => t.quote.trim() && haystack.includes(normalise(t.quote)));
    if (truthIssues.length < notes.truthIssues.length) warnings.push(`${notes.truthIssues.length - truthIssues.length} suggested truth issue(s) quoted words that are not in the draft and were ignored.`);
    const { scorePct, verdict } = scoreChecks(rows, truthIssues.length);
    const noteByKey = new Map(notes.checkNotes.map((n) => [n.statKey, n]));
    const report: PreflightReport = {
      verdict,
      headline: notes.headline,
      scorePct,
      checks: rows.slice(0, 25).map((r) => {
        const note = noteByKey.get(r.statKey);
        const failing = r.status === "miss" || r.status === "risk";
        return {
          statKey: r.statKey,
          category: r.category,
          status: r.status,
          ours: note?.ours || r.ours,
          winnersK: r.winnersK,
          winnersN: r.winnersN,
          othersK: r.othersK,
          othersN: r.othersN,
          ownEvidence: r.ownEvidence,
          evidenceGrade: r.evidenceGrade,
          fix: failing ? (note?.fix ?? r.fix) : null,
          priority: r.priority,
        };
      }),
      truthIssues,
      languageFixes: notes.languageFixes,
      nearestWinners: near.map((n) => ({ adArchiveId: n.adArchiveId, similarityPct: n.similarityPct, shared: n.shared.slice(0, 6), differs: n.differs.slice(0, 6) })),
      comparableOwnAds: {
        n: comparable.length,
        costPerConversationRange: cpcs.length ? `${Math.min(...cpcs).toFixed(2)}–${Math.max(...cpcs).toFixed(2)} USD` : null,
        costIndexMedian: indices.length ? Math.round((medianOf(indices) ?? 0) * 100) / 100 : null,
        note: notes.costNote,
      },
      topFixes: notes.topFixes,
      testNext: notes.testNext,
    };
    const scorecard: Scorecard = {
      report,
      features,
      judgement: truth?.judgement ?? null,
      nearest: near.map((n) => ({ id: n.id, adArchiveId: n.adArchiveId, advertiser: n.ad.pageName, source: n.ad.source, tier: n.ad.tier, similarityPct: n.similarityPct, shared: n.shared, differs: n.differs })),
      comparable: comparable.map((c) => ({ id: c.id, adArchiveId: c.adArchiveId, costPerConversation: c.ad.own!.costPerConversation, costIndex: c.ad.own!.costIndex, similarityPct: c.similarityPct })),
      voice: voiceRows,
      voiceChats: voice.chats,
      price,
      facts: { sku: facts.sku, priceGel: facts.priceGel, priceSource: facts.priceSource, needsOwnerConfirmation: facts.needsOwnerConfirmation },
      segment: segment.label,
      warnings,
    };
    await log.flush();
    await prisma.competitorAdCheck.update({
      where: { id: checkId },
      data: {
        status: "done",
        scorecard: scorecard as unknown as Prisma.InputJsonValue,
        steps: log.steps as unknown as Prisma.InputJsonValue,
        model: written.model,
        costUsd: Math.round(cost * 10_000) / 10_000,
        finishedAt: new Date(),
      },
    });
  } catch (err) {
    await log.flush();
    const message = err instanceof Error ? err.message : String(err);
    await prisma.competitorAdCheck
      .update({
        where: { id: checkId },
        data: { status: "error", error: clip(`The check could not finish: ${message}`, 500), steps: log.steps as unknown as Prisma.InputJsonValue, costUsd: Math.round(cost * 10_000) / 10_000, finishedAt: new Date() },
      })
      .catch(() => undefined);
  }
}

/** Checks cut off by a restart are marked failed, so the page stops polling them. */
export async function markStaleChecks(): Promise<void> {
  await prisma.competitorAdCheck.updateMany({
    where: { status: "running", createdAt: { lt: new Date(Date.now() - 15 * 60_000) } },
    data: { status: "error", error: "Interrupted (the server restarted during the check). Run it again.", finishedAt: new Date() },
  });
}

export async function getCheck(id: string) {
  await markStaleChecks();
  const row = await prisma.competitorAdCheck.findUnique({
    where: { id },
    select: { id: true, createdAt: true, finishedAt: true, status: true, productSku: true, primaryText: true, headline: true, cta: true, mediaKind: true, steps: true, scorecard: true, model: true, costUsd: true, error: true, frames: true },
  });
  if (!row) return null;
  const frames = Array.isArray(row.frames) ? row.frames.length : 0;
  return {
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
    status: row.status,
    productSku: row.productSku,
    primaryText: row.primaryText,
    headline: row.headline,
    cta: row.cta,
    mediaKind: row.mediaKind,
    frames,
    steps: (Array.isArray(row.steps) ? row.steps : []) as CheckStep[],
    scorecard: (row.scorecard as Scorecard | null) ?? null,
    model: row.model,
    costUsd: row.costUsd,
    error: row.error,
  };
}
export type CheckView = NonNullable<Awaited<ReturnType<typeof getCheck>>>;

export async function listChecks(take = 20) {
  await markStaleChecks();
  const rows = await prisma.competitorAdCheck.findMany({
    orderBy: { createdAt: "desc" },
    take,
    select: { id: true, createdAt: true, status: true, productSku: true, headline: true, primaryText: true, mediaKind: true, scorecard: true },
  });
  return rows.map((r) => {
    const card = r.scorecard as Scorecard | null;
    return {
      id: r.id,
      createdAt: r.createdAt.toISOString(),
      status: r.status,
      productSku: r.productSku,
      title: clip(r.headline || r.primaryText || "(no text)", 80) ?? "",
      mediaKind: r.mediaKind,
      verdict: card?.report.verdict ?? null,
      scorePct: card?.report.scorePct ?? null,
    };
  });
}
