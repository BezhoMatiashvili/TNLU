import { cache } from "react";
import type { AdsDailyPoint } from "@/components/charts/ads-daily-chart";
import type { FunnelStage } from "@/components/charts/funnel-chart";
import { convertDaily, type FxBook, type FxQuality, type NativeDayAmount } from "@/lib/fx/core";
import { chatsStartedIn, cohortConversion, loadChatStarts } from "./chats";
import { DASH, formatCount, formatGel, formatMoney, formatPct, formatRate, formatShortDate } from "./format";
import { HOME_LABELS, labelOf } from "./labels";
import {
  bookedIn,
  isTestConversationFrom,
  loadExclusions,
  loadHomeOrders,
  ordersByConversation,
  type DashOrder,
} from "./orders";
import type { ChartBuckets, DayRange, PeriodKey, ResolvedPeriod, Window } from "./period";
import { addDaysToKey, daysBetweenKeys, tbilisiDayKey, tbilisiDayStart, tbilisiMonthStart } from "./tbilisi";

/**
 * Ad spend for Home: TNLU's ads only, converted to lari per day at that day's rate.
 *
 * Scope (critique, design §1.6): the ad account is shared with other businesses, and the old
 * isCampaignInScope counts every campaign in it as TNLU. Here a campaign's manualOverride (the
 * owner's call) still wins; otherwise an ad is TNLU's when the post it promotes is on TNLU's Page,
 * split_part(ad.postId, '_', 1) = META_PAGE_ID (not LIKE: "_" is a wildcard there). The rest is
 * "other" (another Page) or "unattributed" (no post), shown as a reconciliation line:
 * tnlu + other + unattributed = the account total, which the verify script checks.
 *
 * "Chats" are Meta's onsite_conversion.messaging_conversation_started_7d, read from actionsJson
 * (leadsCount is lead FORMS only, near zero for a Messenger business).
 *
 * Money: rows stay in the ad account's currency; fx/core converts each (day, currency) at that
 * day's rate. A day with spend and no rate makes the lari total null (shown "—", the native
 * amount beside it) — never 0, and native currencies are never added together.
 *
 * One query per request covers the widest range any section needs (the 90-day prior window and
 * six months of P&L); everything else slices its rows in TypeScript.
 */

export type AdScope = "tnlu" | "other" | "unattributed";

export type AdDayRow = {
  /** The ad account's own calendar day ("YYYY-MM-DD"). */
  day: string;
  campaignId: string;
  /** Upper-case ISO code; "" when the account row is missing (no rate will ever match it). */
  currency: string;
  accountTz: string;
  scope: AdScope;
  spend: number;
  impressions: number;
  clicks: number;
  metaChats: number;
  formLeads: number;
};

export type AdDaily = {
  fromDay: string;
  toDayExclusive: string;
  rows: AdDayRow[];
  /** META_PAGE_ID isn't set: TNLU's ads can't be told apart, so TNLU spend is unknown (never "all of it"). */
  pageIdMissing: boolean;
};

/**
 * Meta's "messaging conversation started" action — the same string as CONVERSATION_ACTION in
 * lib/meta/creativeStats.ts, repeated rather than imported: that module loads the Meta client.
 */
export const META_CHAT_ACTION = "onsite_conversion.messaging_conversation_started_7d";

const round2 = (value: number) => Math.round(value * 100) / 100;

/**
 * A window's ad days: [day of gte, day after the last day it touches). A window ending at a
 * Tbilisi midnight stops the day before; one ending mid-day ("now", a partial month) includes
 * that day — the off-by-one a plain tbilisiDayKey(lt) would get wrong.
 */
export function windowToDayRange(window: Window): DayRange {
  const from = tbilisiDayKey(window.gte);
  if (window.lt.getTime() <= window.gte.getTime()) return { from, toExclusive: from, days: 0 };
  const ltKey = tbilisiDayKey(window.lt);
  const toExclusive = tbilisiDayStart(window.lt).getTime() === window.lt.getTime() ? ltKey : addDaysToKey(ltKey, 1);
  return { from, toExclusive, days: Math.max(0, daysBetweenKeys(from, toExclusive)) };
}

