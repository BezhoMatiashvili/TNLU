import { prisma } from "@/lib/db";
import { medianOf } from "@/lib/competitors/scoring";
import { skuForProductType } from "@/lib/competitors/offerFacts";
import { loadMarketAds, type MarketAd } from "@/lib/competitors/marketData";
import { competitorFamilyTier, type Tier3 } from "@/lib/competitors/insights";
import {
  ANGLE_LABEL, ARCHETYPE_LABEL, CHANNEL_LABEL, DRIVER_LABEL, HOOK_DEVICE_LABEL, PRODUCT_LABEL, inSegment, labelOf, resolveSegment,
} from "@/lib/competitors/labels";

/**
 * The market for one product segment, before we make an ad: who advertises, how much, at what price,
 * with which offers, hooks and angles — and what nobody does yet.
 *
 * Counting rules: prevalence is counted per creative FAMILY (a relaunched creative is one piece of
 * evidence), share of voice per live AD (every live ad competes for the same feed), prices per product
 * type only (a trail cam's price says nothing about a solar-4G camera's), and the Ad Library's start
 * dates only show ads still visible when first scanned — so launch "trends" are claimed only from
 * complete daily page walks or from weeks after an advertiser was first observed.
 */

export type Share = { k: number; n: number; pct: number };
export type PrevalenceRow = { key: string; label: string; all: Share; winners: Share; advertisers: number };

export type PriceLandscape = {
  productType: string;
  label: string;
  /** Competitor creative families stating a single-camera price (one price each). */
  n: number;
  minGel: number | null;
  p25Gel: number | null;
  medianGel: number | null;
  p75Gel: number | null;
  maxGel: number | null;
  /** Plain words when n is too small to call it a market price. */
  note: string | null;
  perAdvertiser: { pageId: string; name: string; n: number; minGel: number; maxGel: number; points: number[] }[];
};

export type MarketOverview = {
  segment: { key: string; label: string; productTypes: string[] | null; focusType: string | null };
  generatedAt: string;
  totals: { liveAds: number; advertisers: number; adsTracked: number; analysedV2: number; families: number; winnerFamilies: number };
  ourProduct: { sku: string; name: string; priceGel: number; offers: { name: string; priceGel: number }[] } | null;
  prices: PriceLandscape[];
  shareOfVoice: { pageId: string; name: string; liveAds: number; sharePct: number; winners: number }[];
  launches: {
    /** Monday (UTC) of each of the last 8 weeks, oldest first. */
    weeks: string[];
    /** Camera ads in the segment by start week — only ads still visible when first scanned. */
    byAdvertiser: { pageId: string; name: string; perWeek: number[]; total: number; observedSince: string }[];
    totalPerWeek: number[];
    /** New ads of every kind per week from complete daily page walks (exact), when collected. */
    exact: { pageId: string; name: string; perWeek: number[]; days: number }[];
    scaling: { pageId: string; name: string; last4: number; prev4: number; basis: "page_day" | "observed_start_dates" }[];
    note: string;
  };
  offerTerms: PrevalenceRow[];
  hookDevices: PrevalenceRow[];
  archetypes: PrevalenceRow[];
  angles: PrevalenceRow[];
  emotionalDrivers: PrevalenceRow[];
  channels: PrevalenceRow[];
  format: { families: number; video: Share; vertical: Share; medianVideoSec: number | null; videoN: number };
  evergreen: { key: string; pageId: string; name: string; adIds: string[]; adArchiveIds: string[]; spanDays: number; launches: number; liveAds: number; hookDevice: string | null; productType: string | null; basis: "concept" | "family" }[];
  whitespace: { dimension: "angle" | "hook_device" | "emotional_driver"; key: string; label: string; competitor: Share; ownFamilies: number; ownWinners: number; note: string }[];
  landingDomains: { domain: string; ads: number; advertisers: number }[];
  caveats: string[];
};

// ─── Pure helpers (tested) ─────────────────────────────────────────────────────────────────

