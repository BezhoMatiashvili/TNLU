import { NextRequest, NextResponse } from "next/server";
import { pauseAd, resumeAd } from "@/lib/meta/ads";
import { ScopeViolationError } from "@/lib/meta/scopeGuard";
import { WritesDisabledError } from "@/lib/meta/writeGate";
import { MetaApiError } from "@/lib/meta/client";
import { isAuthorizedRequest, actorFromRequest } from "@/lib/auth/apiAuth";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";

/** pause/resume for one ad directly — dispatched the same way campaigns/[campaignId] is. */
export async function POST(request: NextRequest, ctx: RouteContext<"/api/ads/ads/[adId]">) {
  if (!(await isAuthorizedRequest(request))) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const { adId } = await ctx.params;
  if (!/^\d+$/.test(adId)) {
    return NextResponse.json({ error: "adId must be a numeric Meta object id." }, { status: 400 });
  }

  const body = await request.json().catch(() => ({}));
  const { action, adAccountId, confirm } = body;

  if (typeof adAccountId !== "string") {
    return NextResponse.json({ error: "adAccountId is required." }, { status: 400 });
  }

  const opts = { confirm: confirm === true, actor: actorFromRequest(request) };

  try {
    let result;
    switch (action) {
      case "pause":
        result = await pauseAd(adId, adAccountId, opts);
        break;
      case "resume":
        result = await resumeAd(adId, adAccountId, opts);
        break;
      default:
        return NextResponse.json({ error: "action must be one of: pause, resume." }, { status: 400 });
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
    return unexpectedErrorResponse("ads/ads/[adId]", err, "Could not update the ad.");
  }
}