/** The ad days a request may need: the 90-day prior window and six months of P&L, through today. */
export function adHorizon(now: Date): { fromDay: string; toDayExclusive: string } {
  const todayKey = tbilisiDayKey(now);
  const ninetyPrior = addDaysToKey(todayKey, -179);
  const sixMonths = tbilisiDayKey(tbilisiMonthStart(now, 5));
  return { fromDay: ninetyPrior < sixMonths ? ninetyPrior : sixMonths, toDayExclusive: addDaysToKey(todayKey, 1) };
}

/**
 * TNLU-scoped ad days in [fromDay, toDayExclusive), grouped by (day, campaign, currency, account
 * timezone, scope). LEFT JOINs throughout: a row whose account or campaign row is missing keeps its
 * spend (unknown currency → no rate → lari unknown) rather than vanishing from the total.
 */
export const loadAdDaily = cache(async (fromDay: string, toDayExclusive: string): Promise<AdDaily> => {
  const [{ prisma }, { Prisma }, { dateSql }] = await Promise.all([
    import("@/lib/db"),
    import("@prisma/client"),
    import("./sql"),
  ]);
  const pageId = process.env.META_PAGE_ID?.trim() || null;
  // Without a Page id only the owner's manual overrides can say "TNLU"; everything else is
  // unattributed, so the reconciliation still adds up and nothing pretends to be TNLU's.
  const byPost = pageId
    ? Prisma.sql`WHEN split_part(a."postId", '_', 1) = ${pageId} THEN 'tnlu' ELSE 'other'`
    : Prisma.sql`ELSE 'unattributed'`;
  const rows = await prisma.$queryRaw<
    {
      day: string;
      campaignId: string;
      currency: string;
      accountTz: string;
      scope: AdScope;
      spend: number | null;
      impressions: number | null;
      clicks: number | null;
      metaChats: number | null;
      formLeads: number | null;
    }[]
  >`
    SELECT to_char(d."date", 'YYYY-MM-DD') AS day,
           d."campaignId" AS "campaignId",
           coalesce(upper(trim(aa.currency)), '') AS currency,
           coalesce(aa."timezoneName", '') AS "accountTz",
           CASE WHEN c."manualOverride" IS TRUE THEN 'tnlu'
                WHEN c."manualOverride" IS FALSE THEN 'other'
                WHEN a."postId" IS NULL OR a."postId" = '' THEN 'unattributed'
                ${byPost} END AS scope,
           sum(d.spend)::float8 AS spend,
           sum(d.impressions)::float8 AS impressions,
           sum(d.clicks)::float8 AS clicks,
           coalesce(sum(conv.n), 0)::float8 AS "metaChats",
           coalesce(sum(d."leadsCount"), 0)::float8 AS "formLeads"
    FROM ad_insight_daily d
    LEFT JOIN ad a ON a."adId" = d."adId"
    LEFT JOIN ad_account aa ON aa."adAccountId" = d."adAccountId"
    LEFT JOIN campaign c ON c."campaignId" = d."campaignId"
    LEFT JOIN LATERAL (
      SELECT sum(CASE WHEN x->>'value' ~ '^[0-9]+([.][0-9]+)?$' THEN (x->>'value')::numeric END) AS n
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(d."actionsJson") = 'array' THEN d."actionsJson" ELSE '[]'::jsonb END) x
      WHERE x->>'action_type' = ${META_CHAT_ACTION}
    ) conv ON true
    WHERE d."date" >= ${dateSql(fromDay)} AND d."date" < ${dateSql(toDayExclusive)}
    GROUP BY 1, 2, 3, 4, 5`;
  return {
    fromDay,
    toDayExclusive,
    pageIdMissing: pageId === null,
    rows: rows.map((r) => ({
      day: r.day,
      campaignId: r.campaignId,
      currency: r.currency,
      accountTz: r.accountTz,
      scope: r.scope,
      spend: r.spend ?? 0,
      impressions: Math.round(r.impressions ?? 0),
      clicks: Math.round(r.clicks ?? 0),
      metaChats: Math.round(r.metaChats ?? 0),
      formLeads: Math.round(r.formLeads ?? 0),
    })),
  };
});