/** Linear-interpolated quantile of a sorted list (numpy's default). */
export function quantile(sorted: number[], q: number): number | null {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return Math.round((sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo)) * 10) / 10;
}

export function priceNote(n: number): string | null {
  if (n === 0) return "No competitor ad in this segment states a single-camera price.";
  if (n === 1) return "Only 1 priced ad — a single data point, not a market price.";
  if (n < 5) return `Only ${n} priced ads — too few for a price range; treat them as anecdotes.`;
  if (n < 10) return `Small sample: ${n} priced ads.`;
  return null;
}

const DAY = 86_400_000;

/** Mondays (UTC, YYYY-MM-DD) of the `count` weeks ending with the current one, oldest first. */
export function weekStarts(now: Date, count = 8): string[] {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const monday = today - ((new Date(today).getUTCDay() + 6) % 7) * DAY;
  return Array.from({ length: count }, (_, i) => new Date(monday - (count - 1 - i) * 7 * DAY).toISOString().slice(0, 10));
}

/** How many of `dates` fall in each week (a week runs Monday → Sunday). */
export function weeklyCounts(dates: Date[], weeks: string[], weights?: number[]): number[] {
  const starts = weeks.map((w) => Date.parse(`${w}T00:00:00Z`));
  const counts = weeks.map(() => 0);
  dates.forEach((d, i) => {
    const t = d.getTime();
    for (let w = starts.length - 1; w >= 0; w--) {
      if (t >= starts[w]! && t < starts[w]! + 7 * DAY) {
        counts[w]! += weights?.[i] ?? 1;
        break;
      }
    }
  });
  return counts;
}

const share = (k: number, n: number): Share => ({ k, n, pct: n ? Math.round((k / n) * 100) : 0 });

export type Family = { key: string; pageId: string; name: string; tier: Tier3 | null; rep: MarketAd; members: MarketAd[] };

/** Groups ads into creative families; the representative is the longest-running analysed member. */
export function families(ads: MarketAd[]): Family[] {
  const groups = new Map<string, MarketAd[]>();
  for (const ad of ads) groups.set(ad.familyKey, [...(groups.get(ad.familyKey) ?? []), ad]);
  return [...groups.entries()].map(([key, members]) => {
    const ranked = [...members].sort((a, b) => Number(Boolean(b.jev)) - Number(Boolean(a.jev)) || (b.score ?? 0) - (a.score ?? 0) || b.lifetimeDays - a.lifetimeDays);
    const rep = ranked[0]!;
    return { key, pageId: rep.pageId, name: rep.pageName, tier: competitorFamilyTier(members.map((m) => ({ tier: m.tier, conceptTier: m.concept?.tier ?? null }))), rep, members };
  });
}

/**
 * How common each option is among all analysed families vs winner families, with the number of
 * advertisers using it. `pick` returns the option(s) a family's representative shows (null = none).
 */
export function prevalence(fams: Family[], pick: (f: Family) => string | string[] | null, labels: Record<string, string>): PrevalenceRow[] {
  const winners = fams.filter((f) => f.tier === "winner");
  const has = (f: Family, key: string) => {
    const v = pick(f);
    return Array.isArray(v) ? v.includes(key) : v === key;
  };
  const keys = [...new Set(fams.flatMap((f) => [pick(f)].flat().filter((v): v is string => Boolean(v))))];
  return keys
    .map((key) => {
      const all = fams.filter((f) => has(f, key));
      return {
        key,
        label: labelOf(labels, key),
        all: share(all.length, fams.length),
        winners: share(winners.filter((f) => has(f, key)).length, winners.length),
        advertisers: new Set(all.map((f) => f.pageId)).size,
      };
    })
    .sort((a, b) => b.all.k - a.all.k || b.winners.k - a.winners.k || a.key.localeCompare(b.key));
}

