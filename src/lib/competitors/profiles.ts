import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { WRITER_MODEL, generateStructured, mapLimit } from "@/lib/competitors/models";
import { medianOf } from "@/lib/competitors/scoring";
import { hookLine, loadMarketAds, summaryLine, type MarketAd } from "@/lib/competitors/marketData";
import { families, prevalence, weekStarts, weeklyCounts, type PrevalenceRow } from "@/lib/competitors/market";
import { ANGLE_LABEL, ARCHETYPE_LABEL, CHANNEL_LABEL, HOOK_DEVICE_LABEL, PRODUCT_LABEL, labelOf } from "@/lib/competitors/labels";

/**
 * One page per competitor: who they are, what they sell at what price, how they advertise, and how
 * TNLU beats them. Code computes every number (FACTS, recomputed on every read so they never go
 * stale); WRITER_MODEL only writes the prose (PROFILE) from those facts plus the advertiser's best
 * analysed readings. The stored JSON also carries the refresh status, because a profile takes the
 * writer ~30-60 s and runs in the background.
 */

const STALE_DAYS = 7;
/** A refresh still "running" after this long died with its process. */
const STALE_RUN_MS = 10 * 60_000;

export const CompetitorProfileDraft = z.object({
  positioning: z.string().describe("One or two sentences: who they sell to and how they present themselves. No numbers."),
  products: z
    .array(
      z.object({
        productType: z.string().describe("A product-type key from the facts (e.g. solar_4g, wifi_outdoor)."),
        what: z.string().describe("English: what exactly they sell in this type, as their ads describe it."),
      }),
    )
    .describe("The camera products they advertise, most advertised first (up to 5)."),
  offerStyle: z.string().describe("Two sentences: how they build offers (discounts, pay on delivery, gifts, delivery, price shown or hidden). No numbers."),
  creativeStyle: z.string().describe("Two sentences: how their creatives look and sound (formats, hooks, footage, voice, text). No numbers."),
  signatureHooks: z
    .array(
      z.object({
        hook: z.string().describe("English: the opening move they reuse."),
        why: z.string().describe("English: why it stops or qualifies a Georgian buyer."),
        exampleAdIds: z.array(z.string()).describe("adArchiveIds from the given ads that use it."),
      }),
    )
    .describe("Up to 3 hooks they repeat."),
  cadence: z
    .object({
      pattern: z.enum(["always_on", "bursts", "sporadic", "new_entrant", "unknown"]).describe("Their launch rhythm, judged from the launch facts."),
      note: z.string().describe("One sentence on what the rhythm suggests. No numbers."),
    })
    .describe("How they launch ads."),
  strengths: z.array(z.string()).describe("Up to 4 things they do well, one sentence each."),
  weaknesses: z.array(z.string()).describe("Up to 4 gaps or risks (hidden prices, overclaims, another brand's footage, prepayment…), one sentence each."),
  howTnluWins: z
    .array(z.string())
    .describe("Up to 4 concrete ways TNLU's ads can beat them — positioning and execution only; never claim product features or terms for TNLU."),
});
export type CompetitorProfileDraft = z.infer<typeof CompetitorProfileDraft>;

export type ProfileFacts = {
  pageId: string;
  name: string;
  likes: number | null;
  instagram: { username: string; followers: number | null; verified: boolean | null } | null;
  landingDomains: string[];
  coverage: { total: number | null; read: number | null; complete: boolean | null; at: string | null } | null;
  ads: { tracked: number; live: number; analysedV2: number; winners: number; losers: number; longestRunningDays: number | null; firstSeen: string | null };
  /** Share of all live competitor camera ads that are theirs. */
  shareOfVoicePct: number | null;
  productTypes: { productType: string; label: string; ads: number; live: number }[];
  prices: { productType: string; label: string; points: number[] }[];
  offerTerms: PrevalenceRow[];
  hookDevices: PrevalenceRow[];
  archetypes: PrevalenceRow[];
  angles: PrevalenceRow[];
  channels: PrevalenceRow[];
  format: { families: number; videoPct: number | null; verticalPct: number | null; medianVideoSec: number | null };
  launches: { weeks: string[]; cameraPerWeek: number[]; allAdsPerWeek: number[] | null; observedSince: string | null; activeAdsByDay: { day: string; active: number }[] };
  evergreen: { adIds: string[]; adArchiveIds: string[]; spanDays: number; launches: number; live: number }[];
};