/** This request's ad days: one query over adHorizon(now). */
export const loadHomeAds = cache(async (): Promise<AdDaily> => {
  const { requestNow } = await import("./request");
  const { fromDay, toDayExclusive } = adHorizon(requestNow());
  return loadAdDaily(fromDay, toDayExclusive);
});

/** NBG + manual rates, or an empty book when they can't be read (every lari figure then shows "—"). */
export const loadFxBookSafe = cache(async (): Promise<{ book: FxBook; error: string | null }> => {
  try {
    const { readFxBook } = await import("@/lib/fx/sync");
    return { book: await readFxBook(), error: null };
  } catch (err) {
    return { book: { nbg: {}, manual: {} }, error: err instanceof Error ? err.message : String(err) };
  }
});

// --- Summaries (pure) ----------------------------------------------------------------------

export type ScopeSpend = {
  /** Per currency, never added across currencies. */
  native: Record<string, number>;
  /** Lari at each day's rate; null when any day with spend has no rate. */
  gel: number | null;
  quality: FxQuality;
};

export type AdCampaignSpend = {
  campaignId: string;
  native: Record<string, number>;
  gel: number | null;
  metaChats: number;
  impressions: number;
  clicks: number;
};

export type AdsSummary = {
  range: DayRange;
  /** False when META_PAGE_ID is missing: TNLU figures are then unknown, not partial. */
  scopeKnown: boolean;
  tnlu: ScopeSpend & { impressions: number; clicks: number; metaChats: number; formLeads: number };
  other: ScopeSpend;
  unattributed: ScopeSpend;
  /** The account total, all scopes: what reconciliation compares against. */
  total: ScopeSpend;
  /** TNLU campaigns, most lari first. */
  campaigns: AdCampaignSpend[];
  /** Ad-account time zones seen (ad days follow them, not Tbilisi). */
  accountTimezones: string[];
};

export function rowsInRange(rows: readonly AdDayRow[], range: DayRange): AdDayRow[] {
  return rows.filter((r) => r.day >= range.from && r.day < range.toExclusive);
}

function spendOf(rows: readonly AdDayRow[], book: FxBook): ScopeSpend {
  const amounts: NativeDayAmount[] = rows.map((r) => ({ day: r.day, currency: r.currency, amount: r.spend }));
  const converted = convertDaily(amounts, book);
  return { native: converted.native, gel: converted.gel, quality: converted.quality };
}

function nativeTotal(native: Record<string, number>): number {
  return Object.values(native).reduce((sum, v) => sum + v, 0);
}

