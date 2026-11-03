import { prisma } from "@/lib/db";
import { currentAndPriorWindow } from "./dateRange";

export type Delta = { value: string; direction: "up" | "down" | "flat" };

/** Percent change from `prior` to `current`, or null when there's nothing to compare (both zero). */
export function computeDelta(current: number, prior: number): Delta | null {
  if (prior === 0) {
    if (current === 0) return null;
    return { value: "new", direction: "up" };
  }
  const change = (current - prior) / prior;
  if (Math.abs(change) < 0.005) {
    return { value: "0%", direction: "flat" };
  }
  return {
    value: `${Math.abs(change * 100).toFixed(0)}%`,
    direction: change > 0 ? "up" : "down",
  };
}

export type WindowMetric = { current: number; prior: number; delta: Delta | null };

/** Ad spend (from AdInsightDaily) over the trailing `days`, vs. the equal-length prior window. */
export async function getSpendMetrics(days: number): Promise<WindowMetric> {
  const { current, prior } = currentAndPriorWindow(days);
  const [currentAgg, priorAgg] = await Promise.all([
    prisma.adInsightDaily.aggregate({
      where: { date: { gte: current.gte, lt: current.lt } },
      _sum: { spend: true },
    }),
    prisma.adInsightDaily.aggregate({
      where: { date: { gte: prior.gte, lt: prior.lt } },
      _sum: { spend: true },
    }),
  ]);
  const currentSpend = Number(currentAgg._sum.spend ?? 0);
  const priorSpend = Number(priorAgg._sum.spend ?? 0);
  return { current: currentSpend, prior: priorSpend, delta: computeDelta(currentSpend, priorSpend) };
}

/** Count of Lead rows (real synced form submissions) created in the trailing `days`. */
export async function getLeadMetrics(days: number): Promise<WindowMetric> {
  const { current, prior } = currentAndPriorWindow(days);
  const [currentCount, priorCount] = await Promise.all([
    prisma.lead.count({ where: { createdTime: { gte: current.gte, lt: current.lt } } }),
    prisma.lead.count({ where: { createdTime: { gte: prior.gte, lt: prior.lt } } }),
  ]);
  return { current: currentCount, prior: priorCount, delta: computeDelta(currentCount, priorCount) };
}

/** Message volume (all senders) in the trailing `days`, vs. the equal-length prior window. */
export async function getConversationMetrics(days: number): Promise<WindowMetric> {
  const { current, prior } = currentAndPriorWindow(days);
  const [currentCount, priorCount] = await Promise.all([
    prisma.message.count({ where: { createdTime: { gte: current.gte, lt: current.lt } } }),
    prisma.message.count({ where: { createdTime: { gte: prior.gte, lt: prior.lt } } }),
  ]);
  return { current: currentCount, prior: priorCount, delta: computeDelta(currentCount, priorCount) };
}

/**
 * Cost per lead from two already-fetched window metrics (spend / real lead count).
 * Guards against divide-by-zero — returns null (render as "—") when either side is zero.
 */
export type CostPerLeadMetric = { current: number | null; prior: number | null; delta: Delta | null };

export function costPerLeadFrom(spend: WindowMetric, leads: WindowMetric): CostPerLeadMetric {
  const currentCpl = leads.current > 0 ? spend.current / leads.current : null;
  const priorCpl = leads.prior > 0 ? spend.prior / leads.prior : null;
  const delta = currentCpl != null && priorCpl != null ? computeDelta(currentCpl, priorCpl) : null;
  return { current: currentCpl, prior: priorCpl, delta };
}

export type CampaignScopeInput = {
  manualOverride: boolean | null;
  autoMatched: boolean;
  adAccount: { isDedicatedTnlu: boolean };
};

/**
 * Effective campaign scope = COALESCE(manualOverride, autoMatched OR adAccount.isDedicatedTnlu).
 * Single source of truth for this predicate — see the schema comment on Campaign for why it must
 * always be computed in queries and never stored/cached as a flag.
 */
export function isCampaignInScope(campaign: CampaignScopeInput): boolean {
  return campaign.manualOverride ?? (campaign.autoMatched || campaign.adAccount.isDedicatedTnlu);
}

