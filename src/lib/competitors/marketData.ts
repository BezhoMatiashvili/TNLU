import sharp from "sharp";
import { prisma } from "@/lib/db";
import { RELEVANT_AT } from "@/lib/competitors/analyze";
import { lifetimeDays } from "@/lib/competitors/scoring";
import type { AdReading, StoredAdAnalysis } from "@/lib/competitors/schemas";
import type { VideoMeasurements } from "@/lib/competitors/media";
import type { RealMetrics } from "@/lib/competitors/ownAds";
import { analysisHookLine, parseStoredAnalysis, type ParsedAnalysis as StoredParsed } from "@/lib/competitors/adDetail";
import {
  statsFeaturesV2,
  type AdReadingV2,
  type CreativeDecisions,
  type MessageDecisions,
  type OfferCopyReading,
  type OfferDecisions,
  type StatsFeatureKey,
  type StoredAdAnalysisV2,
} from "@/lib/competitors/taxonomy";

/**
 * The one loader behind insights, the market overview and competitor profiles: every relevant camera
 * ad of one source, with its stored analysis read version-aware, its creative family, its measured
 * aspect and its prices — so the three views count the same ads the same way.
 *
 * Analysis rule (taxonomy §5.1): judgements come ONLY from Jev v2 (`decisions.{creative,message,offer}`,
 * re-run over v1 readings by the backfill) and format facts only from measured pixels and seconds. An
 * ad without Jev v2 has `jev: null` and is skipped by every statistic.
 */

export type ParsedAnalysis = { v2: StoredAdAnalysisV2 | null; v1: StoredAdAnalysis | null; parsed: StoredParsed | null };
export type JevV2 = { creative: CreativeDecisions; message: MessageDecisions; offer: OfferDecisions };

/** Reads either stored shape through B's parser (adDetail.ts), so every view agrees on what an analysis is. */
export function parseAnalysis(json: unknown, version?: number | null): ParsedAnalysis {
  const parsed = parseStoredAnalysis(json, version);
  return { v2: parsed?.version === 2 ? parsed.v2 : null, v1: parsed?.version === 1 ? parsed.v1 : null, parsed };
}

/** The old-style reading, whether it is the whole record (v1) or kept inside a v2 record. */
export function v1ReadingOf(a: ParsedAnalysis): AdReading | null {
  return a.v1?.reading ?? a.v2?.v1Reading ?? null;
}

export function jevOf(a: ParsedAnalysis): JevV2 | null {
  return a.v2?.decisions ?? null;
}

/** The opening in English, for cards and model prompts. */
export function hookLine(a: ParsedAnalysis): string | null {
  return analysisHookLine(a.parsed);
}

export function summaryLine(a: ParsedAnalysis): string | null {
  const parts = [a.v2?.offerCopy?.summary, a.v2?.creative?.summary].filter((s): s is string => Boolean(s));
  return parts.length ? parts.join(" ") : (v1ReadingOf(a)?.summary ?? null);
}

// ─── Prices ─────────────────────────────────────────────────────────────────────────────

const CAMERA_ITEM = /\b(cams?|cameras?|registrator|dash ?cams?|video recorder|doorbell|device|model)\b/i;
/** Kits, sets and packs — "4 camera package", "8-channel", "2 cameras", "4ch", "two cameras". */
const MULTI_ITEM =
  /\b(kits?|sets?|packs?|packages?|bundles?|pairs?|combos?|system|nvr|dvr)\b|\b([2-9]|[1-9]\d)\s*-?\s*(x|×|pcs|pieces|cameras?|cams?|channels?|ch)\b|\b(two|three|four|five|six|eight|ten|multiple|several)\b/i;
/** A price FOR a service or an accessory, even when the item mentions the camera it goes with. */
const SERVICE_ITEM = /^\s*(?:the\s+|a\s+|an\s+)?(?:install\w*|delivery|shipping|subscription|service|memory card|sd card|card|mount|bracket|solar panel)\b/i;

/**
 * Current prices of ONE camera (taxonomy finding #7): v1's flat price list mixed cameras with a 50 ₾
 * card and 4-camera kits, which made its "lowest price" meaningless. Only v2 readings say what each
 * price is for. A camera sold with a card is still one camera; a kit or a set is not. Exported for tests.
 */