/** Single-camera price landscape of one product type: one price per family, points per advertiser. */
export function priceLandscape(productType: string, fams: Family[]): PriceLandscape {
  const priced = fams
    .map((f) => ({ f, price: Math.min(...f.members.map((m) => m.price ?? Infinity)) }))
    .filter((x) => Number.isFinite(x.price));
  const sorted = priced.map((x) => x.price).sort((a, b) => a - b);
  const byPage = new Map<string, { name: string; points: Set<number>; n: number }>();
  for (const { f } of priced) {
    const entry = byPage.get(f.pageId) ?? { name: f.name, points: new Set<number>(), n: 0 };
    entry.n++;
    for (const m of f.members) for (const p of m.singlePrices) entry.points.add(p);
    byPage.set(f.pageId, entry);
  }
  return {
    productType,
    label: labelOf(PRODUCT_LABEL, productType),
    n: sorted.length,
    minGel: sorted[0] ?? null,
    p25Gel: quantile(sorted, 0.25),
    medianGel: quantile(sorted, 0.5),
    p75Gel: quantile(sorted, 0.75),
    maxGel: sorted.at(-1) ?? null,
    note: priceNote(sorted.length),
    perAdvertiser: [...byPage.entries()]
      .map(([pageId, e]) => {
        const points = [...e.points].sort((a, b) => a - b);
        return { pageId, name: e.name, n: e.n, minGel: points[0]!, maxGel: points.at(-1)!, points };
      })
      .sort((a, b) => a.minGel - b.minGel),
  };
}

/**
 * Angles, hook devices and emotional drivers competitors (almost) never use in this segment — each
 * with what our own ads show for it. Rare = at most 10 % of families (at most one when fewer than 10).
 */
export function whitespaceRows(comp: Family[], own: Family[]): MarketOverview["whitespace"] {
  const dims = [
    { dimension: "angle" as const, labels: ANGLE_LABEL, pick: (f: Family) => f.rep.jev?.message.primaryAngle.choice ?? null },
    { dimension: "hook_device" as const, labels: HOOK_DEVICE_LABEL, pick: (f: Family) => f.rep.jev?.creative.hookDevice.choice ?? null },
    { dimension: "emotional_driver" as const, labels: DRIVER_LABEL, pick: (f: Family) => f.rep.jev?.message.emotionalDriver.choice ?? null },
  ];
  const judged = comp.filter((f) => f.rep.jev);
  if (judged.length < 3) return [];
  const out: MarketOverview["whitespace"] = [];
  for (const d of dims) {
    for (const key of Object.keys(d.labels)) {
      if (key === "other") continue;
      const k = judged.filter((f) => d.pick(f) === key).length;
      if (k > Math.max(1, Math.floor(judged.length * 0.1))) continue;
      const ours = own.filter((f) => f.rep.jev && d.pick(f) === key);
      const ownWinners = ours.filter((f) => f.tier === "winner").length;
      const note =
        (k === 0 ? `No competitor family uses it` : `Only ${k} of ${judged.length} competitor families use it`) +
        (ours.length ? `; ${ours.length} of our ad families did${ownWinners ? `, ${ownWinners} of them among our cheapest` : ""}.` : "; we have not tried it either.");
      out.push({ dimension: d.dimension, key, label: labelOf(d.labels, key), competitor: share(k, judged.length), ownFamilies: ours.length, ownWinners, note });
    }
  }
  return out.sort((a, b) => b.ownWinners - a.ownWinners || a.competitor.k - b.competitor.k || b.ownFamilies - a.ownFamilies).slice(0, 8);
}

// ─── The overview ─────────────────────────────────────────────────────────────────────────

const OFFER_TERMS = [
  ["showsPrice", "Price stated"],
  ["priceOnRequest", "Price withheld: 'write for the price'"],
  ["showsDiscount", "Discount / crossed-out price"],
  ["payOnDelivery", "Pay on delivery"],
  ["freeDelivery", "Free delivery"],
  ["warranty", "Warranty"],
  ["giftOrBundle", "Gift or bundled extra"],
  ["urgency", "Deadline / limited stock"],
  ["installments", "Installments"],
  ["messageCta", "Asks to message"],
] as const;

