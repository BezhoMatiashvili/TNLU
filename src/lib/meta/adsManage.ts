import { prisma } from "@/lib/db";
import { describeError, getPageAccessToken, graphErrorKind, graphRequest, requireEnv, wasNeverSent } from "@/lib/meta/client";
import type { WriteOpts, WriteResult } from "@/lib/meta/ads";
import { assertCampaignInScope, assertWritableAdAccount } from "@/lib/meta/scopeGuard";
import { assertWritesEnabled, logWriteAction } from "@/lib/meta/writeGate";
import { fetchPublicBytes } from "@/lib/http/publicFetch";

/**
 * Building and editing TNLU's Messenger ad campaigns end to end, for the owner to run by chat:
 * campaigns with or without a campaign budget, Messenger ad sets with their audience, ads made
 * from a Page video with their Messenger greeting and question buttons, new text on a running ad,
 * copies of a whole campaign, status, rename and archive, plus the live reads needed to do it well.
 *
 * Every write keeps the skeleton of lib/meta/ads.ts:
 *   1. Scope. The object must be in the dedicated ad account. The account is shared with other
 *      businesses, so it must also be TNLU's: its campaign is marked TNLU's, or every ad in it runs
 *      for TNLU's Page.
 *   2. Preview (confirm:false). It reads the live state and asks Meta to VALIDATE the exact payload
 *      (execution_options validate_only): Meta checks it and creates or changes nothing. So a preview
 *      proves Meta will accept the write. Exception: the /copies edge ignores validate_only (proven
 *      2026-10-31, it created a real campaign), so copy previews never POST.
 *   3. Apply (confirm:true). Both kill-switches must be on (assertWritesEnabled). Exactly one POST
 *      per object, never retried, except after Meta's own "1 call per 30 s" rejection, which means
 *      nothing was applied. Every outcome is logged in write_action_log.
 *   4. New campaigns, ad sets and ads are always created PAUSED. Going live is a separate resume.
 *
 * Meta facts this file relies on, checked against the live account on 2026-10-31:
 *   - A campaign without a campaign budget must say is_adset_budget_sharing_enabled (error 4834011).
 *   - The facebook "video_feeds" position is deprecated. facebook-only = publisher_platforms only.
 *   - A creative may not carry standard_enhancements any more (3858504). That is why Meta's own
 *     ad and ad-set copy fails for the live solar ad, and why ads are rebuilt here instead.
 *   - POST /act_x/ads accepts the creative inline and validates all of it with validate_only.
 *   - Ad-set edits are limited to 1 call per 30 s (613 / 4841018).
 */

export type Level = "campaign" | "adset" | "ad";

const ACTOR_FALLBACK = "mcp";

/**
 * Numbers that must never reach a customer again: dead lines, the website's old number, and
 * 592221682, which a 10/31 note wrongly recorded as TNLU's (the owner confirmed 592 221 684 on
 * 10/30 and again on 11/03).
 */
const STALE_PHONES = ["574140121", "574377220", "555549988", "592221682"];
export const CURRENT_PHONE = "592221684";

/** Ads Manager's own Messenger destination link for click-to-Messenger creatives. */
const MESSENGER_LINK = "https://fb.com/messenger_doc/";

function dedicatedAccount(): string {
  return requireEnv("META_DEDICATED_AD_ACCOUNT_ID");
}

function tnluPage(): string {
  return requireEnv("META_PAGE_ID");
}

/** A request Meta refused, with Meta's own explanation for the owner (error_user_title/msg). */
export class MetaRefusal extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly subcode?: number,
  ) {
    super(message);
    this.name = "MetaRefusal";
  }
}

/** The owner asked for something this tool deliberately won't do (bad input, wrong business…). */
export class AdsManageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdsManageError";
  }
}

type ParamValue = string | number | boolean | object | null | undefined;

function encodeParams(params: Record<string, ParamValue>): URLSearchParams {
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    body.set(key, typeof value === "object" ? JSON.stringify(value) : String(value));
  }
  return body;
}

const RATE_LIMIT_WAIT_MS = 31_000;

/**
 * A Graph write normally answers in seconds. Without a limit a hung request held the MCP call
 * until the bridge's 230 s cut-off, with no idea whether the change landed.
 */
const META_POST_TIMEOUT_MS = 90_000;

const CHECK_BEFORE_RETRY = "check get_delivery_status or inspect_campaign before calling again.";

/** Meta did not answer a write in time: it may or may not have been applied. */
export class MetaTimeout extends Error {
  constructor(path: string, mode: "validate" | "apply", message?: string) {
    super(
      message ??
        (mode === "validate"
          ? `Meta did not answer the check of ${path} within ${META_POST_TIMEOUT_MS / 1000} s. Nothing was changed; try again.`
          : `Meta did not answer ${path} within ${META_POST_TIMEOUT_MS / 1000} s. The change may or may not have been applied: ` +
            CHECK_BEFORE_RETRY),
    );
    this.name = "MetaTimeout";
  }
}

/**
 * Meta's answer to a write never fully arrived: the connection dropped after the request left, or
 * the reply was a 5xx page or cut off. Like a timeout, a write Meta applied can't be told from one it
 * never saw, so a MetaTimeout on purpose: set_ads_status re-reads the live status for both, and
 * nobody reads it as "Meta refused" and creates the same campaign or ad again.
 */