export function singleCameraPrices(offer: Pick<OfferCopyReading["offer"], "prices"> | null | undefined): number[] {
  return (offer?.prices ?? [])
    .filter((p) => p.kind === "current" && p.amountGel >= 20 && p.amountGel <= 5_000)
    .filter((p) => CAMERA_ITEM.test(p.item) && !MULTI_ITEM.test(p.item) && !SERVICE_ITEM.test(p.item))
    .map((p) => p.amountGel);
}

// ─── Creative families ──────────────────────────────────────────────────────────────────

/** Lowercase, letters and digits only, first 80 chars: copies of one copy share it. Exported for tests. */
export function normalisedBody(body: string | null | undefined): string {
  return (body ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .slice(0, 80);
}

/**
 * The unit statistics count (taxonomy §5.3.1): competitor ads group by B's creative concept (same
 * advertiser + same perceptual hash), else hash, else advertiser + normalised copy; our ads by their
 * video, else their normalised copy. Exported for tests.
 */
export function familyKeyOf(ad: {
  id: string;
  source: string;
  pageId: string;
  conceptId: string | null;
  visualHash: string | null;
  body: string | null;
  videoId?: string | null;
  ownFamily?: string | null;
}): string {
  if (ad.source === "own") {
    if (ad.ownFamily) return `own:${ad.ownFamily}`;
    if (ad.videoId) return `own:video:${ad.videoId}`;
    const body = normalisedBody(ad.body);
    return body ? `own:body:${body}` : `own:ad:${ad.id}`;
  }
  if (ad.conceptId) return `concept:${ad.conceptId}`;
  if (ad.visualHash) return `hash:${ad.pageId}:${ad.visualHash}`;
  const body = normalisedBody(ad.body);
  return body ? `body:${ad.pageId}:${body}` : `ad:${ad.id}`;
}

// ─── Measured aspect ────────────────────────────────────────────────────────────────────

/** "9:16" / "4:5" / "1:1" / "16:9" within 3 %, else the reduced ratio. Exported for tests. */
export function aspectOf(width: number, height: number): string | null {
  if (!width || !height) return null;
  const ratio = width / height;
  const known: [string, number][] = [["9:16", 9 / 16], ["4:5", 4 / 5], ["1:1", 1], ["16:9", 16 / 9]];
  const near = known.find(([, r]) => Math.abs(r - ratio) / r < 0.03);
  if (near) return near[0];
  const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
  const g = gcd(width, height);
  return `${width / g}:${height / g}`;
}

// The stored thumbnail keeps the creative's aspect (makeThumb resizes with fit: "inside") and every
// analysed ad has one — including v1-era and image ads ffmpeg never measured, which is what lets the
// `vertical` feature pass the 80 % coverage rule. Aspects never change, so they are cached per process.
const thumbAspectCache = new Map<string, string | null>();

async function thumbAspects(ids: string[]): Promise<Map<string, string | null>> {
  const missing = ids.filter((id) => !thumbAspectCache.has(id));
  for (let i = 0; i < missing.length; i += 100) {
    const rows = await prisma.competitorAd.findMany({ where: { id: { in: missing.slice(i, i + 100) } }, select: { id: true, thumb: true } });
    for (const row of rows) {
      let aspect: string | null = null;
      if (row.thumb) {
        const meta = await sharp(Buffer.from(row.thumb)).metadata().catch(() => null);
        if (meta?.width && meta.height) aspect = aspectOf(meta.width, meta.height);
      }
      thumbAspectCache.set(row.id, aspect);
    }
  }
  return new Map(ids.map((id) => [id, thumbAspectCache.get(id) ?? null]));
}

// ─── Loading ────────────────────────────────────────────────────────────────────────────

export type OwnMetrics = {
  spend: number;
  conversations: number;
  costPerConversation: number | null;
  /** Period-relative, family-excluded cost index from B's own-ad scoring; null until that has run. */
  costIndex: number | null;
  /** Share of impressions that watched 3 s, and share of those that reached a ThruPlay (0-1). */
  hookRate: number | null;
  holdRate: number | null;
};

export type MarketAd = {
  id: string;
  adArchiveId: string;
  source: "ad_library" | "own";
  pageId: string;
  pageName: string;
  tier: string | null;
  score: number | null;
  isActive: boolean;
  startDate: Date;
  firstSeenAt: Date;
  lifetimeDays: number;
  collationCount: number | null;
  platforms: string[];
  displayFormat: string | null;
  ctaType: string | null;
  body: string | null;
  landingDomain: string | null;
  /** Jev v2's product type (it knows solar_wifi), else the gate's. */
  productType: string | null;
  familyKey: string;
  concept: { id: string; tier: string | null; launches: number; spanDays: number; adCount: number } | null;
  analysis: ParsedAnalysis;
  jev: JevV2 | null;
  /** STATS vector; empty without Jev v2. */
  features: Partial<Record<StatsFeatureKey, boolean>>;
  measurements: VideoMeasurements | null;
  /** Measured only: ffmpeg, else the stored thumbnail. */
  aspect: string | null;
  singlePrices: number[];
  /** The lowest current single-camera price the ad states (v2 readings only). */
  price: number | null;
  own: OwnMetrics | null;
};

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
/** RealMetrics' hookRate / holdRate are percentages (C's creative stats); stored here as 0-1. */
const pctToRate = (v: unknown): number | null => {
  const n = num(v);
  return n === null ? null : n / 100;
};

/** Facebook's own redirect, Messenger and WhatsApp links are channels, not landing pages. Exported for tests. */
export function isPlatformDomain(host: string): boolean {
  return /(^|\.)(facebook|fb|messenger|instagram|whatsapp|wa)\.(com|me)$|^m\.me$/.test(host.toLowerCase().replace(/^www\./, ""));
}

function landingDomainOf(column: string | null, url: string | null): string | null {
  let host = column;
  if (!host && url) {
    try {
      host = new URL(url).hostname;
    } catch {
      host = null;
    }
  }
  host = host?.toLowerCase().replace(/^www\./, "") ?? null;
  return host && !isPlatformDomain(host) ? host : null;
}

async function loadUncached(source: "ad_library" | "own"): Promise<MarketAd[]> {
  const rows = await prisma.competitorAd.findMany({
    where: { source, relevance: { gte: RELEVANT_AT }, page: { status: source === "own" ? "self" : "competitor" } },
    select: {
      id: true, adArchiveId: true, pageId: true, tier: true, score: true, isActive: true, startDate: true, firstSeenAt: true,
      lastSeenAt: true, lastDeliveryDate: true, stoppedAt: true, collationCount: true, platforms: true, displayFormat: true,
      ctaType: true, body: true, linkUrl: true, landingDomain: true, productType: true, analysis: true, analysisError: true, analysisVersion: true,
      measurements: true, conceptId: true, visualHash: true, scoreDetail: true, realMetrics: true,
      concept: { select: { id: true, tier: true, launches: true, spanDays: true, adCount: true } },
      page: { select: { name: true } },
    },
  });
  // Our ads' video ids (family key) and their Meta creative stats (hook/hold) — small, own only.
  const ownExtra =
    source === "own"
      ? await prisma.competitorAd.findMany({ where: { id: { in: rows.map((r) => r.id) } }, select: { id: true, rawSnapshot: true } })
      : [];
  const videoIdById = new Map(
    ownExtra.map((r) => [r.id, ((r.rawSnapshot as { creative?: { video_id?: string } } | null)?.creative?.video_id ?? null) as string | null]),
  );
  const creativeStats =
    source === "own"
      ? await prisma.adCreativeStat.findMany({
          where: { adId: { in: rows.map((r) => r.adArchiveId.replace(/^own:/, "")) } },
          select: { adId: true, impressions: true, views3s: true, thruplays: true },
        })
      : [];
  const statByAd = new Map(creativeStats.map((s) => [s.adId, s]));

  const analysed = rows.filter((r) => r.analysis && !r.analysisError);
  const aspects = await thumbAspects(analysed.filter((r) => !(r.measurements as VideoMeasurements | null)?.aspect).map((r) => r.id));
  const now = new Date();

  return rows.map((r) => {
    const analysis = r.analysisError ? parseAnalysis(null) : parseAnalysis(r.analysis, r.analysisVersion);
    const jev = jevOf(analysis);
    const measurements = (r.measurements as VideoMeasurements | null) ?? null;
    const aspect = measurements?.aspect ?? aspects.get(r.id) ?? null;
    const creative = analysis.v2?.creative ?? null;
    const offerCopy = analysis.v2?.offerCopy ?? null;
    const v2: AdReadingV2 | null = creative && offerCopy ? { creative, offerCopy } : null;
    const features = jev
      ? statsFeaturesV2({
          displayFormat: r.displayFormat,
          ctaType: r.ctaType,
          measurements: measurements ? { aspect: measurements.aspect, durationSec: measurements.durationSec, cuts: measurements.cuts } : null,
          thumbAspect: aspect,
          v2,
          v1: v1ReadingOf(analysis),
          jev,
        })
      : {};
    const productType = jev?.offer.productType.choice ?? r.productType;
    // A CCTV-kit ad's price is a kit price even when an item slips past the wording filter.
    const singlePrices = productType === "cctv_kit" ? [] : singleCameraPrices(offerCopy?.offer);
    const detail = (r.scoreDetail as Record<string, unknown> | null) ?? {};
    const metrics = r.realMetrics as (RealMetrics & { hookRate?: number; holdRate?: number }) | null;
    const stat = statByAd.get(r.adArchiveId.replace(/^own:/, ""));
    const own: OwnMetrics | null =
      source === "own" && metrics
        ? {
            spend: metrics.spend ?? 0,
            conversations: metrics.conversations ?? 0,
            costPerConversation: metrics.costPerConversation ?? null,
            costIndex: num(detail.costIndex),
            hookRate: stat?.views3s != null && stat.impressions ? stat.views3s / stat.impressions : pctToRate(metrics.hookRate),
            holdRate: stat?.thruplays != null && stat.views3s ? stat.thruplays / stat.views3s : pctToRate(metrics.holdRate),
          }
        : null;
    return {
      id: r.id,
      adArchiveId: r.adArchiveId,
      source,
      pageId: r.pageId,
      pageName: r.page.name,
      tier: r.tier,
      score: r.score,
      isActive: r.isActive,
      startDate: r.startDate,
      firstSeenAt: r.firstSeenAt,
      lifetimeDays: lifetimeDays({ ...r, platformCount: r.platforms.length }, now),
      collationCount: r.collationCount,
      platforms: r.platforms,
      displayFormat: r.displayFormat,
      ctaType: r.ctaType,
      body: r.body,
      landingDomain: landingDomainOf(r.landingDomain, r.linkUrl),
      productType,
      familyKey: familyKeyOf({
        id: r.id,
        source,
        pageId: r.pageId,
        conceptId: r.conceptId,
        visualHash: r.visualHash,
        body: r.body,
        videoId: videoIdById.get(r.id) ?? null,
        ownFamily: typeof detail.family === "string" ? detail.family : typeof detail.familyKey === "string" ? detail.familyKey : null,
      }),
      concept: r.concept,
      analysis,
      jev,
      features,
      measurements,
      aspect,
      singlePrices,
      price: singlePrices.length ? Math.min(...singlePrices) : null,
      own,
    };
  });
}

// One page render asks for the same ads several times (stats for both sources, market, profile):
// a short memo keeps that to one query per source without serving stale data for long.
const MEMO_MS = 30_000;
const memo = new Map<string, { at: number; ads: Promise<MarketAd[]> }>();

/** Every relevant camera ad of one source (analysed or not), memoised for 30 s. */
export function loadMarketAds(source: "ad_library" | "own"): Promise<MarketAd[]> {
  const hit = memo.get(source);
  if (hit && Date.now() - hit.at < MEMO_MS) return hit.ads;
  const ads = loadUncached(source);
  memo.set(source, { at: Date.now(), ads });
  ads.catch(() => memo.delete(source));
  return ads;
}

/** Whether own-ad tiers already come from B's period-relative cost index (else raw cost per conversation). */
export function ownTierBasis(ads: MarketAd[]): "cost_index" | "raw_cpc" {
  const judged = ads.filter((a) => a.own && a.tier && a.tier !== "new");
  return judged.length > 0 && judged.every((a) => a.own!.costIndex !== null) ? "cost_index" : "raw_cpc";
}