async function ourProductFor(types: string[]): Promise<MarketOverview["ourProduct"]> {
  for (const type of types) {
    const sku = await skuForProductType(type);
    if (!sku) continue;
    const product = await prisma.product.findUnique({
      where: { sku },
      select: {
        sku: true, name: true, nameKa: true, salePriceGel: true,
        partOfBundles: { where: { bundle: { isActive: true, archivedAt: null } }, select: { bundle: { select: { name: true, nameKa: true, salePriceGel: true } } } },
      },
    });
    if (!product) continue;
    return {
      sku: product.sku,
      name: product.nameKa ?? product.name,
      priceGel: Number(product.salePriceGel),
      offers: product.partOfBundles.map((b) => ({ name: b.bundle.nameKa ?? b.bundle.name, priceGel: Number(b.bundle.salePriceGel) })),
    };
  }
  return null;
}

export async function getMarketOverview({ productType }: { productType?: string | null }): Promise<MarketOverview> {
  const segment = resolveSegment(productType);
  const now = new Date();
  const weeks = weekStarts(now, 8);
  const [compAll, ownAll] = await Promise.all([loadMarketAds("ad_library"), loadMarketAds("own")]);
  const comp = compAll.filter((a) => inSegment(segment, a.productType));
  const own = ownAll.filter((a) => inSegment(segment, a.productType));
  const analysed = comp.filter((a) => a.jev);
  const fams = families(analysed);
  const ownFams = families(own.filter((a) => a.jev));
  const winnerFams = fams.filter((f) => f.tier === "winner");
  const live = comp.filter((a) => a.isActive);
  const pageIds = [...new Set(comp.map((a) => a.pageId))];

  // ── prices, per product type, focus type first ──
  const types = [...new Set(comp.map((a) => a.productType).filter((t): t is string => Boolean(t)))];
  const prices = types
    .map((t) => priceLandscape(t, families(comp.filter((a) => a.productType === t && a.price !== null))))
    .filter((p) => p.n > 0 || p.productType === segment.focusType)
    .sort((a, b) => (a.productType === segment.focusType ? -1 : b.productType === segment.focusType ? 1 : b.n - a.n));
  if (segment.focusType && !prices.some((p) => p.productType === segment.focusType)) prices.unshift(priceLandscape(segment.focusType, []));

  // ── share of voice (live ads) ──
  const liveBy = new Map<string, MarketAd[]>();
  for (const a of live) liveBy.set(a.pageId, [...(liveBy.get(a.pageId) ?? []), a]);
  const shareOfVoice = [...liveBy.entries()]
    .map(([pageId, ads]) => ({
      pageId,
      name: ads[0]!.pageName,
      liveAds: ads.length,
      sharePct: Math.round((ads.length / live.length) * 1000) / 10,
      winners: ads.filter((a) => a.tier === "winner").length,
    }))
    .sort((a, b) => b.liveAds - a.liveAds);

  // ── launches ──
  const days = await prisma.competitorPageDay.findMany({
    where: { pageId: { in: pageIds }, day: { gte: new Date(Date.parse(`${weeks[0]}T00:00:00Z`)) } },
    select: { pageId: true, day: true, newAds: true },
  });
  const byPage = new Map<string, MarketAd[]>();
  for (const a of comp) byPage.set(a.pageId, [...(byPage.get(a.pageId) ?? []), a]);
  const byAdvertiser = [...byPage.entries()]
    .map(([pageId, ads]) => {
      const perWeek = weeklyCounts(ads.map((a) => a.startDate), weeks);
      const observedSince = new Date(Math.min(...ads.map((a) => a.firstSeenAt.getTime()))).toISOString().slice(0, 10);
      return { pageId, name: ads[0]!.pageName, perWeek, total: perWeek.reduce((s, v) => s + v, 0), observedSince };
    })
    .filter((r) => r.total > 0)
    .sort((a, b) => b.total - a.total);
  const exact = pageIds
    .map((pageId) => {
      const rows = days.filter((d) => d.pageId === pageId);
      return { pageId, name: byPage.get(pageId)![0]!.pageName, perWeek: weeklyCounts(rows.map((r) => r.day), weeks, rows.map((r) => r.newAds)), days: rows.length };
    })
    .filter((r) => r.days > 0);
  const scaling: MarketOverview["launches"]["scaling"] = [];
  for (const r of exact) {
    // Four weeks of complete daily walks on each side before calling anything a trend.
    if (r.days < 28) continue;
    const last4 = r.perWeek.slice(4).reduce((s, v) => s + v, 0);
    const prev4 = r.perWeek.slice(0, 4).reduce((s, v) => s + v, 0);
    scaling.push({ pageId: r.pageId, name: r.name, last4, prev4, basis: "page_day" });
  }
  for (const r of byAdvertiser) {
    if (scaling.some((s) => s.pageId === r.pageId)) continue;
    const observedWeeks = weeks.filter((w) => w >= r.observedSince).length;
    if (observedWeeks < 8) continue; // start dates before observation began only show survivors
    scaling.push({ pageId: r.pageId, name: r.name, last4: r.perWeek.slice(4).reduce((s, v) => s + v, 0), prev4: r.perWeek.slice(0, 4).reduce((s, v) => s + v, 0), basis: "observed_start_dates" });
  }
  const firstObserved = byAdvertiser.map((r) => r.observedSince).sort()[0] ?? null;

  // ── format ──
  const withAspect = fams.filter((f) => f.rep.aspect);
  const videos = fams.filter((f) => f.rep.displayFormat === "VIDEO");
  const videoSecs = videos.map((f) => f.rep.measurements?.durationSec ?? f.rep.analysis.v2?.creative?.format.durationSec ?? null).filter((v): v is number => v !== null);

  // ── evergreen: B's concepts when present, else families of our own grouping ──
  const evergreenSource = families(comp);
  const evergreen = evergreenSource
    .map((f) => {
      const launches = f.rep.concept?.launches ?? new Set(f.members.map((m) => m.startDate.toISOString().slice(0, 10))).size;
      const spanDays = f.rep.concept?.spanDays ?? Math.max(...f.members.map((m) => m.lifetimeDays));
      return {
        key: f.key,
        pageId: f.pageId,
        name: f.name,
        adIds: f.members.map((m) => m.id),
        adArchiveIds: f.members.map((m) => m.adArchiveId),
        spanDays: Math.round(spanDays),
        launches,
        liveAds: f.members.filter((m) => m.isActive).length,
        hookDevice: f.rep.jev ? labelOf(HOOK_DEVICE_LABEL, f.rep.jev.creative.hookDevice.choice) : null,
        productType: f.rep.productType,
        basis: (f.rep.concept ? "concept" : "family") as "concept" | "family",
      };
    })
    .filter((e) => e.liveAds > 0 && (e.launches >= 2 || e.spanDays >= 30))
    .sort((a, b) => b.spanDays - a.spanDays || b.launches - a.launches)
    .slice(0, 6);

  // ── landing domains ──
  const domains = new Map<string, { ads: number; pages: Set<string> }>();
  for (const a of comp) {
    if (!a.landingDomain) continue;
    const d = domains.get(a.landingDomain) ?? { ads: 0, pages: new Set<string>() };
    d.ads++;
    d.pages.add(a.pageId);
    domains.set(a.landingDomain, d);
  }

  const caveats: string[] = [];
  const noOfferReading = comp.filter((a) => a.jev && !a.analysis.v2?.offerCopy).length;
  if (noOfferReading) {
    caveats.push(`${noOfferReading} analysed ads were read before offer reading v2 existed: their prices are not counted (a flat v1 price list mixes cameras, cards and kits).`);
  }
  if (comp.length > analysed.length) caveats.push(`${comp.length - analysed.length} of ${comp.length} tracked ads have no Jev v2 judgements yet; hooks, offers and angles count only the ${analysed.length} that do.`);
  if (fams.length && fams.length < 8) caveats.push(`Only ${fams.length} analysed creative families in this segment: every share is a handful of ads.`);
  const topWinner = [...new Set(winnerFams.map((f) => f.pageId))]
    .map((id) => ({ n: winnerFams.filter((f) => f.pageId === id).length, name: winnerFams.find((f) => f.pageId === id)!.name }))
    .sort((a, b) => b.n - a.n)[0];
  if (topWinner && winnerFams.length >= 2 && topWinner.n / winnerFams.length > 0.5) {
    caveats.push(`${topWinner.n} of ${winnerFams.length} winning families are ${topWinner.name}'s: their template dominates the "winners" column.`);
  }
  caveats.push("Launch counts by start date include only ads still live when first scanned (the Ad Library hides stopped ads in Georgia); trends need complete daily walks.");

  return {
    segment: { key: segment.key, label: segment.label, productTypes: segment.types, focusType: segment.focusType },
    generatedAt: now.toISOString(),
    totals: { liveAds: live.length, advertisers: liveBy.size, adsTracked: comp.length, analysedV2: analysed.length, families: fams.length, winnerFamilies: winnerFams.length },
    ourProduct: await ourProductFor(segment.focusType ? [segment.focusType] : (segment.types ?? ["solar_4g"])),
    prices,
    shareOfVoice,
    launches: {
      weeks,
      byAdvertiser,
      totalPerWeek: weeks.map((_, i) => byAdvertiser.reduce((s, r) => s + r.perWeek[i]!, 0)),
      exact,
      scaling,
      note: firstObserved
        ? `Observed since ${firstObserved}: earlier weeks only show ads that were still running then. ${scaling.length ? "" : "Not enough complete daily walks yet to say who is scaling up."}`.trim()
        : "No ads tracked in this segment yet.",
    },
    offerTerms: prevalence(
      fams,
      (f) => OFFER_TERMS.filter(([key]) => ((f.rep.jev?.offer[key] as { noul?: number } | undefined)?.noul ?? 0) >= 0.5).map(([key]) => key),
      Object.fromEntries(OFFER_TERMS),
    ).sort((a, b) => OFFER_TERMS.findIndex(([k]) => k === a.key) - OFFER_TERMS.findIndex(([k]) => k === b.key)),
    hookDevices: prevalence(fams, (f) => f.rep.jev?.creative.hookDevice.choice ?? null, HOOK_DEVICE_LABEL),
    archetypes: prevalence(fams, (f) => f.rep.jev?.creative.creativeArchetype.choice ?? null, ARCHETYPE_LABEL),
    angles: prevalence(fams, (f) => f.rep.jev?.message.primaryAngle.choice ?? null, ANGLE_LABEL),
    emotionalDrivers: prevalence(fams, (f) => f.rep.jev?.message.emotionalDriver.choice ?? null, DRIVER_LABEL),
    channels: prevalence(fams, (f) => f.rep.jev?.offer.conversionChannel.choice ?? null, CHANNEL_LABEL),
    format: {
      families: fams.length,
      video: share(videos.length, fams.length),
      vertical: share(withAspect.filter((f) => f.rep.aspect === "9:16" || f.rep.aspect === "4:5").length, withAspect.length),
      medianVideoSec: videoSecs.length ? Math.round(medianOf(videoSecs)!) : null,
      videoN: videoSecs.length,
    },
    evergreen,
    whitespace: whitespaceRows(fams, ownFams),
    landingDomains: [...domains.entries()].map(([domain, d]) => ({ domain, ads: d.ads, advertisers: d.pages.size })).sort((a, b) => b.ads - a.ads).slice(0, 10),
    caveats,
  };
}
