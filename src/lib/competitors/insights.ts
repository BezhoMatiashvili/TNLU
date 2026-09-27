import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { RELEVANT_AT } from "@/lib/competitors/analyze";
import { WRITER_MODEL, generateStructured } from "@/lib/competitors/models";
import { AD_QUESTIONS, InsightReport, type StoredAdAnalysis } from "@/lib/competitors/schemas";
import type { VideoMeasurements } from "@/lib/competitors/media";
import { medianOf } from "@/lib/competitors/scoring";

/**
 * "What separates the ads that work from the ones that don't."
 *
 * Code does the counting, the model does the explaining — never the other way round. Every analysed
 * ad is flattened into yes/no features (Jev's choices and probabilities, Gemini's observations, the
 * ffmpeg measurements, the delivery facts). For each feature we count how often it appears among
 * winners vs the comparison group, with the group sizes. Only then does Gemini 2.5 Pro read that
 * table plus real example ads and write the report — and the table travels with the sizes, so a
 * difference between 3 ads and 2 ads is reported as the noise it is.
 */

/** Below this many ads in either group, no difference is treated as a finding. */
export const MIN_GROUP = 4;

type FeatureRow = {
  feature: string;
  label: string;
  winners: number;
  winnersN: number;
  others: number;
  othersN: number;
  /** Winners' share minus the comparison group's share, in percentage points. */
  diffPts: number;
};

export type InsightStats = {
  comparison: "winners_vs_losers" | "winners_vs_rest";
  winnersN: number;
  othersN: number;
  features: FeatureRow[];
  medians: { label: string; winners: number | null; others: number | null }[];
};

type AnalysedAd = {
  id: string;
  adArchiveId: string;
  tier: string;
  body: string | null;
  displayFormat: string | null;
  platforms: string[];
  ctaType: string | null;
  collationCount: number | null;
  pageName: string;
  analysis: StoredAdAnalysis;
  measurements: VideoMeasurements | null;
  lifetimeDays: number | null;
  realMetrics?: unknown;
};

/** Both comparisons of one report: competitors judged by behaviour, our ads by real cost per result. */
export type InsightStatsPair = { competitors: InsightStats; own: InsightStats | null };

const EMOJI = /\p{Extended_Pictographic}/gu;

/** Flattens one ad into labelled yes/no features. Exported for tests. */
export function adFeatures(ad: AnalysedAd): Record<string, { label: string; value: boolean }> {
  const f: Record<string, { label: string; value: boolean }> = {};
  const set = (key: string, label: string, value: boolean) => (f[key] = { label, value });
  const d = ad.analysis.decisions as unknown as Record<string, { type: string; choice?: string; noul?: number; score?: number }>;
  const r = ad.analysis.reading;

  for (const [key, question] of Object.entries(AD_QUESTIONS)) {
    if (key === "relevant" || key === "productType") continue;
    const ans = d[key];
    if (!ans) continue;
    if (question.type === "choice") {
      // Every option is a feature on every ad — the options NOT picked count as "no" — so
      // "hookType: problem_fear" is a share of all ads, not of the ads that happened to pick it.
      for (const option of Object.keys(question.criteria)) set(`${key}=${option}`, `${key}: ${option}`, ans.choice === option);
    } else if (question.type === "noul" && ans.noul !== undefined) {
      set(key, key, ans.noul >= 0.5);
    } else if (question.type === "score" && ans.score !== undefined) {
      set(`${key}:high`, `${key} high`, ans.score >= 2);
    }
  }
  set("video", "video creative", ad.displayFormat === "VIDEO");
  set("voiceover", "has voiceover", r.audio.hasVoiceover);
  set("subtitles", "subtitles", r.audio.subtitles);
  set("music", "has music", Boolean(r.audio.music));
  set("cameraFootage", "shows the camera's own footage", r.visuals.showsCameraFootage);
  set("phoneApp", "shows the phone app", r.visuals.showsPhoneApp);
  set("people", "people on screen", Boolean(r.visuals.people));
  set("heavyText", "heavy text overlay", r.visuals.textDensity === "heavy");
  set("vertical", "vertical creative", r.visuals.orientation === "vertical");
  set("priceEarly", "price shown in first 5s", r.timing.priceFirstShownSec !== null && r.timing.priceFirstShownSec <= 5);
  set("ctaInCreative", "call to action inside the creative", r.timing.callToActionSec !== null);
  set("short", "video ≤ 15s", r.timing.durationSec !== null && r.timing.durationSec <= 15);
  set("long", "video > 30s", r.timing.durationSec !== null && r.timing.durationSec > 30);
  set("priceInText", "price in the ad text", /\d+\s*(₾|ლარ|gel)/i.test(ad.body ?? ""));
  set("longCopy", "long copy (> 80 words)", (ad.body ?? "").split(/\s+/).filter(Boolean).length > 80);
  set("emojiHeavy", "5+ emojis in the text", ((ad.body ?? "").match(EMOJI)?.length ?? 0) >= 5);
  set("messengerCta", "button: send message", ad.ctaType === "MESSAGE_PAGE");
  set("instagram", "runs on Instagram", ad.platforms.includes("INSTAGRAM"));
  set("manyPlacements", "4+ placements", ad.platforms.length >= 4);
  const m = ad.measurements;
  if (m) {
    set("fastCuts", "fast editing (≥ 3 cuts / 10s)", (m.cutsPerTenSec ?? 0) >= 3);
    set("loud", "loud mix (≥ -14 LUFS)", m.loudnessLufs !== null && m.loudnessLufs >= -14);
    set("deadAir", "silent first 0.5s+", (m.silentStartSec ?? 0) >= 0.5);
  }
  return f;
}

