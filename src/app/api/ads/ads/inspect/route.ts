import { NextRequest, NextResponse } from "next/server";
import { inspectAd } from "@/lib/meta/ads";
import { MetaApiError } from "@/lib/meta/client";
import { isAuthorizedRequest } from "@/lib/auth/apiAuth";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";

/**
 * Live read of one ad's creative (video/link attachment, current body copy) —
 * not restricted to the dedicated account and not write-gated, since it can't
 * mutate anything. Exists because the synced Ad table only keeps creativeId,
 * never the object_story_spec needed to plan a duplicate_ad call.
 */
export async function POST(request: NextRequest) {
  if (!(await isAuthorizedRequest(request))) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const body = await request.json().catch(() => ({}));
  const { adId } = body;
  if (typeof adId !== "string") {
    return NextResponse.json({ error: "adId (string) is required." }, { status: 400 });
  }

  try {
    const result = await inspectAd(adId);
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof MetaApiError) {
      return NextResponse.json({ error: err.message }, { status: 502 });
    }
    return unexpectedErrorResponse("ads/ads/inspect", err, "Could not read the ad.");
  }
}
