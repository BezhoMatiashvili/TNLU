import { NextRequest, NextResponse } from "next/server";
import { AdDuplicationError, duplicateAd } from "@/lib/meta/ads";
import { ScopeViolationError } from "@/lib/meta/scopeGuard";
import { WritesDisabledError } from "@/lib/meta/writeGate";
import { MetaApiError } from "@/lib/meta/client";
import { isAuthorizedRequest, actorFromRequest } from "@/lib/auth/apiAuth";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";

/**
 * Creates a new ad by duplicating an existing one's creative (video/link
 * attachment carries over untouched) with new body copy — the ad/creative
 * creation capability the campaign-only write surface was missing.
 */
export async function POST(request: NextRequest) {
  if (!(await isAuthorizedRequest(request))) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const body = await request.json().catch(() => ({}));
  const { adAccountId, sourceAdId, name, bodyText, adsetId, confirm } = body;

  if (
    typeof adAccountId !== "string" ||
    typeof sourceAdId !== "string" ||
    typeof name !== "string" ||
    typeof bodyText !== "string"
  ) {
    return NextResponse.json(
      { error: "adAccountId, sourceAdId, name, and bodyText (strings) are required." },
      { status: 400 },
    );
  }
  if (adsetId !== undefined && typeof adsetId !== "string") {
    return NextResponse.json({ error: "adsetId, if given, must be a string." }, { status: 400 });
  }

  try {
    const result = await duplicateAd(
      { adAccountId, sourceAdId, name, bodyText, adsetId },
      { confirm: confirm === true, actor: actorFromRequest(request) },
    );
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof AdDuplicationError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    if (err instanceof ScopeViolationError) {
      return NextResponse.json({ error: err.message }, { status: 403 });
    }
    if (err instanceof WritesDisabledError) {
      return NextResponse.json({ error: err.message }, { status: 409 });
    }
    if (err instanceof MetaApiError) {
      return NextResponse.json({ error: err.message }, { status: 502 });
    }
    return unexpectedErrorResponse("ads/ads", err, "Could not create the ad.");
  }
}