async function loadAnalysedAds(source: "ad_library" | "own"): Promise<AnalysedAd[]> {
  const rows = await prisma.competitorAd.findMany({
    where: {
      source,
      relevance: { gte: RELEVANT_AT },
      analysisError: null,
      analyzedAt: { not: null },
      tier: { in: ["winner", "average", "loser"] },
      page: { status: source === "own" ? "self" : "competitor" },
    },
    select: {
      id: true, adArchiveId: true, tier: true, body: true, displayFormat: true, platforms: true, ctaType: true,
      collationCount: true, analysis: true, measurements: true, scoreDetail: true, realMetrics: true, page: { select: { name: true } },
    },
  });
  return rows
    .filter((r) => r.analysis)
    .map((r) => ({
      ...r,
      tier: r.tier!,
      pageName: r.page.name,
      analysis: r.analysis as unknown as StoredAdAnalysis,
      measurements: (r.measurements as VideoMeasurements | null) ?? null,
      lifetimeDays: (r.scoreDetail as { lifetimeDays?: number } | null)?.lifetimeDays ?? null,
    }));
}

export function computeStats(ads: AnalysedAd[]): InsightStats {
  const winners = ads.filter((a) => a.tier === "winner");
  const losers = ads.filter((a) => a.tier === "loser");
  const comparison = losers.length >= MIN_GROUP ? "winners_vs_losers" : "winners_vs_rest";
  const others = comparison === "winners_vs_losers" ? losers : ads.filter((a) => a.tier !== "winner");

  const featW = winners.map(adFeatures);
  const featO = others.map(adFeatures);
  const keys = new Set([...featW, ...featO].flatMap((f) => Object.keys(f)));
  const features: FeatureRow[] = [];
  for (const key of keys) {
    const label = featW.find((f) => f[key])?.[key]?.label ?? featO.find((f) => f[key])?.[key]?.label ?? key;
    const w = featW.filter((f) => f[key]?.value).length;
    const o = featO.filter((f) => f[key]?.value).length;
    // Features only measured on some ads (ffmpeg) are compared among the ads that have them.
    const wN = featW.filter((f) => f[key]).length || featW.length;
    const oN = featO.filter((f) => f[key]).length || featO.length;
    if (wN === 0 || oN === 0) continue;
    features.push({ feature: key, label, winners: w, winnersN: wN, others: o, othersN: oN, diffPts: Math.round((w / wN - o / oN) * 100) });
  }
  features.sort((a, b) => Math.abs(b.diffPts) - Math.abs(a.diffPts));

  const num = (list: AnalysedAd[], pick: (a: AnalysedAd) => number | null | undefined) =>
    medianOf(list.map(pick).filter((v): v is number => typeof v === "number"));
  const medianRows: [string, (a: AnalysedAd) => number | null | undefined][] = [
    ["days running", (a) => a.lifetimeDays],
    ["video length (s)", (a) => a.analysis.reading.timing.durationSec],
    ["second the product appears", (a) => a.analysis.reading.timing.productFirstSeenSec],
    ["scenes", (a) => (a.displayFormat === "VIDEO" ? a.analysis.reading.timeline.length : null)],
    ["cuts per 10s", (a) => a.measurements?.cutsPerTenSec],
    ["loudness (LUFS)", (a) => a.measurements?.loudnessLufs],
    ["words of copy", (a) => (a.body ?? "").split(/\s+/).filter(Boolean).length],
    ["lowest price (₾)", (a) => (a.analysis.reading.offer.pricesGel.length ? Math.min(...a.analysis.reading.offer.pricesGel) : null)],
    ["hook strength (0-3)", (a) => (a.analysis.decisions.hookStrength as { score: number }).score],
    ["offer clarity (0-3)", (a) => (a.analysis.decisions.offerClarity as { score: number }).score],
  ];
  return {
    comparison,
    winnersN: winners.length,
    othersN: others.length,
    features: features.slice(0, 40),
    medians: medianRows.map(([label, pick]) => ({ label, winners: num(winners, pick), others: num(others, pick) })),
  };
}