export function summarizeAds(rows: readonly AdDayRow[], range: DayRange, book: FxBook, scopeKnown = true): AdsSummary {
  const inRange = rowsInRange(rows, range);
  const tnluRows = inRange.filter((r) => r.scope === "tnlu");
  const sum = (key: "impressions" | "clicks" | "metaChats" | "formLeads") => tnluRows.reduce((s, r) => s + r[key], 0);

  const byCampaign = new Map<string, AdDayRow[]>();
  for (const row of tnluRows) byCampaign.set(row.campaignId, [...(byCampaign.get(row.campaignId) ?? []), row]);
  const campaigns: AdCampaignSpend[] = [...byCampaign].map(([campaignId, list]) => {
    const spend = spendOf(list, book);
    return {
      campaignId,
      native: spend.native,
      gel: spend.gel,
      metaChats: list.reduce((s, r) => s + r.metaChats, 0),
      impressions: list.reduce((s, r) => s + r.impressions, 0),
      clicks: list.reduce((s, r) => s + r.clicks, 0),
    };
  });
  campaigns.sort(
    (a, b) =>
      (b.gel ?? -1) - (a.gel ?? -1) || nativeTotal(b.native) - nativeTotal(a.native) || a.campaignId.localeCompare(b.campaignId),
  );

  const tnluSpend = spendOf(tnluRows, book);
  return {
    range,
    scopeKnown,
    tnlu: {
      ...tnluSpend,
      gel: scopeKnown ? tnluSpend.gel : null,
      impressions: sum("impressions"),
      clicks: sum("clicks"),
      metaChats: sum("metaChats"),
      formLeads: sum("formLeads"),
    },
    other: spendOf(
      inRange.filter((r) => r.scope === "other"),
      book,
    ),
    unattributed: spendOf(
      inRange.filter((r) => r.scope === "unattributed"),
      book,
    ),
    total: spendOf(inRange, book),
    campaigns,
    accountTimezones: [...new Set(inRange.map((r) => r.accountTz).filter(Boolean))].sort(),
  };
}

/** The currency TNLU spent most in (what a no-rate chart falls back to); USD when there's no spend. */
export function primaryCurrency(rows: readonly AdDayRow[]): string {
  const totals = new Map<string, number>();
  for (const r of rows) if (r.scope === "tnlu" && r.currency) totals.set(r.currency, (totals.get(r.currency) ?? 0) + r.spend);
  let best = "USD";
  let bestSpend = -1;
  for (const [currency, spend] of totals) {
    if (spend > bestSpend) [best, bestSpend] = [currency, spend];
  }
  return best;
}

/** TNLU spend and Meta chats per chart bucket (a day, or a week for 90 days). */
export function adsDailyPoints(rows: readonly AdDayRow[], chart: ChartBuckets, book: FxBook, currency: string): AdsDailyPoint[] {
  const tnlu = rows.filter((r) => r.scope === "tnlu");
  return chart.buckets.map((bucket) => {
    const inBucket = rowsInRange(tnlu, windowToDayRange(bucket));
    const converted = convertDaily(
      inBucket.map((r) => ({ day: r.day, currency: r.currency, amount: r.spend })),
      book,
    );
    return {
      key: bucket.key,
      label: bucket.label,
      title: chart.unit === "week" ? HOME_LABELS.sales.weekOf(bucket.label) : formatShortDate(bucket.key, { withYear: true }),
      inPeriod: bucket.inPeriod,
      spendGel: converted.gel,
      spendNative: round2(converted.native[currency] ?? 0),
      metaChats: inBucket.reduce((s, r) => s + r.metaChats, 0),
    };
  });
}

/**
 * "$30.37" or "$30.37 + €4.00" — currencies side by side, never summed; "$0.00" when nothing was
 * spent (a known zero). Spend whose account row is missing has no known currency and says so
 * ("12.00 ?") rather than borrowing a dollar sign.
 */
export function formatNativeSpend(native: Record<string, number>): string {
  const codeOf = (currency: string) => currency || "?";
  const parts = Object.entries(native)
    .filter(([, amount]) => amount !== 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, amount]) => formatMoney(amount, codeOf(currency)));
  return parts.length > 0 ? parts.join(" + ") : formatMoney(0, Object.keys(native)[0] || "USD");
}

/** "1$ = 2.5957 ₾ (ეროვნული ბანკი, 29 ოქტ)" parts, from the rate behind the latest spend day. */
export function rateCaption(quality: FxQuality): { rate: string; source: string } | null {
  const latest = quality.latestRate;
  if (!latest) return null;
  const names = HOME_LABELS.ads.rateSource;
  const sourceName = names[latest.source];
  const source =
    latest.source === "nbg" && latest.rateDay
      ? HOME_LABELS.ads.rateSourceOn(sourceName, formatShortDate(latest.rateDay))
      : sourceName;
  return { rate: formatRate(latest.gelPerUnit), source };
}

