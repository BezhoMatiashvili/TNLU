const DASHBOARD_URL = process.env.DASHBOARD_URL ?? "http://127.0.0.1:3000";

/**
 * A non-2xx dashboard reply. `status` lets a tool tell "route not deployed here" (404) from a
 * refusal; `body` keeps whatever else the route answered (e.g. the id of a job already running).
 */
export class DashboardApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly hasErrorBody: boolean,
    readonly body: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/**
 * The dashboard did not answer in time. The request may still have been applied: callers that
 * can (on/off writes) re-read the live state instead of reporting a plain failure.
 */
export class DashboardTimeoutError extends Error {
  constructor(
    message: string,
    readonly timeoutMs: number,
  ) {
    super(message);
    this.name = "DashboardTimeoutError";
  }
}

/** On/off writes are one Graph call plus an audit row: 60 s is generous and well under the 230 s MCP limit. */
export const STATUS_WRITE_TIMEOUT_MS = 60_000;
/** Everything else (Westore sends, catalog writes) stays under the bridge's 230 s tool-call limit. */
const DEFAULT_TIMEOUT_MS = 200_000;

/**
 * All writes go through the dashboard's own API routes over HTTP,
 * never a direct Marketing API call from this process — one implementation
 * of scope enforcement, the ADS_WRITE_ENABLED double-gate, and the
 * WriteActionLog audit trail, shared by the browser UI and this MCP server.
 * If the dashboard isn't running, this fails with an explicit message
 * instead of hanging. src/proxy.ts lists which routes accept INTERNAL_API_TOKEN.
 */
export async function dashboardRequest(
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<unknown> {
  const internalToken = process.env.INTERNAL_API_TOKEN;
  if (!internalToken) {
    throw new Error("INTERNAL_API_TOKEN is not set in .env.");
  }

  let response: Response;
  try {
    response = await fetch(`${DASHBOARD_URL}${path}`, {
      method,
      headers: { "Content-Type": "application/json", "x-internal-api-token": internalToken },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
      throw new DashboardTimeoutError(
        `The dashboard did not answer ${method} ${path} within ${Math.round(timeoutMs / 1000)} s; the request may or may not have been applied.`,
        timeoutMs,
      );
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Could not reach the dashboard at ${DASHBOARD_URL} — is it running (\`npm run dev\` or \`npm run start\`)? (${message})`,
    );
  }

  const json = (await response.json().catch(() => ({}))) as { error?: string } & Record<string, unknown>;
  if (!response.ok) {
    throw new DashboardApiError(json.error ?? `Dashboard returned HTTP ${response.status}`, response.status, Boolean(json.error), json);
  }
  return json;
}

function callDashboardApi(path: string, body: unknown, timeoutMs?: number): Promise<unknown> {
  return dashboardRequest("POST", path, body, timeoutMs);
}

export type CreateCampaignArgs = {
  adAccountId: string;
  name: string;
  objective: string;
  specialAdCategories: string[];
  confirm?: boolean;
};

export function createCampaignTool(args: CreateCampaignArgs) {
  return callDashboardApi("/api/ads/campaigns", args);
}

export function pauseCampaignTool(campaignId: string, adAccountId: string, confirm: boolean) {
  return callDashboardApi(`/api/ads/campaigns/${campaignId}`, { action: "pause", adAccountId, confirm }, STATUS_WRITE_TIMEOUT_MS);
}

export function resumeCampaignTool(campaignId: string, adAccountId: string, confirm: boolean) {
  return callDashboardApi(`/api/ads/campaigns/${campaignId}`, { action: "resume", adAccountId, confirm }, STATUS_WRITE_TIMEOUT_MS);
}

export type DuplicateAdArgs = {
  adAccountId: string;
  sourceAdId: string;
  name: string;
  bodyText: string;
  adsetId?: string;
  confirm?: boolean;
};

/**
 * Duplicates an existing ad's creative (video/link attachment carries over
 * untouched) with new body copy, then creates a new PAUSED ad pointing at it —
 * the ad/creative creation this MCP was missing alongside create_campaign.
 */
export function duplicateAdTool(args: DuplicateAdArgs) {
  return callDashboardApi("/api/ads/ads", args);
}

/** Live read of one ad's creative (video id / link, page id, current body copy). */
export function inspectAdTool(adId: string) {
  return callDashboardApi("/api/ads/ads/inspect", { adId });
}

/** Pauses one ad directly — the companion to duplicate_ad for retiring the ad it replaced. */
export function pauseAdTool(adId: string, adAccountId: string, confirm: boolean) {
  return callDashboardApi(`/api/ads/ads/${adId}`, { action: "pause", adAccountId, confirm }, STATUS_WRITE_TIMEOUT_MS);
}

/** Activates one ad directly — duplicate_ad always creates its new ad PAUSED, this is the step to launch it. */
export function resumeAdTool(adId: string, adAccountId: string, confirm: boolean) {
  return callDashboardApi(`/api/ads/ads/${adId}`, { action: "resume", adAccountId, confirm }, STATUS_WRITE_TIMEOUT_MS);
}

export function updateBudgetTool(
  campaignId: string,
  adAccountId: string,
  dailyBudget: number,
  confirm: boolean,
) {
  return callDashboardApi(`/api/ads/campaigns/${campaignId}`, { action: "budget", adAccountId, dailyBudget, confirm });
}

export function updateLifetimeBudgetTool(
  campaignId: string,
  adAccountId: string,
  lifetimeBudget: number,
  confirm: boolean,
) {
  return callDashboardApi(`/api/ads/campaigns/${campaignId}`, {
    action: "lifetime_budget",
    adAccountId,
    lifetimeBudget,
    confirm,
  });
}

// --- Sales & stock -----------------------------------------------------------

/**
 * Adjust stock. Exactly one of setTo (an absolute count, "I counted 12") or delta (a
 * relative change, "3 arrived") — the dashboard route applies it through the same
 * ledger writer the bot's sales use, so nothing here can move a number without
 * recording why.
 */
export function adjustStockTool(args: {
  sku: string;
  setTo?: number;
  delta?: number;
  reason?: string;
  note?: string;
}) {
  return callDashboardApi("/api/sales/stock", args);
}