function exampleLine(a: AnalysedAd): string {
  const r = a.analysis.reading;
  const d = a.analysis.decisions as unknown as Record<string, { choice?: string }>;
  const m = a.realMetrics as { spend?: number; conversations?: number; costPerConversation?: number | null; ctr?: number | null; reactions?: number | null } | null | undefined;
  return JSON.stringify({
    adArchiveId: a.adArchiveId,
    tier: a.tier,
    ...(m ? { realSpend: m.spend, conversations: m.conversations, costPerConversation: m.costPerConversation, ctrPct: m.ctr, reactions: m.reactions } : {}),
    advertiser: a.pageName,
    daysRunning: a.lifetimeDays,
    copies: a.collationCount,
    format: a.displayFormat,
    product: r.productShown,
    hook: r.hook.english,
    hookSeen: r.hook.visual,
    angle: d.primaryAngle?.choice,
    offer: { prices: r.offer.pricesGel, terms: r.offer.terms },
    voice: r.audio.voice,
    music: r.audio.music,
    summary: r.summary,
  });
}

const STRENGTH_RANK = { weak: 0, moderate: 1, strong: 2 } as const;

/** Caps every finding's strength by the smaller group of the best-sampled comparison. Exported for tests. */
export function capStrength(report: InsightReport, comparisons: InsightStats[]): InsightReport {
  const best = Math.max(0, ...comparisons.map((c) => Math.min(c.winnersN, c.othersN)));
  const cap: keyof typeof STRENGTH_RANK = best < MIN_GROUP ? "weak" : best < 2 * MIN_GROUP ? "moderate" : "strong";
  let capped = 0;
  const differentiators = report.differentiators.map((d) => {
    if (STRENGTH_RANK[d.strength] <= STRENGTH_RANK[cap]) return d;
    capped++;
    return { ...d, strength: cap };
  });
  const caveats = capped
    ? [...report.caveats, `Findings are capped at "${cap}": the best-sampled comparison has only ${best} ads in its smaller group.`]
    : report.caveats;
  return { ...report, differentiators, caveats };
}

function statsBlock(stats: InsightStats): string {
  const others = stats.comparison === "winners_vs_losers" ? "losers" : "rest";
  const table = stats.features
    .map((f) => `${f.label}: winners ${f.winners}/${f.winnersN}, ${others} ${f.others}/${f.othersN} (${f.diffPts > 0 ? "+" : ""}${f.diffPts} pts)`)
    .join("\n");
  const medians = stats.medians.map((m) => `${m.label}: winners ${m.winners ?? "—"} vs ${m.others ?? "—"}`).join("\n");
  return `Group sizes: ${stats.winnersN} winners vs ${stats.othersN} ${others}.\nFeature prevalence (largest differences first):\n${table}\nMedians:\n${medians}`;
}