/** Lari ÷ count, or null when either side is unknown or there is nothing to divide by. */
export function perUnit(gel: number | null, count: number): number | null {
  return gel == null || !(count > 0) ? null : round2(gel / count);
}

// --- The Ads section ----------------------------------------------------------------------

export type AdsCampaignVM = {
  campaignId: string;
  name: string;
  status: string;
  statusText: string;
  spendGel: number | null;
  spendText: string;
  metaChats: number;
  costPerChatText: string;
  /** "3 ჩატი · 2.10 ₾ ერთ ჩატზე". */
  line: string;
  href: string;
};

export type KeyValueVM = { key: string; label: string; valueText: string };

export type AdsViewVM = {
  scopeKnown: boolean;
  spend: { gel: number | null; text: string; nativeText: string; caption: string };
  funnel: FunnelStage[];
  efficiency: { key: "costPerChat" | "costPerOrder" | "costPerDelivered"; label: string; gel: number | null; text: string }[];
  daily: { points: AdsDailyPoint[]; currency: string; summary: string; unit: "day" | "week" };
  /** "TNLU ads $X (₾Y). Other businesses … Not tied to a post …". */
  scopeLine: string;
  campaigns: AdsCampaignVM[];
  more: KeyValueVM[];
  notes: string[];
  empty: boolean;
};

export type AdsExtras = {
  campaignInfo: ReadonlyMap<string, { name: string; status: string }>;
  activeTnluCampaigns: number | null;
  followers: { now: number | null; change30d: number | null };
};

/** The spend shown as "₾ (native)" — lari when known, the native amount alone otherwise. */
function spendText(spend: ScopeSpend): string {
  const native = formatNativeSpend(spend.native);
  return spend.gel == null ? native : `${formatGel(spend.gel)} (${native})`;
}

/**
 * The Ads section from loaded inputs. Windows (period.ts): ad-only figures (spend, cost per chat,
 * Meta chats, campaigns) use the UNCLIPPED day range; anything divided by orders (cost per order,
 * cost per delivered, the chat→order funnel) uses the CLIPPED one, so 30 days of spend is never
 * divided by six days of orders.
 */