export type StoredProfile = {
  version: 1;
  profile: CompetitorProfileDraft | null;
  /** The facts the writer saw (the page shows fresh facts). */
  facts: ProfileFacts | null;
  generatedAt: string | null;
  costUsd: number | null;
  refresh: { status: "running" | "done" | "error"; startedAt: string; finishedAt?: string; error?: string } | null;
};

type PageDetails = { igUsername?: string | null; igFollowers?: number | null; igVerified?: boolean | null; likes?: number | null; landingDomains?: string[] };
type PageCoverage = { total?: number | null; read?: number | null; complete?: boolean | null; at?: string | null };

const OFFER_KEYS = ["showsPrice", "priceOnRequest", "showsDiscount", "payOnDelivery", "freeDelivery", "warranty", "giftOrBundle", "urgency"] as const;
const OFFER_LABELS: Record<string, string> = {
  showsPrice: "Price stated", priceOnRequest: "Price withheld", showsDiscount: "Discount", payOnDelivery: "Pay on delivery",
  freeDelivery: "Free delivery", warranty: "Warranty", giftOrBundle: "Gift / bundle", urgency: "Urgency",
};

function parseStored(json: unknown): StoredProfile | null {
  const o = json as Partial<StoredProfile> | null;
  return o && o.version === 1 ? (o as StoredProfile) : null;
}

/** Every number about one advertiser, from the same loader the market and the statistics use. */
export async function computeProfileFacts(pageId: string): Promise<ProfileFacts | null> {
  const page = await prisma.competitorPage.findUnique({
    where: { pageId },
    select: { pageId: true, name: true, likeCount: true, details: true, coverage: true },
  });
  if (!page) return null;
  const all = await loadMarketAds("ad_library");
  const ads = all.filter((a) => a.pageId === pageId);
  const analysed = ads.filter((a) => a.jev);
  const fams = families(analysed);
  const weeks = weekStarts(new Date(), 8);
  const since = new Date(Date.parse(`${weeks[0]}T00:00:00Z`));
  const days = await prisma.competitorPageDay.findMany({ where: { pageId, day: { gte: new Date(Date.now() - 90 * 86_400_000) } }, orderBy: { day: "asc" }, select: { day: true, activeAds: true, newAds: true } });
  const recentDays = days.filter((d) => d.day >= since);
  const details = (page.details as PageDetails | null) ?? {};
  const coverage = (page.coverage as PageCoverage | null) ?? null;
  const liveAll = all.filter((a) => a.isActive).length;
  const live = ads.filter((a) => a.isActive);

  const types = new Map<string, MarketAd[]>();
  for (const a of ads) if (a.productType) types.set(a.productType, [...(types.get(a.productType) ?? []), a]);
  const top = (rows: PrevalenceRow[]) => rows.slice(0, 4);
  const withAspect = fams.filter((f) => f.rep.aspect);
  const videoSecs = fams
    .filter((f) => f.rep.displayFormat === "VIDEO")
    .map((f) => f.rep.measurements?.durationSec ?? f.rep.analysis.v2?.creative?.format.durationSec ?? null)
    .filter((v): v is number => v !== null);
  const domains = [...new Set([...(details.landingDomains ?? []), ...ads.map((a) => a.landingDomain).filter((d): d is string => Boolean(d))])];

  return {
    pageId: page.pageId,
    name: page.name,
    likes: details.likes ?? page.likeCount,
    instagram: details.igUsername ? { username: details.igUsername, followers: details.igFollowers ?? null, verified: details.igVerified ?? null } : null,
    landingDomains: domains,
    coverage: coverage ? { total: coverage.total ?? null, read: coverage.read ?? null, complete: coverage.complete ?? null, at: coverage.at ?? null } : null,
    ads: {
      tracked: ads.length,
      live: live.length,
      analysedV2: analysed.length,
      winners: ads.filter((a) => a.tier === "winner").length,
      losers: ads.filter((a) => a.tier === "loser").length,
      longestRunningDays: live.length ? Math.max(...live.map((a) => a.lifetimeDays)) : null,
      firstSeen: ads.length ? new Date(Math.min(...ads.map((a) => a.firstSeenAt.getTime()))).toISOString().slice(0, 10) : null,
    },
    shareOfVoicePct: liveAll ? Math.round((live.length / liveAll) * 1000) / 10 : null,
    productTypes: [...types.entries()]
      .map(([productType, list]) => ({ productType, label: labelOf(PRODUCT_LABEL, productType), ads: list.length, live: list.filter((a) => a.isActive).length }))
      .sort((a, b) => b.ads - a.ads),
    prices: [...types.entries()]
      .map(([productType, list]) => ({ productType, label: labelOf(PRODUCT_LABEL, productType), points: [...new Set(list.flatMap((a) => a.singlePrices))].sort((a, b) => a - b) }))
      .filter((p) => p.points.length > 0),
    offerTerms: prevalence(
      fams,
      (f) => OFFER_KEYS.filter((k) => ((f.rep.jev?.offer[k] as { noul?: number } | undefined)?.noul ?? 0) >= 0.5),
      OFFER_LABELS,
    ),
    hookDevices: top(prevalence(fams, (f) => f.rep.jev?.creative.hookDevice.choice ?? null, HOOK_DEVICE_LABEL)),
    archetypes: top(prevalence(fams, (f) => f.rep.jev?.creative.creativeArchetype.choice ?? null, ARCHETYPE_LABEL)),
    angles: top(prevalence(fams, (f) => f.rep.jev?.message.primaryAngle.choice ?? null, ANGLE_LABEL)),
    channels: top(prevalence(fams, (f) => f.rep.jev?.offer.conversionChannel.choice ?? null, CHANNEL_LABEL)),
    format: {
      families: fams.length,
      videoPct: fams.length ? Math.round((fams.filter((f) => f.rep.displayFormat === "VIDEO").length / fams.length) * 100) : null,
      verticalPct: withAspect.length ? Math.round((withAspect.filter((f) => f.rep.aspect === "9:16" || f.rep.aspect === "4:5").length / withAspect.length) * 100) : null,
      medianVideoSec: videoSecs.length ? Math.round(medianOf(videoSecs)!) : null,
    },
    launches: {
      weeks,
      cameraPerWeek: weeklyCounts(ads.map((a) => a.startDate), weeks),
      allAdsPerWeek: recentDays.length ? weeklyCounts(recentDays.map((d) => d.day), weeks, recentDays.map((d) => d.newAds)) : null,
      observedSince: ads.length ? new Date(Math.min(...ads.map((a) => a.firstSeenAt.getTime()))).toISOString().slice(0, 10) : null,
      activeAdsByDay: days.map((d) => ({ day: d.day.toISOString().slice(0, 10), active: d.activeAds })),
    },
    evergreen: families(ads)
      .map((f) => ({
        adIds: f.members.map((m) => m.id),
        adArchiveIds: f.members.map((m) => m.adArchiveId),
        spanDays: Math.round(f.rep.concept?.spanDays ?? Math.max(...f.members.map((m) => m.lifetimeDays))),
        launches: f.rep.concept?.launches ?? new Set(f.members.map((m) => m.startDate.toISOString().slice(0, 10))).size,
        live: f.members.filter((m) => m.isActive).length,
      }))
      .filter((e) => e.live > 0 && (e.launches >= 2 || e.spanDays >= 30))
      .sort((a, b) => b.spanDays - a.spanDays)
      .slice(0, 4),
  };
}

