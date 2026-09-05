import { test } from "node:test";
import assert from "node:assert/strict";
import { assertCampaignInScope, assertWritableAdAccount, ScopeViolationError } from "./scopeGuard";

const DEDICATED = "act_995337865380471";

test("assertCampaignInScope accepts a campaign whose account_id matches the dedicated account", () => {
  process.env.META_DEDICATED_AD_ACCOUNT_ID = DEDICATED;
  assert.doesNotThrow(() => assertCampaignInScope("995337865380471"));
});

test("assertCampaignInScope rejects a campaign that actually belongs to a different ad account", () => {
  // This is the exact gap the fix closes: a caller could pass the dedicated
  // adAccountId to clear assertWritableAdAccount while targeting a campaignId
  // from a different account. assertCampaignInScope checks the campaign's own
  // Graph-reported account_id, independent of what the caller claimed.
  process.env.META_DEDICATED_AD_ACCOUNT_ID = DEDICATED;
  assert.throws(() => assertCampaignInScope("111111111111111"), ScopeViolationError);
});

test("assertCampaignInScope rejects when Graph returned no account_id at all", () => {
  process.env.META_DEDICATED_AD_ACCOUNT_ID = DEDICATED;
  assert.throws(() => assertCampaignInScope(undefined), ScopeViolationError);
});

test("assertWritableAdAccount regression guard: still rejects a non-dedicated ad account", () => {
  process.env.META_DEDICATED_AD_ACCOUNT_ID = DEDICATED;
  assert.throws(() => assertWritableAdAccount("act_111111111111111"), ScopeViolationError);
  assert.doesNotThrow(() => assertWritableAdAccount(DEDICATED));
});
