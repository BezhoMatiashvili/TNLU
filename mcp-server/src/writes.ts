const DASHBOARD_URL = process.env.DASHBOARD_URL ?? "http://127.0.0.1:3000";

/**
 * All writes go through the dashboard's own /api/ads/* routes over HTTP,
 * never a direct Marketing API call from this process — one implementation
 * of scope enforcement, the ADS_WRITE_ENABLED double-gate, and the
 * WriteActionLog audit trail, shared by the browser UI and this MCP server.
 * If the dashboard isn't running, this fails with an explicit message
 * instead of hanging.
 */
async function callAdsApi(path: string, body: unknown): Promise<unknown> {
  const internalToken = process.env.INTERNAL_API_TOKEN;
  if (!internalToken) {
    throw new Error("INTERNAL_API_TOKEN is not set in .env.");
  }

  let response: Response;
  try {
    response = await fetch(`${DASHBOARD_URL}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-internal-api-token": internalToken },
      body: JSON.stringify(body),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Could not reach the dashboard at ${DASHBOARD_URL} — is it running (\`npm run dev\` or \`npm run start\`)? (${message})`,
    );
  }

  const json = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) {
    throw new Error(json.error ?? `Dashboard returned HTTP ${response.status}`);
  }
  return json;
}

export type CreateCampaignArgs = {
  adAccountId: string;
  name: string;
  objective: string;
  specialAdCategories: string[];
  confirm?: boolean;
};

export function createCampaignTool(args: CreateCampaignArgs) {
  return callAdsApi("/api/ads/campaigns", args);
}

export function pauseCampaignTool(campaignId: string, adAccountId: string, confirm: boolean) {
  return callAdsApi(`/api/ads/campaigns/${campaignId}`, { action: "pause", adAccountId, confirm });
}

export function resumeCampaignTool(campaignId: string, adAccountId: string, confirm: boolean) {
  return callAdsApi(`/api/ads/campaigns/${campaignId}`, { action: "resume", adAccountId, confirm });
}

export function updateBudgetTool(
  campaignId: string,
  adAccountId: string,
  dailyBudget: number,
  confirm: boolean,
) {
  return callAdsApi(`/api/ads/campaigns/${campaignId}`, { action: "budget", adAccountId, dailyBudget, confirm });
}