/** Count of campaigns that are both Meta-status ACTIVE and in TNLU scope. */
export async function getActiveCampaignCount(): Promise<number> {
  const campaigns = await prisma.campaign.findMany({
    where: { status: "ACTIVE" },
    select: {
      manualOverride: true,
      autoMatched: true,
      adAccount: { select: { isDedicatedTnlu: true } },
    },
  });
  return campaigns.filter(isCampaignInScope).length;
}

export type CampaignRollup = {
  campaignId: string;
  spend: number;
  impressions: number;
  clicks: number;
  leads: number;
  ctr: number | null;
  costPerLead: number | null;
};

/**
 * Per-campaign spend/impressions/clicks/leads rollup from AdInsightDaily over the trailing
 * `days`, or the campaign's entire synced history when `days` is `"all"` — needed because a
 * campaign can stop delivering for months (all real spend then sits outside every fixed-day
 * window) while still holding real historical spend worth showing.
 */
export async function getCampaignRollup(days: number | "all"): Promise<Map<string, CampaignRollup>> {
  const where = days === "all" ? {} : (() => {
    const { current } = currentAndPriorWindow(days);
    return { date: { gte: current.gte, lt: current.lt } };
  })();
  const rows = await prisma.adInsightDaily.groupBy({
    by: ["campaignId"],
    where,
    _sum: { spend: true, impressions: true, clicks: true, leadsCount: true },
  });

  const rollup = new Map<string, CampaignRollup>();
  for (const r of rows) {
    const spend = Number(r._sum.spend ?? 0);
    const impressions = r._sum.impressions ?? 0;
    const clicks = r._sum.clicks ?? 0;
    const leads = r._sum.leadsCount ?? 0;
    rollup.set(r.campaignId, {
      campaignId: r.campaignId,
      spend,
      impressions,
      clicks,
      leads,
      ctr: impressions > 0 ? clicks / impressions : null,
      costPerLead: leads > 0 ? spend / leads : null,
    });
  }
  return rollup;
}

export type ThreadMessage = { senderType: string; createdTime: Date };

/**
 * Minutes between a conversation's first customer message and the first staff/bot reply
 * after it, or null if there's no customer message yet or no reply has been sent.
 */
export function firstResponseMinutes(messages: ThreadMessage[]): number | null {
  const firstCustomer = messages.find((m) => m.senderType === "customer");
  if (!firstCustomer) return null;
  const reply = messages.find(
    (m) =>
      m.createdTime > firstCustomer.createdTime &&
      (m.senderType === "page_human" || m.senderType === "page_bot"),
  );
  if (!reply) return null;
  return (reply.createdTime.getTime() - firstCustomer.createdTime.getTime()) / 60_000;
}

export type SyncTypeStatus = {
  syncType: string;
  status: string;
  startedAt: Date;
  finishedAt: Date | null;
  recordsSynced: number;
  errorMessage: string | null;
};

/** The Meta syncs run by runAllSyncs. */
export const META_SYNC_TYPES = ["page", "ads", "leads", "conversations", "comments"];
/**
 * The sync types the Settings page and the freshness banner track; "westore" runs on its own
 * scheduler (lib/westore/scheduler.ts). "chat_labels" (lib/chatLabels/scheduler.ts) is left out on
 * purpose: it is off on most servers and paused until its calibration, and the banner would show
 * that as stale data. Its runs are visible through the MCP get_sync_status tool.
 */
export const SYNC_TYPES = [...META_SYNC_TYPES, "westore"];

/** Latest SyncRun per sync type (page/ads/leads/conversations), null where a type has never run. */
export async function getSyncStatusByType(): Promise<(SyncTypeStatus | null)[]> {
  return Promise.all(
    SYNC_TYPES.map((syncType) =>
      prisma.syncRun.findFirst({
        where: { syncType },
        orderBy: { startedAt: "desc" },
        select: {
          syncType: true,
          status: true,
          startedAt: true,
          finishedAt: true,
          recordsSynced: true,
          errorMessage: true,
        },
      }),
    ),
  );
}

/**
 * The real earliest date with ad-spend data. AdInsightDaily is UPSERTed on a rolling ~30-day
 * window by default syncs, but `sync:backfill-history` pulls full history and rows are never
 * deleted — so the true available window is whatever this returns, not a hardcoded constant.
 */
export async function getAdInsightCoverage(): Promise<{ minDate: Date | null }> {
  const result = await prisma.adInsightDaily.aggregate({ _min: { date: true } });
  return { minDate: result._min.date };
}
