import type { Prisma } from "@prisma/client";
import sharp from "sharp";
import { prisma } from "@/lib/db";
import { downloadAdAsset, type AdMedia } from "@/lib/competitors/adLibrary";
import { makeThumb, measureVideo, thumbFromFrames } from "@/lib/competitors/media";
import {
  VISION_MODEL,
  decide,
  generateStructured,
  mapLimit,
  type ContentPart,
} from "@/lib/competitors/models";
import {
  AD_QUESTIONS,
  AdReading,
  GATE_QUESTIONS,
  PAGE_QUESTIONS,
  type StoredAdAnalysis,
} from "@/lib/competitors/schemas";
import { scoreAds } from "@/lib/competitors/scoring";

/**
 * The analysis stages of a scan, cheapest first so the expensive ones only see what deserves them:
 *
 *   1. gateAds       — Jev reads each new ad's TEXT (≈0.4s, ≈$0.0002) and decides whether it sells a
 *                      camera. A gadget shop's plasma pen or a retailer's phone never reaches Gemini.
 *   2. classifyPages — Jev decides, from the camera-matching ads it has, whether an advertiser is a
 *                      competitor and what kind (specialist vs gadget shop vs retailer).
 *   3. analyzeAd     — for relevant ads: download the creative, measure it (ffmpeg, optional), have
 *                      Gemini watch/read it into an AdReading, then have Jev judge the text + reading.
 *   4. rescoreAll    — recompute every ad's performance tier from observed behaviour (scoring.ts).
 */

/** Relevance at or above this counts as "sells a camera". */
export const RELEVANT_AT = 0.5;
const MAX_VIDEO_BYTES = 20 * 1024 * 1024;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

const clip = (text: string | null | undefined, max: number) => (text ? (text.length > max ? `${text.slice(0, max)}…` : text) : null);

// ─── 1. text gate ────────────────────────────────────────────────────────────────────────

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
      GATE_QUESTIONS,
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

// ─── 3. deep per-ad analysis ─────────────────────────────────────────────────────────────

const READER_SYSTEM = `You are a meticulous performance-marketing analyst studying Facebook/Instagram ads that run in Georgia (the country).
Write down ONLY what is actually in the ad — never guess or embellish. If something is absent, use null or an empty list.
For video: watch the whole video AND listen to the audio. Give every scene with start/end seconds, transcribe speech exactly in the original script (Georgian in Georgian letters), and note music, voice and sound effects.
Times are seconds from the start of the video. Prices are in Georgian lari (GEL, ₾).`;

type MediaPick = { kind: "video" | "image"; url: string; posterUrl?: string } | null;

function pickMedia(media: AdMedia[]): MediaPick {
  return media.find((m) => m.kind === "video") ?? media.find((m) => m.kind === "image") ?? null;
}