function readingLine(a: MarketAd): string {
  const j = a.jev;
  return JSON.stringify({
    adArchiveId: a.adArchiveId,
    tier: a.tier,
    live: a.isActive,
    daysRunning: a.lifetimeDays,
    copies: a.collationCount,
    format: a.displayFormat,
    product: a.productType,
    hookDevice: j?.creative.hookDevice.choice ?? null,
    archetype: j?.creative.creativeArchetype.choice ?? null,
    angle: j?.message.primaryAngle.choice ?? null,
    channel: j?.offer.conversionChannel.choice ?? null,
    hook: hookLine(a.analysis),
    prices: a.singlePrices,
    summary: summaryLine(a.analysis),
    text: j ? undefined : a.body?.slice(0, 400),
  });
}

async function setRefresh(pageId: string, refresh: StoredProfile["refresh"], extra: Partial<StoredProfile> = {}, stamp = false) {
  const row = await prisma.competitorPage.findUnique({ where: { pageId }, select: { profile: true } });
  const current = parseStored(row?.profile) ?? { version: 1 as const, profile: null, facts: null, generatedAt: null, costUsd: null, refresh: null };
  const next: StoredProfile = { ...current, ...extra, refresh };
  await prisma.competitorPage.update({
    where: { pageId },
    data: { profile: next as unknown as Prisma.InputJsonValue, ...(stamp ? { profileAt: new Date(), profileModel: WRITER_MODEL() } : {}) },
  });
}

