import { NextRequest, NextResponse } from "next/server";
import { createCampaign } from "@/lib/meta/ads";
import { ScopeViolationError } from "@/lib/meta/scopeGuard";
import { WritesDisabledError } from "@/lib/meta/writeGate";
import { MetaApiError } from "@/lib/meta/client";
import { isAuthorizedRequest, actorFromRequest } from "@/lib/auth/apiAuth";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";

export async function POST(request: NextRequest) {
  if (!(await isAuthorizedRequest(request))) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const body = await request.json().catch(() => ({}));
  const { adAccountId, name, objective, specialAdCategories, confirm } = body;

  if (
    typeof adAccountId !== "string" ||
    typeof name !== "string" ||
    typeof objective !== "string" ||
    !Array.isArray(specialAdCategories)
  ) {
    return NextResponse.json(
      { error: "adAccountId, name, objective (strings) and specialAdCategories (array) are required." },
      { status: 400 },
    );
  }

  try {
    const result = await createCampaign(
      { adAccountId, name, objective, specialAdCategories },
      { confirm: confirm === true, actor: actorFromRequest(request) },
    );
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
    return unexpectedErrorResponse("ads/campaigns", err, "Could not create the campaign.");
  }
}