export function buildAdsView(input: {
  period: ResolvedPeriod;
  ads: AdDaily;
  book: FxBook;
  orders: readonly DashOrder[];
  chatStarts: ReadonlyMap<string, Date>;
  isTestConversation: (id: string | null | undefined) => boolean;
  extras: AdsExtras;
}): AdsViewVM {
  const { period, ads, book, orders, extras } = input;
  const t = HOME_LABELS.ads;
  const scopeKnown = !ads.pageIdMissing;
  const adOnly = summarizeAds(ads.rows, period.unclipped.day.adDays.current, book, scopeKnown);
  const withOrders = summarizeAds(ads.rows, period.day.adDays.current, book, scopeKnown);

  const chats = chatsStartedIn(input.chatStarts, period.event.current, input.isTestConversation);
  const cohort = cohortConversion(
    chats.map((c) => c.id),
    input.chatStarts,
    ordersByConversation(orders),
    period.event.current.lt,
  );
  const booked = bookedIn(orders, period.day.current);

  const efficiency: AdsViewVM["efficiency"] = (
    [
      ["costPerChat", t.costPerChat, perUnit(adOnly.tnlu.gel, adOnly.tnlu.metaChats)],
      ["costPerOrder", t.costPerOrder, perUnit(withOrders.tnlu.gel, booked.length)],
      ["costPerDelivered", t.costPerDelivered, perUnit(withOrders.tnlu.gel, cohort.delivered)],
    ] as const
  ).map(([key, label, gel]) => ({ key, label, gel, text: formatGel(gel) }));

  const currency = primaryCurrency(ads.rows);
  const points = adsDailyPoints(ads.rows, period.chart, book, currency);

  const campaigns: AdsCampaignVM[] = adOnly.campaigns.slice(0, 5).map((c) => {
    const info = extras.campaignInfo.get(c.campaignId);
    const costPerChat = perUnit(c.gel, c.metaChats);
    return {
      campaignId: c.campaignId,
      name: info?.name ?? c.campaignId,
      status: info?.status ?? "",
      statusText: labelOf(t.campaignStatus, info?.status, HOME_LABELS.common.other),
      spendGel: c.gel,
      spendText: c.gel == null ? formatNativeSpend(c.native) : formatGel(c.gel),
      metaChats: c.metaChats,
      costPerChatText: formatGel(costPerChat),
      line: t.campaignLine(c.metaChats, formatGel(costPerChat)),
      href: `/campaigns/${encodeURIComponent(c.campaignId)}`,
    };
  });

  const more: KeyValueVM[] = [
    { key: "impressions", label: t.impressions, valueText: formatCount(adOnly.tnlu.impressions) },
    { key: "clicks", label: t.clicks, valueText: formatCount(adOnly.tnlu.clicks) },
    {
      key: "ctr",
      label: t.ctr,
      valueText: adOnly.tnlu.impressions > 0 ? formatPct(adOnly.tnlu.clicks / adOnly.tnlu.impressions) : DASH,
    },
  ];
  if (adOnly.tnlu.formLeads > 0) {
    more.push(
      { key: "leadForms", label: t.leadForms, valueText: formatCount(adOnly.tnlu.formLeads) },
      { key: "costPerLead", label: t.costPerLead, valueText: formatGel(perUnit(adOnly.tnlu.gel, adOnly.tnlu.formLeads)) },
    );
  }
  if (extras.followers.now != null) {
    more.push({ key: "followers", label: t.followers, valueText: formatCount(extras.followers.now) });
    if (extras.followers.change30d != null) {
      const change = extras.followers.change30d;
      more.push({ key: "followersChange", label: t.followersChange, valueText: `${change > 0 ? "+" : ""}${formatCount(change)}` });
    }
  }
  if (extras.activeTnluCampaigns != null) {
    more.push({ key: "activeCampaigns", label: t.activeCampaigns, valueText: formatCount(extras.activeTnluCampaigns) });
  }

  const notes: string[] = [];
  // The funnel and per-order costs start at the tracking start, while spend and Meta chats don't:
  // say so, or the funnel's "new chats" reads as a different count from the Summary tile's.
  if (period.clipped && period.trackingStartKey) {
    notes.push(HOME_LABELS.notes.trackingSince(formatShortDate(period.trackingStartKey)));
  }
  if (!scopeKnown) notes.push(t.noPageId);
  const foreignTz = adOnly.accountTimezones.filter((tz) => tz !== "Asia/Tbilisi");
  if (foreignTz.length > 0) notes.push(t.accountTz(foreignTz.join(", ")));
  if (adOnly.tnlu.quality.missing.length > 0) notes.push(t.noRate);
  notes.push(t.restated);

  const rate = rateCaption(adOnly.tnlu.quality);
  const nativeText = formatNativeSpend(adOnly.tnlu.native);
  const caption = !scopeKnown
    ? t.noPageId
    : adOnly.tnlu.gel == null
      ? HOME_LABELS.kpi.adSpend.noRate(nativeText)
      : rate
        ? HOME_LABELS.kpi.adSpend.caption(nativeText, rate.rate, rate.source)
        : nativeText;

  return {
    scopeKnown,
    spend: { gel: adOnly.tnlu.gel, text: scopeKnown ? formatGel(adOnly.tnlu.gel) : DASH, nativeText, caption },
    funnel: [
      { label: t.funnel.chats, value: cohort.chats },
      { label: t.funnel.ordered, value: cohort.converted },
      { label: t.funnel.delivered, value: cohort.delivered },
    ],
    efficiency,
    daily: {
      points,
      currency,
      unit: period.chart.unit,
      summary: t.summary(scopeKnown ? spendText(adOnly.tnlu) : DASH, adOnly.tnlu.metaChats),
    },
    scopeLine: t.scope(spendText(adOnly.tnlu), spendText(adOnly.other), spendText(adOnly.unattributed)),
    campaigns,
    more,
    notes,
    empty: nativeTotal(adOnly.total.native) === 0 && adOnly.tnlu.metaChats === 0,
  };
}

