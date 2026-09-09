import { NextRequest, NextResponse } from "next/server";
import { pauseCampaign, resumeCampaign, updateCampaignBudget, updateCampaignLifetimeBudget } from "@/lib/meta/ads";
import { ScopeViolationError } from "@/lib/meta/scopeGuard";
import { WritesDisabledError } from "@/lib/meta/writeGate";
import { MetaApiError } from "@/lib/meta/client";
import { isAuthorizedRequest, actorFromRequest } from "@/lib/auth/apiAuth";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";

/**
 * One dynamic route dispatching by `action` rather than three near-identical
 * route files — pause/resume/budget-update share the same auth check, the
 * same WriteResult shape, and the same error-mapping, only the underlying
 * lib/meta/ads.ts function called differs.
 */
export async function POST(request: NextRequest, ctx: RouteContext<"/api/ads/campaigns/[campaignId]">) {
  if (!(await isAuthorizedRequest(request))) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const { campaignId } = await ctx.params;
  if (!/^\d+$/.test(campaignId)) {
    return NextResponse.json({ error: "campaignId must be a numeric Meta object id." }, { status: 400 });
  }

  const body = await request.json().catch(() => ({}));
  const { action, adAccountId, confirm, dailyBudget, lifetimeBudget } = body;

  if (typeof adAccountId !== "string") {
    return NextResponse.json({ error: "adAccountId is required." }, { status: 400 });
  }

  const opts = { confirm: confirm === true, actor: actorFromRequest(request) };

  try {
    let result;
    switch (action) {
      case "pause":
        result = await pauseCampaign(campaignId, adAccountId, opts);
        break;
      case "resume":
        result = await resumeCampaign(campaignId, adAccountId, opts);
        break;
      case "budget":
        if (typeof dailyBudget !== "number" || !Number.isFinite(dailyBudget) || dailyBudget <= 0) {
          return NextResponse.json(
            { error: "dailyBudget (positive number, minor currency units) is required for action=budget." },
            { status: 400 },
          );
        }
        result = await updateCampaignBudget(campaignId, adAccountId, dailyBudget, opts);
        break;
      case "lifetime_budget":
        if (typeof lifetimeBudget !== "number" || !Number.isFinite(lifetimeBudget) || lifetimeBudget <= 0) {
          return NextResponse.json(
            { error: "lifetimeBudget (positive number, minor currency units) is required for action=lifetime_budget." },
            { status: 400 },
          );
        }
        result = await updateCampaignLifetimeBudget(campaignId, adAccountId, lifetimeBudget, opts);
        break;
      default:
        return NextResponse.json(
          { error: "action must be one of: pause, resume, budget, lifetime_budget." },
          { status: 400 },
        );
    }
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof ScopeViolationError) {
      return NextResponse.json({ error: err.message }, { status: 403 });
    }
    if (err instanceof WritesDisabledError) {
      return NextResponse.json({ error: err.message }, { status: 409 });
    }
    if (err instanceof MetaApiError) {
      return NextResponse.json({ error: err.message }, { status: 502 });
    }
    return unexpectedErrorResponse("ads/campaigns/[campaignId]", err, "Could not update the campaign.");
  }
}
