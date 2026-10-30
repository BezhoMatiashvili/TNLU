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
  lifetime_budget?: string;
  budget_remaining?: string;
  objective?: string;
  account_id?: string;
};

async function fetchCampaign(campaignId: string): Promise<CampaignSnapshot> {
  return graphRequest<CampaignSnapshot>(campaignId, {
    // Both budget kinds, so a lifetime-budget preview (and its audit row) shows what it replaces.
    params: { fields: "id,name,status,daily_budget,lifetime_budget,budget_remaining,objective,account_id" },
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
    await logSuccess({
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

/**
 * Same shape as updateCampaignBudget but for the other budget type — a
 * campaign is configured with either daily_budget or lifetime_budget, never
 * both, so this is a separate call rather than a flag on the one above.
 */
export async function updateCampaignLifetimeBudget(
  campaignId: string,
  adAccountId: string,
  lifetimeBudgetMinorUnits: number,
  opts: WriteOpts,
) {
  return writeCampaignField(
    campaignId,
    adAccountId,
    "update_lifetime_budget",
    { lifetime_budget: String(lifetimeBudgetMinorUnits) },
    opts,
  );
}

// --- Ad / creative duplication ------------------------------------------------
//
// The Marketing API has no "edit this creative's text" call — creatives are
// immutable once created. The real workflow (mirrored here from how it's done
// by hand in Ads Manager) is: read the source ad's creative, build a new
// object_story_spec that's identical except for the body copy (so the video
// or link attachment carries over untouched), POST it as a new creative, then
// POST a new Ad in the target ad set pointing at that new creative. The new
// ad is always created PAUSED, same reasoning as createCampaign.

/**
 * The success row of the audit log. It is written after Meta already applied the change, so a
 * failing insert must not turn the reply into an error: the caller would report "nothing
 * changed" for a campaign that is live and spending.
 */
async function logSuccess(entry: Parameters<typeof logWriteAction>[0]): Promise<void> {
  try {
    await logWriteAction(entry);
  } catch (err) {
    console.error("[meta/ads] write applied on Meta, but its audit-log row failed:", err instanceof Error ? err.message : err);
  }
}

/** A source ad this workflow can't copy — the caller's choice of ad, not a failure (HTTP 400). */
export class AdDuplicationError extends Error {}

type CallToAction = { type: string; value?: Record<string, unknown> };

type ObjectStorySpec = {
  page_id: string;
  video_data?: {
    video_id: string;
    image_url?: string;
    image_hash?: string;
    title?: string;
    message?: string;
    call_to_action?: CallToAction;
  };
  link_data?: {
    link: string;
    message?: string;
    name?: string;
    description?: string;
    picture?: string;
    call_to_action?: CallToAction;
  };
  [key: string]: unknown;
};

type AdCreativeSnapshot = {
  id: string;
  name?: string;
  account_id?: string;
  object_story_spec?: ObjectStorySpec;
  effective_object_story_id?: string;
  body?: string;
  title?: string;
};

type AdSnapshot = {
  id: string;
  name: string;
  status: string;
  adset_id: string;
  campaign_id: string;
  account_id?: string;
  creative?: { id: string };
};

async function fetchAd(adId: string): Promise<AdSnapshot> {
  return graphRequest<AdSnapshot>(adId, {
    params: { fields: "id,name,status,adset_id,campaign_id,account_id,creative{id}" },
  });
}

async function fetchAdCreative(creativeId: string): Promise<AdCreativeSnapshot> {
  return graphRequest<AdCreativeSnapshot>(creativeId, {
    // effective_object_story_id names the post an ad promotes when it has no object_story_spec.
    params: { fields: "id,name,account_id,object_story_spec,effective_object_story_id,body,title" },
  });
}

async function fetchAdSetAccount(adsetId: string): Promise<{ id: string; account_id?: string }> {
  return graphRequest(adsetId, { params: { fields: "id,account_id" } });
}

/**
 * Only the two shapes this business actually uses (a single video attachment,
 * or a single link attachment) are supported — anything else (e.g. an
 * asset_feed_spec-driven Advantage+ creative with multiple text variants) has
 * no single "the body text" to replace, so it fails loudly rather than
 * silently duplicating the wrong field or dropping the new copy on the floor.
 */
function cloneObjectStorySpecWithNewCopy(spec: ObjectStorySpec | undefined, bodyText: string): ObjectStorySpec {
  if (!spec) {
    throw new AdDuplicationError(
      "Source ad's creative has no object_story_spec — it promotes an existing post, so there is no copy to " +
        "swap. Pick an ad whose creative was made in Ads Manager (inspect_ad shows object_story_spec for those).",
    );
  }
  const cloned = structuredClone(spec);
  if (cloned.video_data) {
    cloned.video_data.message = bodyText;
    // Meta returns image_url as a signed, expiring CDN read link — it is not
    // documented or reliable as creative *input*. image_hash is the durable,
    // account-scoped image-library reference and is what's meant to be
    // resubmitted, so prefer it and drop image_url when both come back.
    if (cloned.video_data.image_hash) {
      delete cloned.video_data.image_url;
    }
  } else if (cloned.link_data) {
    cloned.link_data.message = bodyText;
  } else {
    throw new AdDuplicationError(
      "Source creative's object_story_spec has neither video_data nor link_data — don't know which " +
        "field holds the ad copy for this creative type, refusing to guess.",
    );
  }
  return cloned;
}

/**
 * Live read, no scope/write-gate — this only ever reads Meta, it can't mutate
 * anything. Not a local-DB read (unlike the rest of this app's reads) because
 * the synced Ad/Campaign tables only keep creativeId/postId, never the full
 * object_story_spec (video id, link, body copy) needed to plan a duplication.
 */
export async function inspectAd(adId: string): Promise<{ ad: AdSnapshot; creative: AdCreativeSnapshot | null }> {
  const ad = await fetchAd(adId);
  const creative = ad.creative?.id ? await fetchAdCreative(ad.creative.id) : null;
  return { ad, creative };
}

export type DuplicateAdParams = {
  adAccountId: string;
  sourceAdId: string;
  name: string;
  bodyText: string;
  /** Defaults to the source ad's own ad set — pass to duplicate into a different one. */
  adsetId?: string;
};

/**
 * This is the capability the old MCP was missing: attaching a video/link
 * creative and its copy to a *new* ad, not just an empty campaign container.
 * confirm:false only reads (source ad + creative, and the target ad set if
 * different from the source's) and previews the two payloads that would be
 * POSTed — no creative or ad is created on Meta, so there is nothing to log
 * as dryRun besides the preview itself.
 */
export async function duplicateAd(params: DuplicateAdParams, opts: WriteOpts): Promise<WriteResult> {
  await guardScopeOrLog(params.adAccountId, "duplicate_ad", params.sourceAdId, params, opts.actor);

  const sourceAd = await fetchAd(params.sourceAdId);
  try {
    assertCampaignInScope(sourceAd.account_id);
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    await logWriteAction({
      actor: opts.actor,
      actionType: "duplicate_ad",
      targetType: "ad",
      targetId: params.sourceAdId,
      adAccountId: params.adAccountId,
      requestedPayload: params,
      status: "error",
      dryRun: true,
      confirmed: false,
      errorMessage,
    });
    throw err;
  }

  if (!sourceAd.creative?.id) {
    throw new AdDuplicationError(`Ad ${params.sourceAdId} has no creative attached — nothing to duplicate.`);
  }
  const sourceCreative = await fetchAdCreative(sourceAd.creative.id);

  const targetAdsetId = params.adsetId ?? sourceAd.adset_id;
  if (params.adsetId && params.adsetId !== sourceAd.adset_id) {
    const targetAdset = await fetchAdSetAccount(targetAdsetId);
    try {
      assertCampaignInScope(targetAdset.account_id);
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      await logWriteAction({
        actor: opts.actor,
        actionType: "duplicate_ad",
        targetType: "ad",
        targetId: params.sourceAdId,
        adAccountId: params.adAccountId,
        requestedPayload: params,
        previousValue: { sourceAd, sourceCreative },
        status: "error",
        dryRun: true,
        confirmed: false,
        errorMessage,
      });
      throw err;
    }
  }

  const newObjectStorySpec = cloneObjectStorySpecWithNewCopy(sourceCreative.object_story_spec, params.bodyText);
  const creativePayload = { name: `${params.name} — creative`, object_story_spec: JSON.stringify(newObjectStorySpec) };
  const adPayload = { name: params.name, adset_id: targetAdsetId, status: "PAUSED" };

  if (!opts.confirm) {
    await logWriteAction({
      actor: opts.actor,
      actionType: "duplicate_ad",
      targetType: "ad",
      targetId: params.sourceAdId,
      adAccountId: params.adAccountId,
      requestedPayload: params,
      previousValue: { sourceAd, sourceCreative },
      status: "preview",
      dryRun: true,
      confirmed: false,
    });
    return {
      status: "preview",
      before: { sourceAd, sourceCreative },
      after: { creativePayload, adPayload: { ...adPayload, objectStorySpecPreview: newObjectStorySpec } },
    };
  }

  await assertWritesEnabled();

  // Declared outside the try so a failure between the two POSTs (creative
  // created, ad creation rejected) still names the orphaned creative in the
  // error log instead of leaving it in the account with no audit trail.
  let creativeResponse: { id: string } | undefined;
  try {
    creativeResponse = await graphRequest<{ id: string }>(`${params.adAccountId}/adcreatives`, {
      method: "POST",
      params: creativePayload,
    });
    const adResponse = await graphRequest<{ id: string }>(`${params.adAccountId}/ads`, {
      method: "POST",
      params: { ...adPayload, creative: JSON.stringify({ creative_id: creativeResponse.id }) },
    });
    const metaResponse = { creative: creativeResponse, ad: adResponse };
    await logSuccess({
      actor: opts.actor,
      actionType: "duplicate_ad",
      targetType: "ad",
      targetId: adResponse.id,
      adAccountId: params.adAccountId,
      requestedPayload: params,
      previousValue: { sourceAd, sourceCreative },
      newValue: { creativePayload, adPayload },
      metaResponse,
      status: "success",
      dryRun: false,
      confirmed: true,
    });
    return { status: "success", before: { sourceAd, sourceCreative }, after: metaResponse, metaResponse };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    await logWriteAction({
      actor: opts.actor,
      actionType: "duplicate_ad",
      targetType: "ad",
      targetId: params.sourceAdId,
      adAccountId: params.adAccountId,
      requestedPayload: params,
      previousValue: { sourceAd, sourceCreative },
      metaResponse: creativeResponse ? { creative: creativeResponse, orphaned: true } : undefined,
      status: "error",
      dryRun: false,
      confirmed: true,
      errorMessage: creativeResponse
        ? `${errorMessage} (creative ${creativeResponse.id} was created on Meta before the ad creation failed — orphaned, needs manual cleanup)`
        : errorMessage,
    });
    // Tell the caller too, or a retry leaves a second orphaned creative behind.
    if (creativeResponse && err instanceof Error) {
      err.message =
        `${err.message} (creative ${creativeResponse.id} was already created and is now unused — ` +
        "delete it in Ads Manager before retrying)";
    }
    throw err;
  }
}

/**
 * Shared preview/confirm/log skeleton for a single ad's status — mirrors
 * writeCampaignField but for an Ad object directly (not its campaign or ad
 * set), so other ads sharing that budget are untouched.
 */
async function writeAdStatus(
  adId: string,
  adAccountId: string,
  actionType: string,
  status: "PAUSED" | "ACTIVE",
  opts: WriteOpts,
): Promise<WriteResult> {
  await guardScopeOrLog(adAccountId, actionType, adId, { adId, adAccountId }, opts.actor);

  const before = await fetchAd(adId);
  try {
    assertCampaignInScope(before.account_id);
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    await logWriteAction({
      actor: opts.actor,
      actionType,
      targetType: "ad",
      targetId: adId,
      adAccountId,
      requestedPayload: { adId, adAccountId },
      previousValue: before,
      status: "error",
      dryRun: true,
      confirmed: false,
      errorMessage,
    });
    throw err;
  }

  const payload = { status };

  if (!opts.confirm) {
    await logWriteAction({
      actor: opts.actor,
      actionType,
      targetType: "ad",
      targetId: adId,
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
    const metaResponse = await graphRequest(adId, { method: "POST", params: payload });
    await logSuccess({
      actor: opts.actor,
      actionType,
      targetType: "ad",
      targetId: adId,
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
      targetType: "ad",
      targetId: adId,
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

/**
 * Pauses one ad directly (not its campaign or ad set) — the natural
 * companion to duplicate_ad: after a fresh ad takes over a slot in an ad
 * set, the stale one it replaced needs to stop delivering without pausing
 * everything else sharing that budget.
 */
export async function pauseAd(adId: string, adAccountId: string, opts: WriteOpts): Promise<WriteResult> {
  return writeAdStatus(adId, adAccountId, "pause_ad", "PAUSED", opts);
}

/**
 * Activates one ad directly. duplicate_ad always creates its new ad PAUSED
 * (same reasoning as createCampaign) — when the ad set and campaign around
 * it are already live, this is the one remaining step to actually have it
 * start delivering. Same real-spend caveat as resumeCampaign: no way to make
 * this a no-op once the surrounding budget is funded.
 */
export async function resumeAd(adId: string, adAccountId: string, opts: WriteOpts): Promise<WriteResult> {
  return writeAdStatus(adId, adAccountId, "resume_ad", "ACTIVE", opts);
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
    await logSuccess({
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
