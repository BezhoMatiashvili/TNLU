import { graphRequest } from "@/lib/meta/client";
import { assertCampaignInScope, assertWritableAdAccount } from "@/lib/meta/scopeGuard";
import { assertWritesEnabled, logWriteAction } from "@/lib/meta/writeGate";

export type WriteOpts = { confirm: boolean; actor: string };

export type WriteResult = {
  status: "preview" | "success" | "error";
  before?: unknown;
  after?: unknown;
  metaResponse?: unknown;
};

type CampaignSnapshot = {
  id: string;
  name: string;
  status: string;
  daily_budget?: string;
  objective?: string;
  account_id?: string;
};

async function fetchCampaign(campaignId: string): Promise<CampaignSnapshot> {
  return graphRequest<CampaignSnapshot>(campaignId, {
    params: { fields: "id,name,status,daily_budget,objective,account_id" },
  });
}

/**
 * The scope guard rejects before any other logic runs, but a rejection must
 * still be logged as ours (not silently thrown away) — this is what makes it
 * an enforcement point instead of just an early return.
 */
async function guardScopeOrLog(
  adAccountId: string,
  actionType: string,
  targetId: string,
  payload: unknown,
  actor: string,
): Promise<void> {
  try {
    assertWritableAdAccount(adAccountId);
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    await logWriteAction({
      actor,
      actionType,
      targetType: "campaign",
      targetId,
      adAccountId,
      requestedPayload: payload,
      status: "error",
      dryRun: true,
      confirmed: false,
      errorMessage,
    });
    throw err;
  }
}

/**
 * Shared preview/confirm/log skeleton for every campaign-status-style write.
 * `confirm:false` never calls assertWritesEnabled and never issues the Meta
 * POST — it only fetches current state so the preview reflects real data.
 * `confirm:true` requires both kill-switches on, then performs exactly one
 * POST and logs the outcome (success or error) either way.
 */
async function writeCampaignField(
  campaignId: string,
  adAccountId: string,
  actionType: string,
  payload: Record<string, string>,
  opts: WriteOpts,
): Promise<WriteResult> {
  await guardScopeOrLog(adAccountId, actionType, campaignId, payload, opts.actor);
  const before = await fetchCampaign(campaignId);

  try {
    assertCampaignInScope(before.account_id);
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    await logWriteAction({
      actor: opts.actor,
      actionType,
      targetType: "campaign",
      targetId: campaignId,
      adAccountId,
      requestedPayload: payload,
      previousValue: before,
      status: "error",
      dryRun: true,
      confirmed: false,
      errorMessage,
    });
    throw err;
  }

  if (!opts.confirm) {
    await logWriteAction({
      actor: opts.actor,
      actionType,
      targetType: "campaign",
      targetId: campaignId,
      adAccountId,
      requestedPayload: payload,
      previousValue: before,
      status: "preview",
      dryRun: true,
      confirmed: false,
    });
    return { status: "preview", before };
  }

  await assertWritesEnabled();

  try {
    const metaResponse = await graphRequest(campaignId, { method: "POST", params: payload });
    await logWriteAction({
      actor: opts.actor,
      actionType,
      targetType: "campaign",
      targetId: campaignId,
      adAccountId,
      requestedPayload: payload,
      previousValue: before,
      newValue: payload,
      metaResponse,
      status: "success",
      dryRun: false,
      confirmed: true,
    });
    return { status: "success", before, after: payload, metaResponse };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    await logWriteAction({
      actor: opts.actor,
      actionType,
      targetType: "campaign",
      targetId: campaignId,
      adAccountId,
      requestedPayload: payload,
      previousValue: before,
      status: "error",
      dryRun: false,
      confirmed: true,
      errorMessage,
    });
    throw err;
  }
}

export async function pauseCampaign(campaignId: string, adAccountId: string, opts: WriteOpts) {
  return writeCampaignField(campaignId, adAccountId, "pause_campaign", { status: "PAUSED" }, opts);
}

/**
 * Resuming sets a campaign live — if it has an active ad set with a funded
 * budget, delivery (and spend) can begin within seconds. Never call this with
 * confirm:true without the account owner's explicit go-ahead for that specific
 * campaign; there is no way to make "going live" a no-op.
 */
export async function resumeCampaign(campaignId: string, adAccountId: string, opts: WriteOpts) {
  return writeCampaignField(campaignId, adAccountId, "resume_campaign", { status: "ACTIVE" }, opts);
}

export async function updateCampaignBudget(
  campaignId: string,
  adAccountId: string,
  dailyBudgetMinorUnits: number,
  opts: WriteOpts,
) {
  return writeCampaignField(
    campaignId,
    adAccountId,
    "update_budget",
    { daily_budget: String(dailyBudgetMinorUnits) },
    opts,
  );
}

export type CreateCampaignParams = {
  adAccountId: string;
  name: string;
  objective: string;
  /**
   * Required, never defaulted — Meta rejects the wrong value as a policy
   * violation (not a retryable error), and it must be the account owner's own
   * call. Pass [] for "None" once confirmed appropriate for this business.
   */
  specialAdCategories: string[];
};

/**
 * New campaigns are always created PAUSED — this write-service intentionally
 * offers no "create and go live in one call" path. Use resumeCampaign as a
 * separate, explicit, individually-confirmed step to launch one.
 */
export async function createCampaign(params: CreateCampaignParams, opts: WriteOpts): Promise<WriteResult> {
  const payload = {
    name: params.name,
    objective: params.objective,
    status: "PAUSED",
    special_ad_categories: JSON.stringify(params.specialAdCategories),
  };

  await guardScopeOrLog(params.adAccountId, "create_campaign", "(not yet created)", payload, opts.actor);

  if (!opts.confirm) {
    await logWriteAction({
      actor: opts.actor,
      actionType: "create_campaign",
      targetType: "campaign",
      targetId: "(not yet created)",
      adAccountId: params.adAccountId,
      requestedPayload: payload,
      status: "preview",
      dryRun: true,
      confirmed: false,
    });
    return { status: "preview", after: payload };
  }

  await assertWritesEnabled();

  try {
    const metaResponse = await graphRequest<{ id: string }>(`${params.adAccountId}/campaigns`, {
      method: "POST",
      params: payload,
    });
    await logWriteAction({
      actor: opts.actor,
      actionType: "create_campaign",
      targetType: "campaign",
      targetId: metaResponse.id,
      adAccountId: params.adAccountId,
      requestedPayload: payload,
      newValue: payload,
      metaResponse,
      status: "success",
      dryRun: false,
      confirmed: true,
    });
    return { status: "success", after: payload, metaResponse };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    await logWriteAction({
      actor: opts.actor,
      actionType: "create_campaign",
      targetType: "campaign",
      targetId: "(not created)",
      adAccountId: params.adAccountId,
      requestedPayload: payload,
      status: "error",
      dryRun: false,
      confirmed: true,
      errorMessage,
    });
    throw err;
  }
}
