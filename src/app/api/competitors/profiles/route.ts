import { after, NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { claimProfileRefresh, profileRefreshStatus, profilesDue, refreshProfile, refreshProfiles } from "@/lib/competitors/profiles";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";

const Body = z.union([
  z.object({ pageId: z.string().trim().regex(/^\d{3,25}$/) }),
  z.object({ all: z.literal(true), limit: z.number().int().min(1).max(30).optional() }),
]);

/** ?pageId= → that profile's refresh status (polled while it runs); no pageId → which profiles are due. */
export async function GET(request: NextRequest) {
  const pageId = request.nextUrl.searchParams.get("pageId");
  if (pageId) return NextResponse.json(await profileRefreshStatus(pageId));
  return NextResponse.json({ due: await profilesDue(50) });
}

/**
 * Rewrites one competitor's profile ({ pageId }) or every due one ({ all: true }). The writer takes
 * ~30-60 s per advertiser, so it runs after the response; the status lives in the profile JSON.
 */
export async function POST(request: NextRequest) {
  const parsed = Body.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "Send { pageId } or { all: true }." }, { status: 400 });
  try {
    if ("pageId" in parsed.data) {
      const { pageId } = parsed.data;
      const claim = await claimProfileRefresh(pageId);
      if (claim === "not_found") return NextResponse.json({ error: "Advertiser not found." }, { status: 404 });
      if (claim === "busy") return NextResponse.json({ error: "This profile is already being written." }, { status: 409 });
      after(() => refreshProfile(pageId));
      return NextResponse.json({ ok: true, pageIds: [pageId] }, { status: 202 });
    }
    const limit = parsed.data.limit ?? 5;
    const pageIds = await profilesDue(limit);
    after(() => refreshProfiles(limit));
    return NextResponse.json({ ok: true, pageIds }, { status: 202 });
  } catch (err) {
    return unexpectedErrorResponse("competitors-profiles", err, "Could not start the profile refresh.");
  }
}