/** Campaign names/statuses, active TNLU campaigns and followers — the Ads section's extras. */
export const loadAdsExtras = cache(async (campaignIdsKey: string): Promise<AdsExtras> => {
  const [{ prisma }, { requestNow }] = await Promise.all([import("@/lib/db"), import("./request")]);
  const ids = campaignIdsKey ? campaignIdsKey.split(",") : [];
  const pageId = process.env.META_PAGE_ID?.trim() || null;
  const monthAgo = new Date(tbilisiDayStart(requestNow()).getTime() - 30 * 86_400_000);
  const noCampaigns: { campaignId: string; name: string; status: string }[] = [];
  const [campaigns, active, latest, earliest, page] = await Promise.all([
    ids.length > 0
      ? prisma.campaign.findMany({ where: { campaignId: { in: ids } }, select: { campaignId: true, name: true, status: true } })
      : Promise.resolve(noCampaigns),
    pageId
      ? prisma.$queryRaw<{ n: number }[]>`
          SELECT count(*)::int AS n FROM campaign c
          WHERE c.status = 'ACTIVE'
            AND (c."manualOverride" IS TRUE
              OR (c."manualOverride" IS NULL AND EXISTS (
                SELECT 1 FROM ad a WHERE a."campaignId" = c."campaignId" AND split_part(a."postId", '_', 1) = ${pageId})))`
      : Promise.resolve(null),
    prisma.pageSnapshot.findFirst({
      where: pageId ? { pageId } : undefined,
      orderBy: { date: "desc" },
      select: { followersCount: true },
    }),
    prisma.pageSnapshot.findFirst({
      where: { ...(pageId ? { pageId } : {}), date: { gte: monthAgo } },
      orderBy: { date: "asc" },
      select: { followersCount: true },
    }),
    prisma.fbPage.findFirst({ where: pageId ? { pageId } : undefined, select: { followersCount: true } }),
  ]);
  const now = latest?.followersCount ?? page?.followersCount ?? null;
  return {
    campaignInfo: new Map(campaigns.map((c) => [c.campaignId, { name: c.name, status: c.status }])),
    activeTnluCampaigns: active ? (active[0]?.n ?? 0) : null,
    followers: {
      now,
      change30d: latest && earliest ? latest.followersCount - earliest.followersCount : null,
    },
  };
});

/** Ads section view model for a period. Serializable. */
export const loadAdsView = cache(async (periodKey: PeriodKey): Promise<AdsViewVM> => {
  const { getPeriod } = await import("./request");
  const [period, ads, fx, orders, starts, exclusions] = await Promise.all([
    getPeriod(periodKey),
    loadHomeAds(),
    loadFxBookSafe(),
    loadHomeOrders(),
    loadChatStarts(),
    loadExclusions(),
  ]);
  const top = summarizeAds(ads.rows, period.unclipped.day.adDays.current, fx.book, !ads.pageIdMissing)
    .campaigns.slice(0, 5)
    .map((c) => c.campaignId);
  const extras = await loadAdsExtras(top.join(","));
  return buildAdsView({
    period,
    ads,
    book: fx.book,
    orders,
    chatStarts: starts.starts,
    isTestConversation: isTestConversationFrom(exclusions),
    extras,
  });
});
