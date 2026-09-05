export class ScopeViolationError extends Error {
  constructor(adAccountId: string, dedicatedAccountId: string) {
    super(
      `Writes are restricted to the dedicated TNLU ad account (${dedicatedAccountId}); ` +
        `${adAccountId} is read-only in this system and can never be targeted by a write.`,
    );
    this.name = "ScopeViolationError";
  }
}

/**
 * The one and only gate deciding whether a write may target a given ad account.
 * Every write function in lib/meta/ads.ts calls this FIRST, before any other
 * logic (including the ADS_WRITE_ENABLED double-gate) — so a request against
 * the shared account (act_995337865380471) is rejected by us, logged as ours,
 * rather than surfacing as a bare Meta 403 (it isn't even a Business Asset of
 * this System User, so Meta would reject it too — but that must never be the
 * only line of defense).
 */
export function assertWritableAdAccount(adAccountId: string): void {
  const dedicatedAccountId = process.env.META_DEDICATED_AD_ACCOUNT_ID;
  if (!dedicatedAccountId) {
    throw new Error("META_DEDICATED_AD_ACCOUNT_ID is not set in .env.");
  }
  if (adAccountId !== dedicatedAccountId) {
    throw new ScopeViolationError(adAccountId, dedicatedAccountId);
  }
}

/**
 * assertWritableAdAccount only validates the ad-account id the caller *claims*
 * to be writing to — it never confirms the campaign being mutated actually
 * belongs to that account. Without this second check, a caller could pass the
 * dedicated account id to clear the first guard while supplying a campaignId
 * from a different account, leaving Meta's own permission model as the only
 * real backstop for that mismatch. Graph API returns a campaign's account_id
 * without the "act_" prefix used everywhere else in this app, hence the
 * normalization before comparing.
 */
export function assertCampaignInScope(campaignAccountId: string | undefined): void {
  const dedicatedAccountId = process.env.META_DEDICATED_AD_ACCOUNT_ID;
  if (!dedicatedAccountId) {
    throw new Error("META_DEDICATED_AD_ACCOUNT_ID is not set in .env.");
  }
  const normalized = campaignAccountId ? `act_${campaignAccountId}` : "(unknown account)";
  if (normalized !== dedicatedAccountId) {
    throw new ScopeViolationError(normalized, dedicatedAccountId);
  }
}