export async function analyzeAd(id: string): Promise<{ ok: true; cost: number } | { ok: false; error: string }> {
  const ad = await prisma.competitorAd.findUnique({
    where: { id },
    select: {
      id: true, body: true, title: true, ctaText: true, ctaType: true, displayFormat: true, platforms: true,
      linkUrl: true, linkDescription: true, media: true, collationCount: true,
      page: { select: { name: true } },
    },
  });
  if (!ad) return { ok: false, error: "Ad not found." };

  try {
    const media = pickMedia((ad.media as AdMedia[] | null) ?? []);
    let sawMedia: StoredAdAnalysis["sawMedia"] = "text";
    let thumb: Buffer | null = null;
    let measured: Awaited<ReturnType<typeof measureVideo>> = null;
    const parts: ContentPart[] = [
      {
        type: "text",
        text: [
          `Advertiser: ${ad.page.name}`,
          `Format: ${ad.displayFormat ?? "unknown"}; placements: ${ad.platforms.join(", ") || "unknown"}`,
          `Ad text:\n${ad.body ?? "(none)"}`,
          `Headline: ${ad.title ?? "(none)"}`,
          ad.linkDescription ? `Link description: ${ad.linkDescription}` : "",
          `Button: ${ad.ctaText ?? "(none)"}`,
        ]
          .filter(Boolean)
          .join("\n"),
      },
    ];

    if (media?.kind === "video") {
      const video = await downloadAdAsset(media.url, MAX_VIDEO_BYTES);
      if (video) {
        parts.push({ type: "video_url", video_url: { url: `data:${video.mimeType.startsWith("video/") ? video.mimeType : "video/mp4"};base64,${video.bytes.toString("base64")}` } });
        sawMedia = "video";
        measured = await measureVideo(video.bytes);
      }
      const poster = media.posterUrl ? await downloadAdAsset(media.posterUrl, MAX_IMAGE_BYTES) : null;
      thumb = (poster && (await makeThumb(poster.bytes))) ?? (measured ? thumbFromFrames(measured.frames) : null);
    } else if (media?.kind === "image") {
      const image = await downloadAdAsset(media.url, MAX_IMAGE_BYTES);
      if (image) {
        thumb = await makeThumb(image.bytes);
        // Re-encoded JPEG: smaller than the original, and a MIME type every provider accepts.
        const forModel = await sharp(image.bytes)
          .rotate()
          .resize(1280, 1280, { fit: "inside", withoutEnlargement: true })
          .jpeg({ quality: 85 })
          .toBuffer()
          .catch(() => null);
        if (forModel) {
          parts.push({ type: "image_url", image_url: { url: `data:image/jpeg;base64,${forModel.toString("base64")}` } });
          sawMedia = "image";
        }
      }
    }
    if (measured) {
      parts.push({
        type: "text",
        text: `Measured from the file: duration ${measured.measurements.durationSec}s, ${measured.measurements.aspect ?? "?"} aspect, ${measured.measurements.cuts.length} hard cuts at ${measured.measurements.cuts.join(", ") || "none"} s.`,
      });
    }

    const reading = await generateStructured({
      schema: AdReading,
      schemaName: "ad_reading",
      system: READER_SYSTEM,
      user: parts,
      model: VISION_MODEL(),
      maxTokens: 6_000,
    });

    const decisions = await decide(
      {
        advertiser: ad.page.name,
        format: ad.displayFormat,
        placements: ad.platforms,
        adText: clip(ad.body, 2_500),
        headline: ad.title,
        ctaButton: ad.ctaText,
        duplicatedTimes: ad.collationCount,
        creativeReading: reading.data,
        fileMeasurements: measured?.measurements ?? null,
      },
      AD_QUESTIONS,
    );

    const analysis: StoredAdAnalysis = {
      reading: reading.data,
      decisions: decisions.answers,
      visionModel: reading.model,
      decisionModel: decisions.model,
      sawMedia,
      costUsd: (reading.cost ?? 0) + (decisions.cost ?? 0),
    };
    await prisma.competitorAd.update({
      where: { id },
      data: {
        analysis: analysis as unknown as Prisma.InputJsonValue,
        analysisModel: `${reading.model} + ${decisions.model}`,
        analyzedAt: new Date(),
        analysisError: null,
        relevance: decisions.answers.relevant.noul,
        productType: decisions.answers.productType.choice,
        ...(thumb ? { thumb: new Uint8Array(thumb) } : {}),
        ...(measured
          ? {
              measurements: measured.measurements as unknown as Prisma.InputJsonValue,
              frames: measured.frames as unknown as Prisma.InputJsonValue,
            }
          : {}),
      },
    });
    return { ok: true, cost: analysis.costUsd ?? 0 };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    await prisma.competitorAd.update({ where: { id }, data: { analysisError: error.slice(0, 500), analyzedAt: new Date() } });
    return { ok: false, error };
  }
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
      // real cost-per-result verdict (rescoreOwnAds runs in syncOwnAds, before this).
      ...(source === "own" ? { tier: { in: ["winner", "average", "loser"] } } : {}),
      OR: [{ analyzedAt: null }, { analysisError: { not: null }, analyzedAt: { lt: dayAgo } }],
    },
    orderBy: [{ isActive: "desc" }, { lastSeenAt: "desc" }],
    take: limit,
    select: { id: true },
  });
  return rows.map((r) => r.id);
}

// ─── 4. scoring ──────────────────────────────────────────────────────────────────────────

export async function rescoreAll(now = new Date()): Promise<{ judgeAfterDays: number; learned: boolean; stops: number; counts: Record<string, number> }> {
  const ads = await prisma.competitorAd.findMany({
    where: { source: "ad_library", relevance: { gte: RELEVANT_AT }, page: { status: "competitor" } },
    select: {
      id: true, pageId: true, startDate: true, lastSeenAt: true, lastDeliveryDate: true, stoppedAt: true,
      isActive: true, collationCount: true, platforms: true,
    },
  });
  const { results, judgeAfterDays, learned, stops } = scoreAds(
    ads.map((a) => ({ ...a, platformCount: a.platforms.length })),
    now,
  );
  const counts: Record<string, number> = {};
  for (const r of results) {
    counts[r.tier] = (counts[r.tier] ?? 0) + 1;
    await prisma.competitorAd.update({
      where: { id: r.id },
      data: { score: r.score, tier: r.tier, scoreDetail: r.detail as unknown as Prisma.InputJsonValue },
    });
  }
  return { judgeAfterDays, learned, stops, counts };
}