/** Writes one advertiser's profile. Never throws; the outcome is in the stored refresh status. */
export async function refreshProfile(pageId: string): Promise<{ ok: true; costUsd: number | null } | { ok: false; error: string }> {
  const startedAt = new Date().toISOString();
  try {
    await setRefresh(pageId, { status: "running", startedAt });
    const facts = await computeProfileFacts(pageId);
    if (!facts || facts.ads.tracked === 0) throw new Error("This advertiser has no camera ads to profile yet.");
    const ads = (await loadMarketAds("ad_library")).filter((a) => a.pageId === pageId);
    const tierRank = (t: string | null) => (t === "winner" ? 0 : t === "average" ? 1 : t === "new" ? 2 : 3);
    const best = [...ads].sort((a, b) => Number(Boolean(b.jev)) - Number(Boolean(a.jev)) || tierRank(a.tier) - tierRank(b.tier) || b.lifetimeDays - a.lifetimeDays).slice(0, 10);
    const products = await prisma.product.findMany({ where: { isActive: true, archivedAt: null }, select: { name: true, salePriceGel: true, kind: true } });

    const res = await generateStructured({
      schema: CompetitorProfileDraft,
      schemaName: "competitor_profile",
      model: WRITER_MODEL(),
      maxTokens: 6_000,
      temperature: 0.3,
      system: `You profile one competitor of TNLU Security, a small Georgian seller of security cameras that advertises on Facebook/Instagram and sells through Messenger (cash on delivery).
You get FACTS computed by code (counts, prices, prevalence among their analysed creative families, launch weeks) and their best-performing analysed ads ("winner" = the advertiser kept it running or relaunched it).
Write short, concrete English. Never write numbers — the page shows the facts next to your words. Base every statement on the facts and the ads; when there are few analysed ads, say what is uncertain.
For "howTnluWins": positioning and execution ideas only. Never claim features, prices or terms for TNLU's products.`,
      user: `FACTS: ${JSON.stringify({ ...facts, launches: { ...facts.launches, activeAdsByDay: undefined } })}

THEIR ADS (best first):
${best.map(readingLine).join("\n")}

TNLU's products (for context only): ${products.map((p) => `${p.name}${p.kind === "bundle" ? " (offer)" : ""}`).join("; ")}`,
    });
    const known = new Set(ads.map((a) => a.adArchiveId));
    const profile: CompetitorProfileDraft = {
      ...res.data,
      products: res.data.products.filter((p) => Object.hasOwn(PRODUCT_LABEL, p.productType)).slice(0, 5),
      signatureHooks: res.data.signatureHooks.slice(0, 3).map((h) => ({ ...h, exampleAdIds: h.exampleAdIds.filter((id) => known.has(id)).slice(0, 3) })),
      strengths: res.data.strengths.slice(0, 4),
      weaknesses: res.data.weaknesses.slice(0, 4),
      howTnluWins: res.data.howTnluWins.slice(0, 4),
    };
    await setRefresh(
      pageId,
      { status: "done", startedAt, finishedAt: new Date().toISOString() },
      { profile, facts, generatedAt: new Date().toISOString(), costUsd: res.cost },
      true,
    );
    return { ok: true, costUsd: res.cost };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    console.error(`[competitors] profile ${pageId} failed:`, error);
    await setRefresh(pageId, { status: "error", startedAt, finishedAt: new Date().toISOString(), error: error.slice(0, 300) }).catch(() => undefined);
    return { ok: false, error };
  }
}

/** Pages whose profile is missing, older than a week, or older than their newest ad — busiest first. */
export async function profilesDue(limit: number): Promise<string[]> {
  const pages = await prisma.competitorPage.findMany({
    where: { status: "competitor" },
    select: { pageId: true, profileAt: true, profile: true, ads: { where: { source: "ad_library" }, select: { firstSeenAt: true, isActive: true, relevance: true } } },
  });
  const now = Date.now();
  return pages
    .map((p) => {
      const camera = p.ads.filter((a) => (a.relevance ?? 0) >= 0.5);
      const newest = Math.max(0, ...camera.map((a) => a.firstSeenAt.getTime()));
      const refresh = parseStored(p.profile)?.refresh;
      const running = refresh?.status === "running" && now - Date.parse(refresh.startedAt) < STALE_RUN_MS;
      const due = !p.profileAt || now - p.profileAt.getTime() > STALE_DAYS * 86_400_000 || newest > p.profileAt.getTime();
      return { pageId: p.pageId, due: due && !running && camera.length > 0, live: camera.filter((a) => a.isActive).length };
    })
    .filter((p) => p.due)
    .sort((a, b) => b.live - a.live)
    .slice(0, Math.max(0, limit))
    .map((p) => p.pageId);
}