export class MetaOutcomeUnknown extends MetaTimeout {
  constructor(path: string, mode: "validate" | "apply", what: string) {
    super(
      path,
      mode,
      mode === "validate"
        ? `Meta's check of ${path} got no proper answer (${what}). Nothing was changed; try again.`
        : `Meta's answer to ${path} never fully arrived (${what}). The change may or may not have been applied: ${CHECK_BEFORE_RETRY}`,
    );
    this.name = "MetaOutcomeUnknown";
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type GraphErrorReply = {
  message?: string;
  code?: number;
  error_subcode?: number;
  error_user_title?: string;
  error_user_msg?: string;
};

/** How one POST attempt ended, before anything is concluded from it (exported for tests). */
export type PostAttempt =
  /** fetch() itself threw: no response at all. */
  | { kind: "threw"; error: unknown }
  /** Meta's status line arrived, then the body broke off or ran into the deadline. */
  | { kind: "body_failed"; status: number; error: unknown }
  | { kind: "answered"; status: number; ok: boolean; text: string };

export type PostOutcome<T> = { kind: "ok"; json: T } | { kind: "rate_limited" } | { kind: "failed"; error: Error };

function isTimeoutError(err: unknown): boolean {
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
}

/**
 * What a POST attempt means (exported for tests). Pure. Only Graph's own JSON error is a refusal;
 * an attempt that got no complete answer is "outcome unknown" when applying, except a connection
 * that provably never came up (the request never left). Graph codes 1 and 2 stay refusals, as in
 * client.ts: Meta answered, and those answers mean nothing was applied.
 */
export function postOutcome<T>(path: string, mode: "validate" | "apply", attempt: PostAttempt, firstTry: boolean): PostOutcome<T> {
  const failed = (error: Error): PostOutcome<T> => ({ kind: "failed", error });
  if (attempt.kind === "threw") {
    if (isTimeoutError(attempt.error)) return failed(new MetaTimeout(path, mode));
    if (wasNeverSent(attempt.error)) {
      return failed(new Error(`Could not reach Meta for ${path} (${describeError(attempt.error)}): the request never left this server, so nothing was changed. Try again.`));
    }
    return failed(new MetaOutcomeUnknown(path, mode, `the connection failed: ${describeError(attempt.error)}`));
  }
  if (attempt.kind === "body_failed") {
    if (isTimeoutError(attempt.error)) return failed(new MetaTimeout(path, mode));
    return failed(new MetaOutcomeUnknown(path, mode, `HTTP ${attempt.status}, then the reply broke off: ${describeError(attempt.error)}`));
  }

  type GraphReply = Record<string, unknown> & { error?: GraphErrorReply };
  let json: GraphReply | null = null;
  try {
    const parsed: unknown = JSON.parse(attempt.text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) json = parsed as GraphReply;
  } catch {
    json = null;
  }
  if (attempt.ok && json && !json.error) return { kind: "ok", json: json as T };

  const error = json?.error;
  if (!error) {
    // No Graph JSON at all: a 5xx page from something in front of Meta, or a 2xx cut short. The
    // write may well have been applied (a cut-off 200 most of all); only a 4xx page says it wasn't.
    if (attempt.ok || attempt.status >= 500) {
      return failed(new MetaOutcomeUnknown(path, mode, `HTTP ${attempt.status} without Meta's JSON answer`));
    }
    return failed(new MetaRefusal(`Meta refused this ${mode === "validate" ? "check (nothing was changed)" : "change"}: HTTP ${attempt.status}`));
  }
  const rateLimited = error.code === 613 || error.code === 17 || error.code === 80004;
  if (rateLimited && firstTry) return { kind: "rate_limited" };
  const explained = [error.error_user_title, error.error_user_msg].filter(Boolean).join(": ");
  const raw = error.message ?? `HTTP ${attempt.status}`;
  return failed(
    new MetaRefusal(
      `Meta refused this ${mode === "validate" ? "check (nothing was changed)" : "change"}: ${explained || raw}` +
        (explained ? ` [${raw}, code ${error.code}/${error.error_subcode}]` : ""),
      error.code,
      error.error_subcode,
    ),
  );
}

/** One POST on the wire. The timeout covers the body too, which is where a half-dead connection stalls. */
async function sendPost(url: string, body: URLSearchParams): Promise<PostAttempt> {
  let response: Response;
  try {
    response = await fetch(url, { method: "POST", body, signal: AbortSignal.timeout(META_POST_TIMEOUT_MS) });
  } catch (error) {
    return { kind: "threw", error };
  }
  try {
    return { kind: "answered", status: response.status, ok: response.ok, text: await response.text() };
  } catch (error) {
    return { kind: "body_failed", status: response.status, error };
  }
}

/**
 * One Graph POST. mode "validate" adds execution_options validate_only, so Meta only checks it.
 * Never retried on its own: a create that timed out may still have been applied. The one retry is
 * after Meta's "too many calls" refusal (code 613/17/80004), which means it did nothing.
 */
async function metaPost<T>(path: string, params: Record<string, ParamValue>, mode: "validate" | "apply"): Promise<T> {
  const token = requireEnv("META_SYSTEM_USER_TOKEN");
  const version = requireEnv("META_GRAPH_API_VERSION");
  for (let attempt = 0; ; attempt++) {
    const body = encodeParams(params);
    if (mode === "validate") body.set("execution_options", JSON.stringify(["validate_only"]));
    body.set("access_token", token);
    const sent = await sendPost(`https://graph.facebook.com/${version}/${path.replace(/^\/+/, "")}`, body);
    const outcome = postOutcome<T>(path, mode, sent, attempt === 0);
    if (outcome.kind === "ok") return outcome.json;
    if (outcome.kind === "rate_limited") {
      await sleep(RATE_LIMIT_WAIT_MS);
      continue;
    }
    throw outcome.error;
  }
}

/** Refuses ad text that still carries a dead or wrong TNLU phone number. */
export function assertNoStalePhone(texts: (string | undefined)[]): void {
  for (const text of texts) {
    if (!text) continue;
    const digits = text.replace(/\D/g, "");
    const stale = STALE_PHONES.find((phone) => digits.includes(phone));
    if (stale) {
      throw new AdsManageError(
        `This text contains ${stale}, which is not TNLU's number any more. TNLU's only number is ${CURRENT_PHONE}. ` +
          "Fix the text and call again. Nothing was sent to Meta.",
      );
    }
  }
}

// --- Scope ------------------------------------------------------------------------------------

type ObjectSnapshot = {
  id: string;
  name: string;
  status: string;
  effective_status?: string;
  account_id?: string;
  campaign_id?: string;
  adset_id?: string;
};

const SNAPSHOT_FIELDS: Record<Level, string> = {
  campaign: "id,name,status,effective_status,account_id,objective,daily_budget,lifetime_budget",
  adset: "id,name,status,effective_status,account_id,campaign_id,daily_budget,lifetime_budget,end_time",
  ad: "id,name,status,effective_status,account_id,campaign_id,adset_id",
};

async function readSnapshot(level: Level, id: string): Promise<ObjectSnapshot> {
  return graphRequest<ObjectSnapshot>(id, { params: { fields: SNAPSHOT_FIELDS[level] } });
}

async function logScopeRefusal(actionType: string, level: string, targetId: string, payload: unknown, actor: string, err: unknown) {
  await logWriteAction({
    actor,
    actionType,
    targetType: level,
    targetId,
    adAccountId: dedicatedAccount(),
    requestedPayload: payload,
    status: "error",
    dryRun: true,
    confirmed: false,
    errorMessage: err instanceof Error ? err.message : String(err),
  }).catch(() => undefined);
}

/**
 * TNLU's or another business's? The campaign's manualOverride (owner's call, /settings) decides
 * first; otherwise every ad in it must run for TNLU's Page. An empty campaign counts as TNLU's
 * only when it is not marked otherwise: it was made from here or by the owner.
 */
async function assertTnluCampaign(campaignId: string): Promise<void> {
  const row = await prisma.campaign.findUnique({ where: { campaignId }, select: { manualOverride: true, name: true } });
  if (row?.manualOverride === true) return;
  if (row?.manualOverride === false) {
    throw new AdsManageError(
      `Campaign ${campaignId} (${row.name}) is marked as another business's campaign in the shared ad account, so it is never changed from here.`,
    );
  }
  const ads = await graphRequest<{ data: { id: string; creative?: { effective_object_story_id?: string } }[] }>(
    `${campaignId}/ads`,
    { params: { fields: "id,creative{effective_object_story_id}", limit: 200 } },
  );
  const foreign = ads.data.filter((ad) => {
    const story = ad.creative?.effective_object_story_id;
    return story && story.split("_")[0] !== tnluPage();
  });
  // A campaign with no ads passes on purpose: TNLU's campaigns are created empty from here
  // (create_campaign, then create_ad_set), so refusing empty ones would refuse TNLU's own.
  if (foreign.length > 0) {
    throw new AdsManageError(
      `Campaign ${campaignId} runs ads for another Facebook Page (${foreign[0].creative?.effective_object_story_id?.split("_")[0]}): ` +
        "it belongs to another business in the shared ad account, so it is never changed from here.",
    );
  }
}

/**
 * The same ownership check for the older single-object tools (pause/resume/budget/duplicate in
 * mcp-server/src/server.ts), which write through the dashboard routes: those only checked the
 * ad account, and the account is shared with other businesses. Refusals are logged like these.
 */
export async function assertTnluObject(level: Level, id: string, actionType: string, payload: unknown, actor = "mcp-client"): Promise<void> {
  await guardObject(level, id, actionType, payload, actor);
}

/** Reads the object and refuses it unless it is TNLU's, in the dedicated account. */
async function guardObject(level: Level, id: string, actionType: string, payload: unknown, actor: string): Promise<ObjectSnapshot> {
  try {
    assertWritableAdAccount(dedicatedAccount());
    const snapshot = await readSnapshot(level, id);
    assertCampaignInScope(snapshot.account_id);
    await assertTnluCampaign(level === "campaign" ? snapshot.id : (snapshot.campaign_id ?? ""));
    return snapshot;
  } catch (err) {
    await logScopeRefusal(actionType, level, id, payload, actor, err);
    throw err;
  }
}

// --- The write skeleton -----------------------------------------------------------------------

export type ManageResult = WriteResult & {
  /** Preview only: true when Meta itself checked the payload, false when this edge can't be checked. */
  validatedByMeta?: boolean;
  warnings?: string[];
  created?: Record<string, unknown>;
};

type GatedWrite<T> = {
  actionType: string;
  targetType: string;
  targetId: string;
  /** Logged in write_action_log: the exact payload. */
  requested: unknown;
  /** What the owner reads as `after` (a readable summary); defaults to `requested`. */
  display?: unknown;
  before?: unknown;
  opts: WriteOpts;
  /** Asks Meta to validate the exact payload; omitted when the edge can't validate. */
  validate?: () => Promise<unknown>;
  apply: () => Promise<T>;
  warnings?: string[];
};

async function gatedWrite<T>(write: GatedWrite<T>): Promise<ManageResult> {
  const actor = write.opts.actor || ACTOR_FALLBACK;
  const base = {
    actor,
    actionType: write.actionType,
    targetType: write.targetType,
    targetId: write.targetId,
    adAccountId: dedicatedAccount(),
    requestedPayload: write.requested,
    previousValue: write.before,
  };

  if (!write.opts.confirm) {
    try {
      if (write.validate) await write.validate();
    } catch (err) {
      await logWriteAction({ ...base, status: "error", dryRun: true, confirmed: false, errorMessage: String(err) }).catch(
        () => undefined,
      );
      throw err;
    }
    await logWriteAction({ ...base, status: "preview", dryRun: true, confirmed: false });
    return {
      status: "preview",
      before: write.before,
      after: write.display ?? write.requested,
      validatedByMeta: Boolean(write.validate),
      ...(write.warnings?.length ? { warnings: write.warnings } : {}),
    };
  }

  await assertWritesEnabled();
  try {
    const metaResponse = await write.apply();
    try {
      await logWriteAction({ ...base, newValue: write.requested, metaResponse, status: "success", dryRun: false, confirmed: true });
    } catch (err) {
      console.error("[meta/adsManage] applied on Meta, but the audit-log row failed:", err instanceof Error ? err.message : err);
    }
    return {
      status: "success",
      before: write.before,
      after: write.display ?? write.requested,
      metaResponse,
      ...(write.warnings?.length ? { warnings: write.warnings } : {}),
    };
  } catch (err) {
    await logWriteAction({
      ...base,
      status: "error",
      dryRun: false,
      confirmed: true,
      errorMessage: err instanceof Error ? err.message : String(err),
    }).catch(() => undefined);
    throw err;
  }
}

// --- Campaigns --------------------------------------------------------------------------------

export const OBJECTIVES = [
  "OUTCOME_SALES",
  "OUTCOME_ENGAGEMENT",
  "OUTCOME_LEADS",
  "OUTCOME_TRAFFIC",
  "OUTCOME_AWARENESS",
] as const;

export type CreateCampaignInput = {
  name: string;
  objective?: (typeof OBJECTIVES)[number];
  /** Campaign budget (Advantage campaign budget) in US cents a day. Omit to budget each ad set. */
  dailyBudget?: number;
  lifetimeBudget?: number;
  /** Required by Meta when there is no campaign budget: may ad sets share up to 20% of budget. */
  adSetBudgetSharing?: boolean;
  specialAdCategories?: string[];
};

export async function createCampaign(input: CreateCampaignInput, opts: WriteOpts): Promise<ManageResult> {
  if (input.dailyBudget && input.lifetimeBudget) {
    throw new AdsManageError("A campaign has a daily budget or a lifetime budget, not both. Nothing was changed.");
  }
  assertWritableAdAccount(dedicatedAccount());
  const hasCampaignBudget = Boolean(input.dailyBudget || input.lifetimeBudget);
  const payload = {
    name: input.name,
    objective: input.objective ?? "OUTCOME_SALES",
    status: "PAUSED",
    buying_type: "AUCTION",
    special_ad_categories: input.specialAdCategories ?? [],
    ...(input.dailyBudget ? { daily_budget: String(input.dailyBudget) } : {}),
    ...(input.lifetimeBudget ? { lifetime_budget: String(input.lifetimeBudget) } : {}),
    ...(hasCampaignBudget
      ? { bid_strategy: "LOWEST_COST_WITHOUT_CAP" }
      : { is_adset_budget_sharing_enabled: input.adSetBudgetSharing ?? false }),
  };
  const path = `${dedicatedAccount()}/campaigns`;
  const result = await gatedWrite({
    actionType: "create_campaign",
    targetType: "campaign",
    targetId: "(new)",
    requested: payload,
    opts,
    validate: () => metaPost(path, payload, "validate"),
    apply: () => metaPost<{ id: string }>(path, payload, "apply"),
    warnings: input.lifetimeBudget
      ? ["A lifetime budget needs an end date on its ad sets (create_ad_set endTime)."]
      : undefined,
  });
  if (result.status === "success") result.created = { campaignId: (result.metaResponse as { id: string }).id, status: "PAUSED" };
  return result;
}

export type UpdateCampaignInput = { campaignId: string; name?: string; spendCapCents?: number };

export async function updateCampaign(input: UpdateCampaignInput, opts: WriteOpts): Promise<ManageResult> {
  const payload = {
    ...(input.name ? { name: input.name } : {}),
    ...(input.spendCapCents !== undefined ? { spend_cap: String(input.spendCapCents) } : {}),
  };
  if (Object.keys(payload).length === 0) throw new AdsManageError("Nothing to change: pass name or spendCapCents.");
  const before = await guardObject("campaign", input.campaignId, "update_campaign", payload, opts.actor);
  return gatedWrite({
    actionType: "update_campaign",
    targetType: "campaign",
    targetId: input.campaignId,
    requested: payload,
    before,
    opts,
    validate: () => metaPost(input.campaignId, payload, "validate"),
    apply: () => metaPost(input.campaignId, payload, "apply"),
  });
}

// --- Ad sets ----------------------------------------------------------------------------------

export type Gender = "all" | "men" | "women";
export type Placements = "advantage" | "facebook_only";

export type AudienceInput = {
  /** ISO country codes. Default ["GE"] when no cities or regions are given. */
  countries?: string[];
  /** City keys from search_ad_targeting, with an optional radius in km (10-80). */
  cities?: { key: string; radiusKm?: number }[];
  /** Region keys from search_ad_targeting. */
  regions?: string[];
  ageMin?: number;
  ageMax?: number;
  gender?: Gender;
  placements?: Placements;
  /** Meta's Advantage+ audience: age/gender become suggestions Meta may go beyond. */
  advantageAudience?: boolean;
};

type Targeting = Record<string, unknown> & {
  geo_locations?: Record<string, unknown>;
  age_min?: number;
  age_max?: number;
  genders?: number[];
  publisher_platforms?: string[];
  targeting_automation?: { advantage_audience?: number; [key: string]: unknown };
};

/** Applies the owner's audience choices onto a targeting spec (a new one, or the live one). */
export function applyAudience(base: Targeting, audience: AudienceInput): Targeting {
  const targeting: Targeting = structuredClone(base);
  const geoChanged = audience.countries || audience.cities || audience.regions;
  if (geoChanged || !targeting.geo_locations) {
    const geo: Record<string, unknown> = {};
    if (audience.cities?.length) {
      geo.cities = audience.cities.map((city) => ({
        key: city.key,
        ...(city.radiusKm ? { radius: city.radiusKm, distance_unit: "kilometer" } : {}),
      }));
    }
    if (audience.regions?.length) geo.regions = audience.regions.map((key) => ({ key }));
    if (audience.countries?.length) geo.countries = audience.countries;
    if (!geo.cities && !geo.regions && !geo.countries) geo.countries = ["GE"];
    geo.location_types = ["home", "recent"];
    targeting.geo_locations = geo;
  }
  if (audience.ageMin !== undefined) targeting.age_min = audience.ageMin;
  if (audience.ageMax !== undefined) targeting.age_max = audience.ageMax;
  if (audience.ageMin !== undefined || audience.ageMax !== undefined) delete targeting.age_range;
  if (targeting.age_min === undefined) targeting.age_min = 18;
  if (targeting.age_max === undefined) targeting.age_max = 65;
  if (audience.gender === "men") targeting.genders = [1];
  else if (audience.gender === "women") targeting.genders = [2];
  else if (audience.gender === "all") delete targeting.genders;
  if (audience.placements === "facebook_only") {
    targeting.publisher_platforms = ["facebook"];
    for (const key of ["facebook_positions", "instagram_positions", "audience_network_positions", "messenger_positions"]) {
      delete targeting[key];
    }
  } else if (audience.placements === "advantage") {
    for (const key of [
      "publisher_platforms",
      "facebook_positions",
      "instagram_positions",
      "audience_network_positions",
      "messenger_positions",
      "device_platforms",
    ]) {
      delete targeting[key];
    }
  }
  if (audience.advantageAudience !== undefined || !targeting.targeting_automation) {
    targeting.targeting_automation = {
      ...(targeting.targeting_automation ?? {}),
      advantage_audience: audience.advantageAudience ? 1 : 0,
    };
    if (!audience.advantageAudience) delete targeting.targeting_automation.individual_setting;
  }
  if ((targeting.age_min ?? 18) < 18 || (targeting.age_max ?? 65) > 65 || (targeting.age_min ?? 18) > (targeting.age_max ?? 65)) {
    throw new AdsManageError("Ages must be between 18 and 65, with ageMin ≤ ageMax. Nothing was changed.");
  }
  return targeting;
}

type CampaignBudgetInfo = {
  id: string;
  name: string;
  objective?: string;
  daily_budget?: string;
  lifetime_budget?: string;
  account_id?: string;
};

export type CreateAdSetInput = AudienceInput & {
  campaignId: string;
  name: string;
  /** Ad-set budget in US cents a day; only for a campaign without its own budget. */
  dailyBudget?: number;
  lifetimeBudget?: number;
  /** ISO date-time. Default: now. */
  startTime?: string;
  /** ISO date-time. Required with a lifetime budget. */
  endTime?: string;
};

/**
 * A Messenger ad set like the solar campaign's: optimise for conversations, show to the chosen
 * audience, open a Messenger chat with TNLU's Page. The Page is always TNLU's own (META_PAGE_ID), so
 * nothing can be made for another business from here.
 */
export async function createAdSet(input: CreateAdSetInput, opts: WriteOpts): Promise<ManageResult> {
  const campaign = (await guardObject("campaign", input.campaignId, "create_ad_set", input, opts.actor)) as unknown as CampaignBudgetInfo;
  const campaignHasBudget = Boolean(campaign.daily_budget || campaign.lifetime_budget);
  if (campaignHasBudget && (input.dailyBudget || input.lifetimeBudget)) {
    throw new AdsManageError(
      `Campaign "${campaign.name}" has its own budget (${campaign.daily_budget ? `${Number(campaign.daily_budget) / 100} USD/day` : "lifetime"}), ` +
        "so its ad sets can't have one. Change the campaign budget with update_budget instead. Nothing was changed.",
    );
  }
  if (!campaignHasBudget && !input.dailyBudget && !input.lifetimeBudget) {
    throw new AdsManageError(
      `Campaign "${campaign.name}" has no campaign budget, so this ad set needs dailyBudget (US cents, e.g. 300 = $3/day). Nothing was changed.`,
    );
  }
  if (input.lifetimeBudget && !input.endTime) throw new AdsManageError("A lifetime budget needs endTime. Nothing was changed.");

  const targeting = applyAudience({}, input);
  const payload = {
    name: input.name,
    campaign_id: input.campaignId,
    status: "PAUSED",
    optimization_goal: "CONVERSATIONS",
    billing_event: "IMPRESSIONS",
    destination_type: "MESSENGER",
    promoted_object: {
      page_id: tnluPage(),
      ...(campaign.objective === "OUTCOME_SALES" ? { custom_event_type: "PURCHASE" } : {}),
    },
    targeting,
    ...(campaignHasBudget ? {} : { bid_strategy: "LOWEST_COST_WITHOUT_CAP" }),
    ...(input.dailyBudget ? { daily_budget: String(input.dailyBudget) } : {}),
    ...(input.lifetimeBudget ? { lifetime_budget: String(input.lifetimeBudget) } : {}),
    ...(input.startTime ? { start_time: input.startTime } : {}),
    ...(input.endTime ? { end_time: input.endTime } : {}),
  };
  const path = `${dedicatedAccount()}/adsets`;
  const result = await gatedWrite({
    actionType: "create_ad_set",
    targetType: "adset",
    targetId: "(new)",
    requested: payload,
    before: { campaign: { id: campaign.id, name: campaign.name, objective: campaign.objective, dailyBudget: campaign.daily_budget } },
    opts,
    validate: () => metaPost(path, payload, "validate"),
    apply: () => metaPost<{ id: string }>(path, payload, "apply"),
  });
  if (result.status === "success") result.created = { adSetId: (result.metaResponse as { id: string }).id, status: "PAUSED" };
  return result;
}

export type UpdateAdSetInput = AudienceInput & {
  adSetId: string;
  name?: string;
  dailyBudget?: number;
  lifetimeBudget?: number;
  startTime?: string;
  endTime?: string;
};

type AdSetLive = ObjectSnapshot & {
  targeting?: Targeting;
  daily_budget?: string;
  lifetime_budget?: string;
  end_time?: string;
  start_time?: string;
};

export async function updateAdSet(input: UpdateAdSetInput, opts: WriteOpts): Promise<ManageResult> {
  const audienceKeys: (keyof AudienceInput)[] = [
    "countries",
    "cities",
    "regions",
    "ageMin",
    "ageMax",
    "gender",
    "placements",
    "advantageAudience",
  ];
  const audienceChanged = audienceKeys.some((key) => input[key] !== undefined);
  await guardObject("adset", input.adSetId, "update_ad_set", input, opts.actor);
  const live = await graphRequest<AdSetLive>(input.adSetId, {
    params: { fields: "id,name,status,effective_status,targeting,daily_budget,lifetime_budget,start_time,end_time,campaign_id" },
  });
  if (input.dailyBudget && !live.daily_budget) {
    throw new AdsManageError(
      live.lifetime_budget
        ? "This ad set has a lifetime budget: pass lifetimeBudget instead. Nothing was changed."
        : "This ad set has no budget of its own: its campaign holds the budget. Use update_budget on the campaign. Nothing was changed.",
    );
  }
  if (input.lifetimeBudget && !live.lifetime_budget) {
    throw new AdsManageError("This ad set has no lifetime budget. Nothing was changed.");
  }
  const payload: Record<string, ParamValue> = {
    ...(input.name ? { name: input.name } : {}),
    ...(input.dailyBudget ? { daily_budget: String(input.dailyBudget) } : {}),
    ...(input.lifetimeBudget ? { lifetime_budget: String(input.lifetimeBudget) } : {}),
    ...(input.startTime ? { start_time: input.startTime } : {}),
    ...(input.endTime ? { end_time: input.endTime } : {}),
    ...(audienceChanged ? { targeting: applyAudience(live.targeting ?? {}, input) } : {}),
  };
  if (Object.keys(payload).length === 0) {
    throw new AdsManageError("Nothing to change: pass a name, budget, dates or an audience field. Nothing was changed.");
  }
  const before = {
    name: live.name,
    status: live.status,
    dailyBudget: live.daily_budget,
    lifetimeBudget: live.lifetime_budget,
    startTime: live.start_time,
    endTime: live.end_time,
    ...(audienceChanged ? { targeting: live.targeting } : {}),
  };
  return gatedWrite({
    actionType: "update_ad_set",
    targetType: "adset",
    targetId: input.adSetId,
    requested: payload,
    before,
    opts,
    validate: () => metaPost(input.adSetId, payload, "validate"),
    apply: () => metaPost(input.adSetId, payload, "apply"),
    warnings: audienceChanged
      ? ["Changing the audience of a running ad set restarts Meta's learning phase: cost per chat can rise for a few days."]
      : undefined,
  });
}

// --- Status, rename, archive --------------------------------------------------------------------

export type ObjectStatus = "PAUSED" | "ACTIVE" | "ARCHIVED" | "DELETED";

export async function setStatus(level: Level, id: string, status: ObjectStatus, opts: WriteOpts): Promise<ManageResult> {
  const actionType = `${status.toLowerCase()}_${level}`;
  const before = await guardObject(level, id, actionType, { status }, opts.actor);
  if (before.status === status) {
    throw new AdsManageError(`This ${level} is already ${status}. Nothing was changed.`);
  }
  const warnings: string[] = [];
  if (status === "ACTIVE") {
    warnings.push("Switching this on can start real ad spend within seconds if its campaign, ad set and ads are on and funded.");
  }
  if (status === "DELETED") {
    warnings.push("Deleting can't be undone: it disappears from Ads Manager (its past results stay in reports). ARCHIVED keeps it.");
  }
  if (status === "PAUSED" && level === "campaign") {
    warnings.push("Pausing a campaign leaves its ad sets and ads switched ON in Ads Manager; use pause_all_ads to switch the ads off.");
  }
  const payload = { status };
  return gatedWrite({
    actionType,
    targetType: level,
    targetId: id,
    requested: payload,
    before,
    opts,
    validate: () => metaPost(id, payload, "validate"),
    apply: () => metaPost(id, payload, "apply"),
    warnings,
  });
}

export async function rename(level: Level, id: string, name: string, opts: WriteOpts): Promise<ManageResult> {
  const before = await guardObject(level, id, `rename_${level}`, { name }, opts.actor);
  const payload = { name };
  return gatedWrite({
    actionType: `rename_${level}`,
    targetType: level,
    targetId: id,
    requested: payload,
    before: { name: before.name },
    opts,
    validate: () => metaPost(id, payload, "validate"),
    apply: () => metaPost(id, payload, "apply"),
  });
}

// --- Creatives and ads ------------------------------------------------------------------------

type CallToAction = { type: string; value?: Record<string, unknown> };

type VideoData = {
  video_id: string;
  image_url?: string;
  image_hash?: string;
  title?: string;
  message?: string;
  link_description?: string;
  call_to_action?: CallToAction;
  page_welcome_message?: string;
};

type LinkData = {
  link: string;
  message?: string;
  name?: string;
  description?: string;
  picture?: string;
  image_hash?: string;
  call_to_action?: CallToAction;
  page_welcome_message?: string;
};

type StorySpec = {
  page_id: string;
  instagram_user_id?: string;
  video_data?: VideoData;
  link_data?: LinkData;
  [key: string]: unknown;
};

type CreativeLive = {
  id: string;
  object_story_spec?: StorySpec;
  degrees_of_freedom_spec?: { creative_features_spec?: Record<string, unknown> };
  effective_object_story_id?: string;
};

type AdLive = ObjectSnapshot & { creative?: { id: string } };

export type MessengerTemplateInput = {
  /** The greeting customers see when the chat opens. {{user_first_name}} is replaced by Meta. */
  greeting?: string;
  /** The question buttons under the greeting (Meta requires at least 1, at most 4). */
  questions?: string[];
};

export type AdCopyInput = MessengerTemplateInput & {
  bodyText?: string;
  headline?: string;
  linkDescription?: string;
  /** A Page video or reel id (list_ad_media), or an uploaded ad video (upload_ad_media). */
  videoId?: string;
  /** Thumbnail for the video, from upload_ad_media kind image. Default: the video's own cover. */
  thumbnailImageHash?: string;
};

type WelcomeMessage = Record<string, unknown> & {
  text_format?: { customer_action_type?: string; message?: { ice_breakers?: { title: string; response?: string }[]; text?: string; quick_replies?: unknown[] } };
};

const DEFAULT_GREETING = "გამარჯობა {{user_first_name}}! 👋 რით შეგვიძლია დაგეხმაროთ?";
const DEFAULT_QUESTIONS = ["როგორ მუშაობს?"];

/**
 * The Messenger template (greeting + question buttons) as Ads Manager's visual editor stores it.
 * Question buttons never get an automated answer: the bot answers every one (owner, 2026-10-26),
 * and Meta's automated follow-up and "re-engagement" messages are switched off for the same reason.
 */
export function buildWelcomeMessage(existing: string | undefined, template: MessengerTemplateInput): string {
  let welcome: WelcomeMessage;
  try {
    welcome = existing ? (JSON.parse(existing) as WelcomeMessage) : {};
  } catch {
    welcome = {};
  }
  const current = welcome.text_format?.message;
  const greeting = template.greeting ?? current?.text ?? DEFAULT_GREETING;
  const questions = template.questions ?? current?.ice_breakers?.map((q) => q.title) ?? DEFAULT_QUESTIONS;
  if (questions.length < 1 || questions.length > 4) {
    throw new AdsManageError("Meta needs 1 to 4 question buttons on a Messenger ad. Nothing was changed.");
  }
  if (questions.some((q) => q.trim().length === 0 || q.length > 80)) {
    throw new AdsManageError("Each question button needs text, at most 80 characters. Nothing was changed.");
  }
  return JSON.stringify({
    ...welcome,
    type: "VISUAL_EDITOR",
    version: 2,
    landing_screen_type: "welcome_message",
    media_type: "text",
    text_format: {
      customer_action_type: "ice_breakers",
      message: { ice_breakers: questions.map((title) => ({ title, response: "" })), quick_replies: [], text: greeting },
    },
    auto_follow_up_disabled: true,
    reengagement_disabled: true,
    user_edit: true,
    surface: "visual_editor_new",
  });
}

/** What the owner would read in a preview: the Messenger template in plain words. */
export function describeWelcomeMessage(raw: string | undefined): { greeting?: string; questions?: string[] } | null {
  if (!raw) return null;
  try {
    const message = (JSON.parse(raw) as WelcomeMessage).text_format?.message;
    return { greeting: message?.text, questions: message?.ice_breakers?.map((q) => q.title) };
  } catch {
    return null;
  }
}

async function preferredThumbnail(videoId: string): Promise<string> {
  const video = await graphRequest<{ thumbnails?: { data: { uri: string; is_preferred?: boolean }[] }; picture?: string }>(videoId, {
    params: { fields: "thumbnails{uri,is_preferred},picture" },
  });
  const thumbnail = video.thumbnails?.data.find((t) => t.is_preferred) ?? video.thumbnails?.data[0];
  const uri = thumbnail?.uri ?? video.picture;
  if (!uri) throw new AdsManageError(`Video ${videoId} has no thumbnail Meta can use. Pick another video.`);
  return uri;
}

/**
 * Advantage+ creative switches for a new creative: the template ad's own, minus the deprecated
 * standard_enhancements bundle Meta now refuses, with text improvements always off (owner's choice
 * on the solar ad: Meta must not rewrite the Georgian copy).
 */
function creativeFeatures(source: CreativeLive | null): Record<string, unknown> {
  const features: Record<string, unknown> = structuredClone(source?.degrees_of_freedom_spec?.creative_features_spec ?? {});
  delete features.standard_enhancements;
  features.text_optimizations = { enroll_status: "OPT_OUT" };
  // Meta must not rewrite the "Send message" button text either (same choice as tnlu-b8's ads, 10/31).
  features.enhance_cta = { enroll_status: "OPT_OUT" };
  if (!features.advantage_plus_creative) features.advantage_plus_creative = { enroll_status: "OPT_OUT" };
  return { creative_features_spec: features };
}

type BuiltCreative = {
  name: string;
  object_story_spec: StorySpec;
  degrees_of_freedom_spec: Record<string, unknown>;
  contextual_multi_ads: { enroll_status: "OPT_OUT" };
};

/**
 * Stale phone numbers: refused in text the owner is writing now, only warned about in text that is
 * carried over unchanged (a copy of the live solar ad still says 574 14 01 21, and a copy is made
 * PAUSED, so it can be fixed before it goes live).
 */
function phoneWarnings(spec: StorySpec, copy: AdCopyInput): string[] {
  const welcome = describeWelcomeMessage(spec.video_data?.page_welcome_message ?? spec.link_data?.page_welcome_message);
  const fields: [string, string | undefined, boolean][] = [
    ["bodyText", spec.video_data?.message ?? spec.link_data?.message, copy.bodyText !== undefined],
    ["headline", spec.video_data?.title ?? spec.link_data?.name, copy.headline !== undefined],
    ["linkDescription", spec.video_data?.link_description ?? spec.link_data?.description, copy.linkDescription !== undefined],
    ["greeting", welcome?.greeting, copy.greeting !== undefined],
    ["questions", welcome?.questions?.join(" | "), copy.questions !== undefined],
  ];
  const warnings: string[] = [];
  for (const [field, text, writtenNow] of fields) {
    if (writtenNow) {
      assertNoStalePhone([text]);
      continue;
    }
    try {
      assertNoStalePhone([text]);
    } catch {
      warnings.push(
        `The ${field} carried over from the current ad has an old phone number. TNLU's number is ${CURRENT_PHONE}: ` +
          `fix it with update_ad_copy ${field} before switching the ad on.`,
      );
    }
  }
  return warnings;
}

/**
 * A creative built from a template creative or from scratch around a Page video.
 * - "messenger" mode (create_ad, update_ad_copy): the owner's changes are applied, the ad opens a
 *   Messenger chat, and its greeting and question buttons are set (no automated answers or follow-ups).
 * - "faithful" mode (copies): the template is reproduced as it is; only what Meta now refuses
 *   (standard_enhancements, an expiring image_url) is dropped.
 */
async function buildCreative(
  name: string,
  source: CreativeLive | null,
  copy: AdCopyInput,
  facebookOnly: boolean,
  mode: "messenger" | "faithful" = "messenger",
): Promise<{ creative: BuiltCreative; warnings: string[] }> {
  let spec: StorySpec;
  if (source) {
    if (!source.object_story_spec) {
      throw new AdsManageError(
        "The template ad promotes an existing post, so its media and text can't be reused for a new creative. " +
          "Pick an ad made in Ads Manager (inspect_ad shows object_story_spec), or pass videoId.",
      );
    }
    spec = structuredClone(source.object_story_spec);
    if (spec.page_id !== tnluPage()) throw new AdsManageError("The template ad is not TNLU's Page's ad. Nothing was changed.");
  } else {
    if (!copy.videoId) throw new AdsManageError("Pass videoId (a Page video, see list_ad_media) or templateAdId.");
    if (!copy.bodyText) throw new AdsManageError("Pass bodyText, the ad's main text.");
    spec = { page_id: tnluPage(), video_data: { video_id: copy.videoId } };
  }

  if (spec.video_data) {
    const video = spec.video_data;
    if (copy.videoId && copy.videoId !== video.video_id) {
      video.video_id = copy.videoId;
      delete video.image_hash;
      video.image_url = await preferredThumbnail(copy.videoId);
    } else if (video.image_hash) {
      // image_url read back from Meta is a signed, expiring link; image_hash is the durable reference.
      delete video.image_url;
    } else if (!video.image_url) {
      video.image_url = await preferredThumbnail(video.video_id);
    }
    if (copy.thumbnailImageHash) {
      video.image_hash = copy.thumbnailImageHash;
      delete video.image_url;
    }
    if (copy.bodyText !== undefined) video.message = copy.bodyText;
    if (copy.headline !== undefined) video.title = copy.headline;
    if (copy.linkDescription !== undefined) video.link_description = copy.linkDescription;
    if (mode === "messenger") {
      if (video.call_to_action && video.call_to_action.type !== "MESSAGE_PAGE") {
        throw new AdsManageError(
          `The template ad's button is ${video.call_to_action.type}, not "Send message": it isn't a Messenger ad. ` +
            "Pick a Messenger ad as the template, or build from a videoId without templateAdId.",
        );
      }
      video.call_to_action = { type: "MESSAGE_PAGE", value: { app_destination: "MESSENGER", link: MESSENGER_LINK } };
      video.page_welcome_message = buildWelcomeMessage(video.page_welcome_message, copy);
    }
  } else if (spec.link_data) {
    if (copy.videoId) throw new AdsManageError("The template ad is an image/link ad; it can't take a video. Pass no templateAdId to build a video ad.");
    const link = spec.link_data;
    if (copy.bodyText !== undefined) link.message = copy.bodyText;
    if (copy.headline !== undefined) link.name = copy.headline;
    if (copy.linkDescription !== undefined) link.description = copy.linkDescription;
    if (link.image_hash) delete link.picture;
    const isMessenger = link.call_to_action?.type === "MESSAGE_PAGE";
    if (mode === "messenger" && (isMessenger || link.page_welcome_message)) {
      link.page_welcome_message = buildWelcomeMessage(link.page_welcome_message, copy);
    } else if (mode === "messenger" && (copy.greeting || copy.questions)) {
      throw new AdsManageError("This ad doesn't open a Messenger chat, so it has no greeting or question buttons to set.");
    }
  } else {
    throw new AdsManageError("The template ad's creative is neither a video nor a link ad; refusing to guess which field holds the text.");
  }

  if (facebookOnly) delete spec.instagram_user_id;
  const warnings = phoneWarnings(spec, copy);
  return {
    creative: {
      name: `${name} — creative ${new Date().toISOString().slice(0, 10)}`,
      object_story_spec: spec,
      degrees_of_freedom_spec: creativeFeatures(source),
      contextual_multi_ads: { enroll_status: "OPT_OUT" },
    },
    warnings,
  };
}

async function readCreativeOfAd(adId: string): Promise<{ ad: AdLive; creative: CreativeLive | null }> {
  const ad = await graphRequest<AdLive>(adId, {
    params: { fields: "id,name,status,effective_status,account_id,campaign_id,adset_id,creative{id}" },
  });
  const creative = ad.creative?.id
    ? await graphRequest<CreativeLive>(ad.creative.id, {
        params: { fields: "id,object_story_spec,degrees_of_freedom_spec,effective_object_story_id" },
      })
    : null;
  return { ad, creative };
}

async function adSetIsFacebookOnly(adSetId: string): Promise<boolean> {
  const adSet = await graphRequest<{ targeting?: Targeting }>(adSetId, { params: { fields: "targeting" } });
  const platforms = adSet.targeting?.publisher_platforms;
  return Boolean(platforms && !platforms.includes("instagram"));
}

/** What a creative will say, in the words the owner checks a preview by. */
function summarizeCreative(creative: BuiltCreative) {
  const spec = creative.object_story_spec;
  return {
    videoId: spec.video_data?.video_id,
    headline: spec.video_data?.title ?? spec.link_data?.name,
    bodyText: spec.video_data?.message ?? spec.link_data?.message,
    linkDescription: spec.video_data?.link_description ?? spec.link_data?.description,
    messengerTemplate: describeWelcomeMessage(spec.video_data?.page_welcome_message ?? spec.link_data?.page_welcome_message),
    instagram: Boolean(spec.instagram_user_id),
    textImprovementsByMeta: "off",
  };
}

export type CreateAdInput = AdCopyInput & {
  adSetId: string;
  name: string;
  /** Reuse this ad's media, texts and Messenger template, with the changes passed here. */
  templateAdId?: string;
};

export async function createAd(input: CreateAdInput, opts: WriteOpts): Promise<ManageResult> {
  const adSet = await guardObject("adset", input.adSetId, "create_ad", input, opts.actor);
  let source: CreativeLive | null = null;
  if (input.templateAdId) {
    const template = await readCreativeOfAd(input.templateAdId);
    assertCampaignInScope(template.ad.account_id);
    source = template.creative;
    if (!source) throw new AdsManageError(`Template ad ${input.templateAdId} has no creative.`);
  }
  const { creative, warnings } = await buildCreative(input.name, source, input, await adSetIsFacebookOnly(input.adSetId));
  const payload = { name: input.name, adset_id: input.adSetId, status: "PAUSED", creative };
  const path = `${dedicatedAccount()}/ads`;
  const result = await gatedWrite({
    actionType: "create_ad",
    targetType: "ad",
    targetId: "(new)",
    requested: payload,
    display: { name: input.name, adSetId: input.adSetId, templateAdId: input.templateAdId, status: "PAUSED", ad: summarizeCreative(creative) },
    before: { adSet: { id: adSet.id, name: adSet.name, status: adSet.status } },
    opts,
    validate: () => metaPost(path, payload, "validate"),
    apply: () => metaPost<{ id: string }>(path, payload, "apply"),
    warnings: [
      ...warnings,
      "The ad is created PAUSED. Meta reviews it when it is switched on (usually minutes, up to a day).",
      "The bot only knows what is in the catalog, offers and FAQs: if the ad promises a price, gift or free delivery, make sure the bot says the same.",
    ],
  });
  if (result.status === "success") {
    const adId = (result.metaResponse as { id: string }).id;
    result.created = await graphRequest<Record<string, unknown>>(adId, {
      params: { fields: "id,name,status,effective_status,creative{id,effective_object_story_id},preview_shareable_link" },
    }).catch(() => ({ id: adId }));
  }
  return result;
}

export type UpdateAdCopyInput = AdCopyInput & { adId: string };

/**
 * New text, greeting, questions or video on an existing ad. Creatives can't be edited in place, so
 * this makes a new creative from the ad's current one with the changes and points the ad at it.
 */
export async function updateAdCopy(input: UpdateAdCopyInput, opts: WriteOpts): Promise<ManageResult> {
  const changed = ["bodyText", "headline", "linkDescription", "videoId", "thumbnailImageHash", "greeting", "questions"].some(
    (key) => input[key as keyof UpdateAdCopyInput] !== undefined,
  );
  if (!changed) throw new AdsManageError("Nothing to change: pass bodyText, headline, linkDescription, videoId, greeting or questions.");
  await guardObject("ad", input.adId, "update_ad_copy", input, opts.actor);
  const { ad, creative: current } = await readCreativeOfAd(input.adId);
  if (!current) throw new AdsManageError(`Ad ${input.adId} has no creative.`);
  const { creative, warnings } = await buildCreative(ad.name, current, input, await adSetIsFacebookOnly(ad.adset_id ?? ""));
  const account = dedicatedAccount();
  const before = {
    ad: { id: ad.id, name: ad.name, status: ad.status, effectiveStatus: ad.effective_status, post: current.effective_object_story_id },
    current: {
      headline: current.object_story_spec?.video_data?.title ?? current.object_story_spec?.link_data?.name,
      bodyText: current.object_story_spec?.video_data?.message ?? current.object_story_spec?.link_data?.message,
      videoId: current.object_story_spec?.video_data?.video_id,
      messengerTemplate: describeWelcomeMessage(
        current.object_story_spec?.video_data?.page_welcome_message ?? current.object_story_spec?.link_data?.page_welcome_message,
      ),
    },
  };
  let createdCreativeId: string | undefined;
  const result = await gatedWrite({
    actionType: "update_ad_copy",
    targetType: "ad",
    targetId: input.adId,
    requested: creative,
    display: { new: summarizeCreative(creative) },
    before,
    opts,
    // Proves Meta accepts the new creative in this ad set, without touching the live ad.
    validate: () => metaPost(`${account}/ads`, { name: ad.name, adset_id: ad.adset_id, status: "PAUSED", creative }, "validate"),
    apply: async () => {
      const made = await metaPost<{ id: string }>(`${account}/adcreatives`, creative, "apply");
      createdCreativeId = made.id;
      try {
        await metaPost(input.adId, { creative: { creative_id: made.id } }, "apply");
      } catch (err) {
        if (err instanceof MetaTimeout) {
          // No complete answer: the ad may already show the new creative.
          err.message += ` (new creative ${made.id} was made; whether the ad now uses it is unknown: check inspect_campaign before calling again)`;
        } else if (err instanceof Error) {
          err.message += ` (new creative ${made.id} was made but the ad still uses its old one: nothing customers see changed)`;
        }
        throw err;
      }
      return { creativeId: made.id };
    },
    warnings: [
      ...warnings,
      "Meta reviews the ad again (it delivers on the old version until approved, usually minutes).",
      "A new creative is a new post: the ad's current likes, comments and shares stay on the old post and the new one starts at zero.",
      "Changing the video restarts Meta's learning for this ad; text-only changes usually don't hurt much.",
    ],
  });
  if (result.status === "success" && createdCreativeId) {
    result.created = await graphRequest<Record<string, unknown>>(input.adId, {
      params: { fields: "id,status,effective_status,creative{id,effective_object_story_id},preview_shareable_link" },
    }).catch(() => ({ creativeId: createdCreativeId }));
  }
  return result;
}

// --- Copies -----------------------------------------------------------------------------------
//
// Meta's own /copies edge is not used: it ignores validate_only (a "preview" made a real campaign on
// 2026-10-31), its deep copy refuses more than 2 objects, and it copies settings Meta then refuses
// (the live ad set's 7-day-click attribution, the live creative's standard_enhancements). Each level
// is rebuilt from the source's settings instead, so the whole copy is validated by Meta in the preview:
// the campaign as a new campaign, each ad set as a new ad set in the source campaign, each ad's new
// creative in the source ad set. Nothing is created until confirm:true.

type CampaignSource = {
  id: string;
  name: string;
  objective?: string;
  daily_budget?: string;
  lifetime_budget?: string;
  bid_strategy?: string;
  special_ad_categories?: string[];
  spend_cap?: string;
};

type AdSetSource = {
  id: string;
  name: string;
  status: string;
  campaign_id?: string;
  optimization_goal?: string;
  billing_event?: string;
  destination_type?: string;
  promoted_object?: Record<string, unknown>;
  targeting?: Targeting;
  daily_budget?: string;
  lifetime_budget?: string;
  bid_strategy?: string;
  bid_amount?: number;
  end_time?: string;
};

const COPYABLE = new Set(["ACTIVE", "PAUSED"]);

const ADSET_SOURCE_FIELDS =
  "id,name,status,campaign_id,optimization_goal,billing_event,destination_type,promoted_object,targeting,daily_budget,lifetime_budget,bid_strategy,bid_amount,end_time";

function campaignCopyPayload(source: CampaignSource, name: string): Record<string, ParamValue> {
  const hasBudget = Boolean(source.daily_budget || source.lifetime_budget);
  return {
    name,
    objective: source.objective,
    status: "PAUSED",
    buying_type: "AUCTION",
    special_ad_categories: source.special_ad_categories ?? [],
    ...(source.daily_budget ? { daily_budget: source.daily_budget } : {}),
    ...(source.lifetime_budget ? { lifetime_budget: source.lifetime_budget } : {}),
    ...(source.spend_cap ? { spend_cap: source.spend_cap } : {}),
    ...(hasBudget ? { bid_strategy: source.bid_strategy ?? "LOWEST_COST_WITHOUT_CAP" } : { is_adset_budget_sharing_enabled: false }),
  };
}

/**
 * The ad set's settings as a new ad set. Its attribution is left to Meta's default (Meta refuses the
 * 7-day-click setting Ads Manager stored on the solar ad set), and a past end date is dropped.
 */
function adSetCopyPayload(source: AdSetSource, campaignId: string, name: string): Record<string, ParamValue> {
  const endsInFuture = source.end_time && new Date(source.end_time).getTime() > Date.now() + 3_600_000;
  if (source.lifetime_budget && !endsInFuture) {
    throw new AdsManageError(
      `Ad set "${source.name}" has a lifetime budget that has ended, so it can't be copied as it is. Build a new one with create_ad_set.`,
    );
  }
  const promoted: Record<string, unknown> = source.promoted_object ? { ...source.promoted_object } : { page_id: tnluPage() };
  delete promoted.smart_pse_enabled;
  return {
    name,
    campaign_id: campaignId,
    status: "PAUSED",
    optimization_goal: source.optimization_goal,
    billing_event: source.billing_event,
    destination_type: source.destination_type,
    promoted_object: promoted,
    targeting: source.targeting,
    ...(source.daily_budget ? { daily_budget: source.daily_budget } : {}),
    ...(source.lifetime_budget ? { lifetime_budget: source.lifetime_budget } : {}),
    ...(source.daily_budget || source.lifetime_budget ? { bid_strategy: source.bid_strategy ?? "LOWEST_COST_WITHOUT_CAP" } : {}),
    ...(source.bid_amount ? { bid_amount: source.bid_amount } : {}),
    ...(endsInFuture ? { end_time: source.end_time } : {}),
  };
}

type AdCopyPlan = { sourceId: string; name: string; creative: BuiltCreative; warnings: string[] };

async function planAdCopies(adSetId: string, facebookOnly: boolean): Promise<AdCopyPlan[]> {
  const ads = await graphRequest<{ data: { id: string; name: string; status: string }[] }>(`${adSetId}/ads`, {
    params: { fields: "id,name,status", limit: 50 },
  });
  const plans: AdCopyPlan[] = [];
  for (const ad of ads.data.filter((a) => COPYABLE.has(a.status))) {
    const { creative } = await readCreativeOfAd(ad.id);
    if (!creative?.object_story_spec) {
      throw new AdsManageError(
        `Ad "${ad.name}" (${ad.id}) promotes an existing post, so it can't be copied here. Pause it first, or build its copy with create_ad.`,
      );
    }
    const built = await buildCreative(ad.name, creative, {}, facebookOnly, "faithful");
    plans.push({
      sourceId: ad.id,
      name: ad.name,
      creative: built.creative,
      warnings: built.warnings.map((w) => w.replace("the current ad", `ad "${ad.name}"`)),
    });
  }
  return plans;
}

type AdSetCopyPlan = { source: AdSetSource; name: string; ads: AdCopyPlan[] };

async function planAdSetCopy(source: AdSetSource, name: string): Promise<AdSetCopyPlan> {
  const platforms = source.targeting?.publisher_platforms;
  const facebookOnly = Boolean(platforms && !platforms.includes("instagram"));
  return { source, name, ads: await planAdCopies(source.id, facebookOnly) };
}

/** Meta checks every new ad set (in the source campaign) and every new ad (in the source ad set). */
async function validateAdSetCopy(plan: AdSetCopyPlan, campaignIdForCheck: string): Promise<void> {
  await metaPost(`${dedicatedAccount()}/adsets`, adSetCopyPayload(plan.source, campaignIdForCheck, plan.name), "validate");
  for (const ad of plan.ads) {
    await metaPost(
      `${dedicatedAccount()}/ads`,
      { name: ad.name, adset_id: plan.source.id, status: "PAUSED", creative: ad.creative },
      "validate",
    );
  }
}

type CreatedAdSet = { id: string; from: string; ads: { id: string; from: string }[] };

async function applyAdSetCopy(plan: AdSetCopyPlan, campaignId: string, record: CreatedAdSet[]): Promise<void> {
  const made = await metaPost<{ id: string }>(`${dedicatedAccount()}/adsets`, adSetCopyPayload(plan.source, campaignId, plan.name), "apply");
  const entry: CreatedAdSet = { id: made.id, from: plan.source.name, ads: [] };
  record.push(entry);
  for (const ad of plan.ads) {
    const adMade = await metaPost<{ id: string }>(
      `${dedicatedAccount()}/ads`,
      { name: ad.name, adset_id: made.id, status: "PAUSED", creative: ad.creative },
      "apply",
    );
    entry.ads.push({ id: adMade.id, from: ad.name });
  }
}

function describeAdSetPlan(plan: AdSetCopyPlan) {
  return {
    from: plan.source.name,
    newName: plan.name,
    status: "PAUSED",
    dailyBudget: plan.source.daily_budget,
    audience: summarizeTargeting(plan.source.targeting),
    ads: plan.ads.map((ad) => ({ name: ad.name, status: "PAUSED", ...summarizeCreative(ad.creative) })),
  };
}

export type CopyCampaignInput = { campaignId: string; name?: string; adSetId?: string };

/**
 * A whole campaign copied (campaign, its live ad sets, their live ads), all PAUSED, so a new product
 * or offer can start from the structure that already sells. adSetId copies only that one ad set.
 */
export async function copyCampaign(input: CopyCampaignInput, opts: WriteOpts): Promise<ManageResult> {
  await guardObject("campaign", input.campaignId, "copy_campaign", input, opts.actor);
  const campaign = await graphRequest<CampaignSource>(input.campaignId, {
    params: { fields: "id,name,objective,daily_budget,lifetime_budget,bid_strategy,special_ad_categories,spend_cap" },
  });
  const adSets = await graphRequest<{ data: AdSetSource[] }>(`${input.campaignId}/adsets`, {
    params: { fields: ADSET_SOURCE_FIELDS, limit: 50 },
  });
  const sources = adSets.data.filter((a) => COPYABLE.has(a.status) && (!input.adSetId || a.id === input.adSetId));
  if (sources.length === 0) throw new AdsManageError("This campaign has no ad set to copy. Nothing was changed.");
  const name = input.name ?? `${campaign.name} (copy)`;
  const plans: AdSetCopyPlan[] = [];
  for (const source of sources) plans.push(await planAdSetCopy(source, source.name));
  const campaignPayload = campaignCopyPayload(campaign, name);
  const created: { campaignId?: string; adSets: CreatedAdSet[] } = { adSets: [] };
  const result = await gatedWrite({
    actionType: "copy_campaign",
    targetType: "campaign",
    targetId: input.campaignId,
    requested: { campaign: campaignPayload, adSets: plans.map((p) => ({ name: p.name, from: p.source.id, ads: p.ads.map((a) => a.sourceId) })) },
    display: {
      campaign: { from: campaign.name, newName: name, objective: campaign.objective, dailyBudget: campaign.daily_budget, status: "PAUSED" },
      adSets: plans.map(describeAdSetPlan),
    },
    before: { campaign },
    opts,
    validate: async () => {
      await metaPost(`${dedicatedAccount()}/campaigns`, campaignPayload, "validate");
      for (const plan of plans) await validateAdSetCopy(plan, input.campaignId);
    },
    apply: async () => {
      try {
        const made = await metaPost<{ id: string }>(`${dedicatedAccount()}/campaigns`, campaignPayload, "apply");
        created.campaignId = made.id;
        for (const plan of plans) await applyAdSetCopy(plan, made.id, created.adSets);
        return created;
      } catch (err) {
        if (err instanceof Error && created.campaignId) {
          err.message +=
            ` — stopped part-way. Already made (all PAUSED, nothing delivers): ${JSON.stringify(created)}. ` +
            "Archive the copy (set_ads_status ARCHIVED) or finish it with create_ad_set / create_ad.";
        }
        throw err;
      }
    },
    warnings: [
      ...plans.flatMap((p) => p.ads.flatMap((a) => a.warnings)),
      "Everything is created PAUSED. Each ad gets a new post, so the copies start without the originals' likes and comments.",
      "Meta's 7-day-click attribution is not copied (Meta refuses it for Messenger sales ad sets); the copy uses Meta's default.",
    ],
  });
  if (result.status === "success") result.created = created;
  return result;
}

export type CopyAdSetInput = { adSetId: string; campaignId?: string; name?: string };

export async function copyAdSet(input: CopyAdSetInput, opts: WriteOpts): Promise<ManageResult> {
  await guardObject("adset", input.adSetId, "copy_ad_set", input, opts.actor);
  const source = await graphRequest<AdSetSource>(input.adSetId, { params: { fields: ADSET_SOURCE_FIELDS } });
  const targetCampaignId = input.campaignId ?? source.campaign_id ?? "";
  const target = (await guardObject("campaign", targetCampaignId, "copy_ad_set", input, opts.actor)) as unknown as CampaignBudgetInfo;
  const targetHasBudget = Boolean(target.daily_budget || target.lifetime_budget);
  const sourceHasBudget = Boolean(source.daily_budget || source.lifetime_budget);
  if (targetHasBudget && sourceHasBudget) {
    throw new AdsManageError(`Campaign "${target.name}" has its own budget, but this ad set has one too, so it can't go there as it is.`);
  }
  if (!targetHasBudget && !sourceHasBudget) {
    throw new AdsManageError(`Campaign "${target.name}" has no campaign budget and this ad set has none of its own. Use create_ad_set with dailyBudget.`);
  }
  const plan = await planAdSetCopy(source, input.name ?? `${source.name} (copy)`);
  const created: CreatedAdSet[] = [];
  const result = await gatedWrite({
    actionType: "copy_ad_set",
    targetType: "adset",
    targetId: input.adSetId,
    requested: { adSet: adSetCopyPayload(source, targetCampaignId, plan.name), ads: plan.ads.map((a) => a.sourceId) },
    display: { intoCampaign: { id: target.id, name: target.name }, adSet: describeAdSetPlan(plan) },
    before: { adSet: { id: source.id, name: source.name, status: source.status } },
    opts,
    validate: () => validateAdSetCopy(plan, targetCampaignId),
    apply: async () => {
      try {
        await applyAdSetCopy(plan, targetCampaignId, created);
        return created;
      } catch (err) {
        if (err instanceof Error && created.length > 0) {
          err.message += ` — stopped part-way. Already made (PAUSED): ${JSON.stringify(created)}.`;
        }
        throw err;
      }
    },
    warnings: [
      ...plan.ads.flatMap((a) => a.warnings),
      "Everything is created PAUSED. In a campaign with a campaign budget, a second live ad set splits the same budget.",
    ],
  });
  if (result.status === "success") result.created = { adSet: created[0] };
  return result;
}

// --- Media uploads ----------------------------------------------------------------------------

export type UploadMediaInput = { kind: "video" | "image"; url: string; name?: string };

/**
 * Puts a video or an image into the ad account's library from a public link, for create_ad
 * (videoId) or as a video thumbnail (thumbnailImageHash). Meta downloads videos itself; images are
 * downloaded here (up to 8 MB) and sent as bytes. Uploading shows nothing to anyone.
 */
export async function uploadMedia(input: UploadMediaInput, opts: WriteOpts) {
  if (!/^https:\/\//.test(input.url)) throw new AdsManageError("Pass an https:// link Meta can download.");
  const account = dedicatedAccount();
  assertWritableAdAccount(account);
  if (!opts.confirm) {
    return {
      status: "preview" as const,
      after: { kind: input.kind, url: input.url, name: input.name },
      note: "Uploading only adds the file to the ad account's library; nothing is shown to anyone.",
    };
  }
  await assertWritesEnabled();
  if (input.kind === "video") {
    const made = await metaPost<{ id: string }>(`${account}/advideos`, { file_url: input.url, name: input.name ?? "TNLU ad video" }, "apply");
    let status: unknown = "processing";
    for (let i = 0; i < 24; i++) {
      const video = await graphRequest<{ status?: { video_status?: string } }>(made.id, { params: { fields: "status" } });
      status = video.status?.video_status ?? status;
      if (status === "ready" || status === "error") break;
      await sleep(5000);
    }
    await logWriteAction({
      actor: opts.actor || ACTOR_FALLBACK,
      actionType: "upload_ad_video",
      targetType: "video",
      targetId: made.id,
      adAccountId: account,
      requestedPayload: input,
      metaResponse: { id: made.id, status },
      status: "success",
      dryRun: false,
      confirmed: true,
    }).catch(() => undefined);
    return {
      status: "success" as const,
      created: { videoId: made.id, processing: status },
      note: status === "ready" ? "Ready: pass it as videoId." : "Meta is still processing it; create_ad works once it is ready (a few minutes).",
    };
  }
  // Public internet only: the link may come from text the owner didn't write (see publicFetch.ts).
  let bytes: Buffer;
  try {
    ({ bytes } = await fetchPublicBytes(input.url, { maxBytes: 8 * 1024 * 1024 }));
  } catch (err) {
    throw new AdsManageError(`Could not download the image: ${err instanceof Error ? err.message : String(err)}`);
  }
  const made = await metaPost<{ images: Record<string, { hash: string; url?: string }> }>(
    `${account}/adimages`,
    { bytes: bytes.toString("base64") },
    "apply",
  );
  const image = Object.values(made.images)[0];
  await logWriteAction({
    actor: opts.actor || ACTOR_FALLBACK,
    actionType: "upload_ad_image",
    targetType: "image",
    targetId: image.hash,
    adAccountId: account,
    requestedPayload: input,
    metaResponse: image,
    status: "success",
    dryRun: false,
    confirmed: true,
  }).catch(() => undefined);
  return { status: "success" as const, created: { imageHash: image.hash, url: image.url } };
}

// --- Live reads -------------------------------------------------------------------------------

type InsightRow = Record<string, unknown> & {
  spend?: string;
  impressions?: string;
  reach?: string;
  clicks?: string;
  actions?: { action_type: string; value: string }[];
};

const CHAT_ACTION = "onsite_conversion.messaging_conversation_started_7d";

/** Meta's insight row in the words the owner uses: spend, chats, cost per chat. */
export function summarizeInsight(row: InsightRow) {
  const action = (type: string) => Number(row.actions?.find((a) => a.action_type === type)?.value ?? 0);
  const spend = Number(row.spend ?? 0);
  const chats = action(CHAT_ACTION);
  const impressions = Number(row.impressions ?? 0);
  const clicks = Number(row.clicks ?? 0);
  const summary: Record<string, unknown> = {};
  for (const key of ["campaign_id", "campaign_name", "adset_id", "adset_name", "ad_id", "ad_name", "age", "gender", "publisher_platform", "date_start", "date_stop"]) {
    if (row[key] !== undefined) summary[key] = row[key];
  }
  return {
    ...summary,
    spendUsd: Math.round(spend * 100) / 100,
    impressions,
    reach: Number(row.reach ?? 0),
    frequency: row.frequency !== undefined ? Number(row.frequency) : undefined,
    clicks,
    ctrPct: impressions ? Math.round((clicks / impressions) * 10_000) / 100 : 0,
    cpmUsd: row.cpm !== undefined ? Math.round(Number(row.cpm) * 100) / 100 : undefined,
    chats,
    costPerChatUsd: chats ? Math.round((spend / chats) * 100) / 100 : null,
    replies: action("onsite_conversion.messaging_first_reply"),
  };
}

export type InsightsInput = {
  /** A campaign, ad set or ad id; omitted = TNLU's campaigns in the account. */
  objectId?: string;
  level?: Level;
  datePreset?: "today" | "yesterday" | "last_3d" | "last_7d" | "last_14d" | "last_30d" | "this_month" | "last_month" | "maximum";
  breakdown?: "age" | "gender" | "age_gender" | "publisher_platform";
  /** One row per day instead of one total. */
  daily?: boolean;
};

// Paging. One Graph page holds at most PAGE_LIMIT rows; a reply never reads more than MAX_PAGES, so a
// breakdown over "maximum" can't run past the tool call's time limit, and says so when it stopped early.
const PAGE_LIMIT = 200;
const MAX_PAGES = 10;

type GraphPage<T> = { data: T[]; paging?: { next?: string; cursors?: { after?: string } } };

/**
 * Every page of a Graph list, following its `after` cursors (as delivery.ts listLive does), up to
 * maxPages (exported for tests). truncated: Meta had more than was read, so a sum over `rows` is
 * not the whole.
 */
export async function readPages<T>(
  fetchPage: (after: string | undefined) => Promise<GraphPage<T>>,
  maxPages = MAX_PAGES,
): Promise<{ rows: T[]; truncated: boolean }> {
  const rows: T[] = [];
  let after: string | undefined;
  for (let page = 1; ; page++) {
    const result = await fetchPage(after);
    rows.push(...result.data);
    if (!result.paging?.next || result.data.length === 0) return { rows, truncated: false };
    after = result.paging.cursors?.after;
    // A next page without a cursor can't be followed: say it is incomplete rather than guess.
    if (!after || page >= maxPages) return { rows, truncated: true };
  }
}

function graphPages<T>(path: string, params: Record<string, string | number>) {
  return (after: string | undefined) =>
    graphRequest<GraphPage<T>>(path, { params: { ...params, limit: PAGE_LIMIT, ...(after ? { after } : {}) } });
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * get_live_ad_results' reply from every row read (exported for tests). Pure. With `tnlu`, the rows
 * are the whole shared account's: other businesses' spend is one reconciling number.
 */
export function summarizeInsightRows(fetched: readonly InsightRow[], tnlu: ReadonlySet<string> | null, read: { datePreset: string; truncated: boolean }) {
  const data = tnlu ? fetched.filter((r) => tnlu.has(String(r.campaign_id))) : fetched;
  const otherBusinessesSpendUsd = tnlu
    ? round2(fetched.filter((r) => !tnlu.has(String(r.campaign_id))).reduce((sum, r) => sum + Number(r.spend ?? 0), 0))
    : undefined;
  const rowsOut = data.map(summarizeInsight);
  const sum = (key: "spendUsd" | "impressions" | "clicks" | "chats" | "replies") =>
    rowsOut.reduce((total, row) => total + (row[key] as number), 0);
  const spendTotal = round2(sum("spendUsd"));
  const chatsTotal = sum("chats");
  const impressionsTotal = sum("impressions");
  const total = {
    spendUsd: spendTotal,
    impressions: impressionsTotal,
    clicks: sum("clicks"),
    ctrPct: impressionsTotal ? Math.round((sum("clicks") / impressionsTotal) * 10_000) / 100 : 0,
    chats: chatsTotal,
    costPerChatUsd: chatsTotal ? round2(spendTotal / chatsTotal) : null,
    replies: sum("replies"),
    // Inside total on purpose: when the reply is cut to fit, result.ts replaces a top-level `truncated`.
    ...(read.truncated ? { truncated: true } : {}),
  };
  return {
    source: "live Meta insights (not the synced mirror); spend in US dollars",
    datePreset: read.datePreset,
    total,
    ...(read.truncated
      ? {
          note:
            `Meta has more rows than one call reads (${MAX_PAGES * PAGE_LIMIT}): total covers only those, so it is too low. ` +
            "Narrow it: objectId, a shorter datePreset, or no breakdown/daily.",
        }
      : {}),
    rows: rowsOut,
    ...(otherBusinessesSpendUsd !== undefined ? { otherBusinessesSpendUsd } : {}),
  };
}

export async function liveInsights(input: InsightsInput) {
  const level = input.level ?? (input.objectId ? undefined : "campaign");
  const breakdowns =
    input.breakdown === "age_gender" ? "age,gender" : input.breakdown === "publisher_platform" ? "publisher_platform" : input.breakdown;
  const params: Record<string, string | number> = {
    fields: "campaign_id,campaign_name,adset_id,adset_name,ad_id,ad_name,spend,impressions,reach,frequency,clicks,cpm,actions",
    date_preset: input.datePreset ?? "today",
  };
  if (level) params.level = level;
  if (breakdowns) params.breakdowns = breakdowns;
  if (input.daily) params.time_increment = 1;
  const path = `${input.objectId ?? dedicatedAccount()}/insights`;
  const { rows, truncated } = await readPages(graphPages<InsightRow>(path, params));
  const tnlu = input.objectId ? null : tnluCampaignSet((await accountAdsRecent()).ads, await loadCampaignScope());
  return summarizeInsightRows(rows, tnlu, { datePreset: input.datePreset ?? "today", truncated });
}

// --- Whose campaign is it: the account's ads, live ----------------------------------------------

/** One ad of the shared account, as get_today and get_live_ad_results need it. */
export type AccountAd = { id: string; name: string; status: string; effectiveStatus: string; campaignId: string; story: string | null };

/**
 * Every documented ad effective_status. The /ads edge leaves ARCHIVED and DELETED ads out unless
 * they are asked for, and a past day's spend is still theirs; every other value must be listed too,
 * or the filter would drop those ads.
 */
const ALL_AD_STATUSES = [
  "ACTIVE",
  "PAUSED",
  "DELETED",
  "PENDING_REVIEW",
  "DISAPPROVED",
  "PREAPPROVED",
  "PENDING_BILLING_INFO",
  "CAMPAIGN_PAUSED",
  "ARCHIVED",
  "ADSET_PAUSED",
  "IN_PROCESS",
  "WITH_ISSUES",
];

const ACCOUNT_AD_FIELDS = "id,name,status,effective_status,campaign_id,creative{effective_object_story_id}";

type RawAccountAd = {
  id: string;
  name?: string;
  status?: string;
  effective_status?: string;
  campaign_id?: string;
  creative?: { effective_object_story_id?: string };
};

/** Meta refused the status filter once: every later read goes straight to the default edge. */
let statusFilterRefused = false;

async function readAccountAdsFromMeta(): Promise<{ ads: AccountAd[]; truncated: boolean }> {
  const path = `${dedicatedAccount()}/ads`;
  const plainEdge = () => readPages(graphPages<RawAccountAd>(path, { fields: ACCOUNT_AD_FIELDS }));
  let read: { rows: RawAccountAd[]; truncated: boolean };
  if (statusFilterRefused) {
    read = await plainEdge();
  } else {
    try {
      read = await readPages(graphPages<RawAccountAd>(path, { fields: ACCOUNT_AD_FIELDS, effective_status: JSON.stringify(ALL_AD_STATUSES) }));
    } catch (err) {
      // The status filter is not checked against the live account (2026-11-03). If Meta refuses the
      // filter itself, read the default edge as before; archived campaigns then come from the synced
      // ads (tnluCampaignSet). A rate limit or a dead token would fail the same way: those are thrown.
      if (graphErrorKind(err) !== "graph") throw err;
      read = await plainEdge();
      statusFilterRefused = true;
      console.warn(
        `[meta/adsManage] Meta refused the ads effective_status filter (${describeError(err)}); reading the default ` +
          "edge from now on, so archived ads count only through the synced copy.",
      );
    }
  }
  return {
    ads: read.rows.map((ad) => ({
      id: ad.id,
      name: ad.name ?? "",
      status: ad.status ?? "",
      effectiveStatus: ad.effective_status ?? "",
      campaignId: ad.campaign_id ?? "",
      story: ad.creative?.effective_object_story_id ?? null,
    })),
    truncated: read.truncated,
  };
}

/**
 * How long a live read of the account's ads may answer "whose campaign is this?" again. Which Page
 * a campaign's ads run for changes rarely, and every read draws on the dev-tier ad-account quota the
 * owner's pause and budget writes need. What is delivering is never answered from it.
 */
export const AD_LIST_TTL_MS = 5 * 60_000;

let adListMemo: { account: string; at: number; value: { ads: AccountAd[]; truncated: boolean } } | null = null;

/** Every ad in the dedicated account (archived ones too), read live now; refreshes accountAdsRecent's memo. */
export async function readAccountAds(): Promise<{ ads: AccountAd[]; truncated: boolean }> {
  const account = dedicatedAccount();
  const value = await readAccountAdsFromMeta();
  adListMemo = { account, at: Date.now(), value };
  return value;
}

/** The same list from a live read at most AD_LIST_TTL_MS old (in-process), else a fresh read. */
export async function accountAdsRecent(now = Date.now()): Promise<{ ads: AccountAd[]; truncated: boolean }> {
  const account = dedicatedAccount();
  if (adListMemo && adListMemo.account === account && now - adListMemo.at < AD_LIST_TTL_MS) return adListMemo.value;
  return readAccountAds();
}

/** The synced side of TNLU scope: the owner's overrides, the synced ads and TNLU's Page. */
export type CampaignScope = {
  overrides: ReadonlyMap<string, boolean | null>;
  mirrorAds: readonly { campaignId: string; story: string | null }[];
  pageId: string | null;
};

/** Read every call (cheap), so an override set in /settings counts at once, memo or not. */
export async function loadCampaignScope(): Promise<CampaignScope> {
  const [campaigns, ads] = await Promise.all([
    prisma.campaign.findMany({ select: { campaignId: true, manualOverride: true } }),
    prisma.ad.findMany({ select: { campaignId: true, postId: true } }),
  ]);
  return {
    overrides: new Map(campaigns.map((c) => [c.campaignId, c.manualOverride])),
    mirrorAds: ads.map((ad) => ({ campaignId: ad.campaignId, story: ad.postId })),
    pageId: process.env.META_PAGE_ID?.trim() || null,
  };
}

/**
 * TNLU's campaigns in the shared ad account, for get_live_ad_results and get_today alike: the owner's
 * manualOverride wins; otherwise a campaign is TNLU's unless one of its ads runs for another Page.
 * Ads come live from Meta; a campaign Meta lists no ad for any more falls back to its synced ads
 * (Home's split_part(postId) rule), so a past campaign's spend isn't handed to another business.
 * Only synced ads that name a post count there: one without a post is unattributed on Home, so it
 * must not make an unknown campaign TNLU's. Pure.
 */
export function tnluCampaignSet(liveAds: readonly { campaignId: string; story: string | null }[], scope: CampaignScope): Set<string> {
  if (!scope.pageId) throw new Error("META_PAGE_ID is not set, so TNLU's campaigns can't be told apart from other businesses'.");
  const listed = new Set(liveAds.map((ad) => ad.campaignId));
  const ads = [...liveAds, ...scope.mirrorAds.filter((ad) => !listed.has(ad.campaignId) && ad.story)];
  const ids = new Set<string>();
  const foreign = new Set<string>();
  for (const ad of ads) {
    if (ad.story && ad.story.split("_")[0] !== scope.pageId) foreign.add(ad.campaignId);
    else ids.add(ad.campaignId);
  }
  for (const id of foreign) ids.delete(id);
  for (const [id, value] of scope.overrides) {
    if (value === true) ids.add(id);
    if (value === false) ids.delete(id);
  }
  return ids;
}

type TargetingSummary = {
  where?: unknown;
  ages?: string;
  gender?: string;
  placements?: string;
  advantageAudience?: boolean;
};

export function summarizeTargeting(targeting: Targeting | undefined): TargetingSummary {
  if (!targeting) return {};
  const genders = targeting.genders;
  const geo = targeting.geo_locations ?? {};
  return {
    where: {
      ...(geo.countries ? { countries: geo.countries } : {}),
      ...(geo.cities ? { cities: (geo.cities as { name?: string; key: string; radius?: number }[]).map((c) => `${c.name ?? c.key}${c.radius ? ` +${c.radius}km` : ""}`) } : {}),
      ...(geo.regions ? { regions: (geo.regions as { name?: string; key: string }[]).map((r) => r.name ?? r.key) } : {}),
    },
    ages: `${targeting.age_min ?? 18}-${targeting.age_max ?? 65}${Array.isArray(targeting.age_range) ? ` (suggested ${(targeting.age_range as number[]).join("-")})` : ""}`,
    gender: !genders || genders.length === 0 || genders.length === 2 ? "all" : genders[0] === 1 ? "men" : "women",
    placements: targeting.publisher_platforms ? targeting.publisher_platforms.join(", ") : "Advantage+ (all)",
    advantageAudience: targeting.targeting_automation?.advantage_audience === 1,
  };
}

/** The whole campaign as it is on Meta right now: settings, audience, ads, texts and greeting. */
export async function inspectCampaign(campaignId: string) {
  const campaign = await graphRequest<Record<string, unknown> & { account_id?: string }>(campaignId, {
    params: {
      fields:
        "id,name,objective,status,effective_status,daily_budget,lifetime_budget,budget_remaining,bid_strategy,spend_cap,start_time,stop_time,created_time,account_id",
    },
  });
  assertCampaignInScope(campaign.account_id);
  const adSets = await graphRequest<{ data: (AdSetLive & Record<string, unknown>)[] }>(`${campaignId}/adsets`, {
    params: {
      fields: "id,name,status,effective_status,optimization_goal,destination_type,daily_budget,lifetime_budget,start_time,end_time,targeting",
      limit: 50,
    },
  });
  const ads = await graphRequest<{ data: (Record<string, unknown> & { creative?: { id: string; object_story_spec?: StorySpec; effective_object_story_id?: string } })[] }>(
    `${campaignId}/ads`,
    {
      params: {
        fields:
          "id,name,status,effective_status,adset_id,preview_shareable_link,issues_info,ad_review_feedback,creative{id,object_story_spec,effective_object_story_id}",
        limit: 100,
      },
    },
  );
  let owner = "tnlu";
  try {
    await assertTnluCampaign(campaignId);
  } catch {
    owner = "another business (read-only from here)";
  }
  return {
    source: "live Meta (not the synced mirror); budgets in US cents",
    owner,
    campaign,
    adSets: adSets.data.map((adSet) => ({
      id: adSet.id,
      name: adSet.name,
      status: adSet.status,
      effectiveStatus: adSet.effective_status,
      optimizationGoal: adSet.optimization_goal,
      destination: adSet.destination_type,
      dailyBudget: adSet.daily_budget,
      lifetimeBudget: adSet.lifetime_budget,
      startTime: adSet.start_time,
      endTime: adSet.end_time,
      audience: summarizeTargeting(adSet.targeting),
    })),
    ads: ads.data.map((ad) => {
      const spec = ad.creative?.object_story_spec;
      return {
        id: ad.id,
        name: ad.name,
        adSetId: ad.adset_id,
        status: ad.status,
        effectiveStatus: ad.effective_status,
        previewLink: ad.preview_shareable_link,
        issues: ad.issues_info,
        reviewFeedback: ad.ad_review_feedback,
        post: ad.creative?.effective_object_story_id,
        videoId: spec?.video_data?.video_id,
        headline: spec?.video_data?.title ?? spec?.link_data?.name,
        bodyText: spec?.video_data?.message ?? spec?.link_data?.message,
        messengerTemplate: describeWelcomeMessage(spec?.video_data?.page_welcome_message ?? spec?.link_data?.page_welcome_message),
        instagram: Boolean(spec?.instagram_user_id),
      };
    }),
  };
}

export type TargetingSearchInput = { kind: "city" | "region" | "country" | "interest"; query: string; countryCode?: string };

export async function searchTargeting(input: TargetingSearchInput) {
  if (input.kind === "interest") {
    const found = await graphRequest<{ data: { id: string; name: string; audience_size_lower_bound?: number; audience_size_upper_bound?: number; path?: string[] }[] }>(
      "search",
      { params: { type: "adinterest", q: input.query, limit: 25 } },
    );
    return { kind: "interest", note: "Interest targeting needs detailed targeting, which these tools don't set; use it for research.", results: found.data };
  }
  const found = await graphRequest<{ data: { key: string; name: string; type: string; region?: string; country_code?: string }[] }>("search", {
    params: {
      type: "adgeolocation",
      q: input.query,
      location_types: JSON.stringify([input.kind]),
      ...(input.kind !== "country" ? { country_code: input.countryCode ?? "GE" } : {}),
      limit: 25,
    },
  });
  return { kind: input.kind, results: found.data.map((r) => ({ key: r.key, name: r.name, type: r.type, region: r.region, country: r.country_code })) };
}

/** Page videos and reels an ad can use, newest first, with what each already ran in. */
export async function listAdMedia(limit = 25) {
  const page = tnluPage();
  const videos = await graphRequest<{ data: { id: string; description?: string; title?: string; created_time: string; length?: number; views?: number; picture?: string }[] }>(
    `${page}/videos`,
    { params: { fields: "id,title,description,created_time,length,views,picture", limit } },
  );
  let reels: { id: string; description?: string; created_time?: string; length?: number }[] = [];
  try {
    const pageToken = await getPageAccessToken(page);
    const found = await graphRequest<{ data: { id: string; description?: string; created_time?: string; length?: number }[] }>(
      `${page}/video_reels`,
      { accessToken: pageToken, params: { fields: "id,description,created_time,length", limit } },
    );
    reels = found.data;
  } catch {
    // Reels need the Page token's read access; plain videos above are enough to build ads.
  }
  const ads = await graphRequest<{ data: { id: string; name: string; status: string; creative?: { object_story_spec?: StorySpec } }[] }>(
    `${dedicatedAccount()}/ads`,
    { params: { fields: "id,name,status,creative{object_story_spec}", limit: 500 } },
  );
  const usedBy = new Map<string, string[]>();
  for (const ad of ads.data) {
    const videoId = ad.creative?.object_story_spec?.video_data?.video_id;
    if (videoId) usedBy.set(videoId, [...(usedBy.get(videoId) ?? []), `${ad.name} (${ad.status})`]);
  }
  const seen = new Set<string>();
  const media = [...videos.data.map((v) => ({ ...v, kind: "video" })), ...reels.map((r) => ({ ...r, kind: "reel" }))]
    .filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)))
    .map((m) => ({
      videoId: m.id,
      kind: m.kind,
      created: m.created_time,
      seconds: m.length ? Math.round(m.length) : undefined,
      views: (m as { views?: number }).views,
      text: ((m as { title?: string }).title || m.description || "").slice(0, 300),
      usedInAds: usedBy.get(m.id) ?? [],
    }));
  return {
    note: "videoId is what create_ad / update_ad_copy take. A new video has to be posted on the TNLU Facebook Page first (Business Suite or the Facebook app).",
    media,
  };
}