export async function generateInsight(): Promise<{ id: string } | { error: string }> {
  const ads = await loadAnalysedAds("ad_library");
  const ownAds = await loadAnalysedAds("own");
  const stats = computeStats(ads);
  const ownStats = ownAds.length ? computeStats(ownAds) : null;
  const ownUsable = ownStats && ownStats.winnersN >= 2 && ownStats.othersN >= 2 ? ownStats : null;
  if ((stats.winnersN < 2 || stats.othersN < 2) && !ownUsable) {
    return { error: `Not enough judged ads yet (${stats.winnersN} winners, ${stats.othersN} others) — let a few more daily scans run.` };
  }
  const products = await prisma.product.findMany({
    where: { isActive: true, archivedAt: null },
    select: { name: true, nameKa: true, salePriceGel: true, kind: true },
  });
  const pick = (list: AnalysedAd[], s: InsightStats) => ({
    winners: list.filter((a) => a.tier === "winner").slice(0, 8),
    others: list.filter((a) => (s.comparison === "winners_vs_losers" ? a.tier === "loser" : a.tier !== "winner")).slice(0, 8),
  });
  const comp = pick(ads, stats);
  const own = ownUsable ? pick(ownAds, ownUsable) : null;

  const res = await generateStructured({
    schema: InsightReport,
    schemaName: "insight_report",
    model: WRITER_MODEL(),
    maxTokens: 8_000,
    temperature: 0.3,
    system: `You are a direct-response ad strategist advising TNLU Security, a small Georgian seller of security cameras (solar/4G and Wi-Fi) that sells through Facebook/Instagram ads and Messenger.
You receive COUNTED statistics from two sources:
1. COMPETITOR ads: "winner" is inferred from behaviour — kept running longest, duplicated, widened to more placements — because Meta publishes no spend for Georgian ads. ${stats.comparison === "winners_vs_losers" ? "Losers were switched off within days." : "Few ads have been seen switched off yet, so winners are compared with all other ads."}
2. TNLU's OWN ads (if present): judged by REAL cost per started Messenger conversation — the ground truth. Where the two sources agree, say so: that is the strongest evidence. Where they disagree, trust our own ads for our market.
Rules: base every finding on the numbers given, cite them in "evidence" (say which source), and grade "strength" honestly by group size: a group smaller than ${MIN_GROUP} ads, or a gap under ~20 points, is at most "weak". Never invent statistics. Be concrete and practical.`,
    user: `COMPETITOR ADS
${stats.winnersN >= 1 ? statsBlock(stats) : "(not enough judged competitor ads yet)"}

Winning competitor ads:
${comp.winners.map(exampleLine).join("\n")}

Other competitor ads:
${comp.others.map(exampleLine).join("\n")}

${ownUsable && own ? `TNLU'S OWN ADS (real results)
${statsBlock(ownUsable)}

Our cheapest-per-conversation ads:
${own.winners.map(exampleLine).join("\n")}

Our most expensive ads:
${own.others.map(exampleLine).join("\n")}` : "TNLU'S OWN ADS: not analysed yet."}

TNLU's own products and prices (GEL): ${products.map((p) => `${p.nameKa ?? p.name} ${p.salePriceGel}`).join("; ")}`,
  });

  // The model explains; code decides how much to trust it. Strength is capped by the best group
  // sizes actually available — Gemini 2.5 Pro called a 2-vs-5 comparison "strong" in testing.
  const report = capStrength(res.data, [stats, ownUsable].filter((x): x is InsightStats => Boolean(x)));
  const pair: InsightStatsPair = { competitors: stats, own: ownStats };
  const insight = await prisma.competitorInsight.create({
    data: {
      model: res.model,
      adCount: ads.length + ownAds.length,
      stats: pair as unknown as Prisma.InputJsonValue,
      report: report as unknown as Prisma.InputJsonValue,
    },
  });
  return { id: insight.id };
}

export async function latestInsight() {
  const row = await prisma.competitorInsight.findFirst({ orderBy: { createdAt: "desc" } });
  return row ? { ...row, stats: row.stats as unknown as InsightStatsPair, report: row.report as unknown as InsightReport } : null;
}