/** Pipeline stage: profiles up to `limit` due advertisers, two at a time. Never throws per page. */
export async function refreshProfiles(limit: number): Promise<{ profiled: number; costUsd: number; failed: number }> {
  const due = await profilesDue(limit);
  const results = await mapLimit(due, 2, (pageId) => refreshProfile(pageId));
  let profiled = 0;
  let costUsd = 0;
  for (const r of results) {
    if (r.ok && r.value.ok) {
      profiled++;
      costUsd += r.value.costUsd ?? 0;
    }
  }
  return { profiled, costUsd: Math.round(costUsd * 10_000) / 10_000, failed: due.length - profiled };
}

export type CompetitorProfileView = {
  pageId: string;
  name: string;
  status: string;
  profile: CompetitorProfileDraft | null;
  generatedAt: string | null;
  model: string | null;
  /** Fresh facts — numbers are never older than the data. */
  facts: ProfileFacts;
  refresh: { status: "running" | "done" | "error"; startedAt: string; error: string | null } | null;
  stale: boolean;
};

/** One advertiser by page id, exact name, or a unique part of its name. */
export async function getCompetitorProfile(nameOrPageId: string): Promise<CompetitorProfileView | null> {
  const q = nameOrPageId.trim();
  if (!q) return null;
  let page = await prisma.competitorPage.findUnique({ where: { pageId: q }, select: { pageId: true, name: true, status: true, profile: true, profileAt: true, profileModel: true } });
  if (!page) {
    const matches = await prisma.competitorPage.findMany({
      where: { name: { contains: q, mode: "insensitive" }, status: { in: ["competitor", "candidate", "ignored"] } },
      select: { pageId: true, name: true, status: true, profile: true, profileAt: true, profileModel: true },
      take: 10,
    });
    page = matches.find((m) => m.name.toLowerCase() === q.toLowerCase()) ?? (matches.length === 1 ? matches[0]! : matches.find((m) => m.status === "competitor") ?? null);
  }
  if (!page) return null;
  const facts = await computeProfileFacts(page.pageId);
  if (!facts) return null;
  const stored = parseStored(page.profile);
  const refresh = stored?.refresh ?? null;
  const dead = refresh?.status === "running" && Date.now() - Date.parse(refresh.startedAt) > STALE_RUN_MS;
  return {
    pageId: page.pageId,
    name: page.name,
    status: page.status,
    profile: stored?.profile ?? null,
    generatedAt: stored?.generatedAt ?? page.profileAt?.toISOString() ?? null,
    model: page.profileModel,
    facts,
    refresh: refresh
      ? { status: dead ? "error" : refresh.status, startedAt: refresh.startedAt, error: dead ? "The refresh stopped without finishing." : (refresh.error ?? null) }
      : null,
    stale: !page.profileAt || Date.now() - page.profileAt.getTime() > STALE_DAYS * 86_400_000,
  };
}

/** Refresh status for the polling UI. */
export async function profileRefreshStatus(pageId: string): Promise<{ status: "running" | "done" | "error" | "none"; error: string | null; profileAt: string | null }> {
  const page = await prisma.competitorPage.findUnique({ where: { pageId }, select: { profile: true, profileAt: true } });
  const refresh = parseStored(page?.profile)?.refresh;
  if (!page || !refresh) return { status: "none", error: null, profileAt: page?.profileAt?.toISOString() ?? null };
  const dead = refresh.status === "running" && Date.now() - Date.parse(refresh.startedAt) > STALE_RUN_MS;
  return { status: dead ? "error" : refresh.status, error: dead ? "The refresh stopped without finishing." : (refresh.error ?? null), profileAt: page.profileAt?.toISOString() ?? null };
}

/** Marks a page as refreshing before the background job starts, refusing a second concurrent refresh. */
export async function claimProfileRefresh(pageId: string): Promise<"started" | "busy" | "not_found"> {
  const page = await prisma.competitorPage.findUnique({ where: { pageId }, select: { profile: true, status: true } });
  if (!page || page.status === "self") return "not_found";
  const refresh = parseStored(page.profile)?.refresh;
  if (refresh?.status === "running" && Date.now() - Date.parse(refresh.startedAt) < STALE_RUN_MS) return "busy";
  await setRefresh(pageId, { status: "running", startedAt: new Date().toISOString() });
  return "started";
}
