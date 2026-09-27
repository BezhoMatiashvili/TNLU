import { NextRequest, NextResponse } from "next/server";
import { analyzeAd } from "@/lib/competitors/analyze";
import { isUuid } from "@/lib/inventory/images";

/**
 * Re-runs Gemini + Jev on one ad now (10-30s). Uses the media URLs from the ad's last sighting —
 * Meta's links expire within days, so an ad not seen recently may be re-read from its text only.
 */
export async function POST(_request: NextRequest, ctx: RouteContext<"/api/competitors/ads/[adId]/analyze">) {
  const { adId } = await ctx.params;
  if (!isUuid(adId)) return NextResponse.json({ error: "Ad not found." }, { status: 404 });
  const res = await analyzeAd(adId);
  if (!res.ok) return NextResponse.json({ error: res.error }, { status: 502 });
  return NextResponse.json({ ok: true });
}
