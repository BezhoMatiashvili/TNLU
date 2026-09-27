import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { isUuid } from "@/lib/inventory/images";
import type { KeyFrame } from "@/lib/competitors/media";

// Session-protected (src/proxy.ts): competitor creatives are for the dashboard only.
// ?frame=N serves key frame N of a measured video; without it, the ad's thumbnail.
export async function GET(request: NextRequest, ctx: RouteContext<"/api/competitors/media/[adId]">) {
  const { adId } = await ctx.params;
  if (!isUuid(adId)) return NextResponse.json({ error: "Not found." }, { status: 404 });

  const frameParam = request.nextUrl.searchParams.get("frame");
  let bytes: Uint8Array | null = null;
  if (frameParam !== null) {
    const row = await prisma.competitorAd.findUnique({ where: { id: adId }, select: { frames: true } });
    const frame = ((row?.frames as KeyFrame[] | null) ?? [])[Number(frameParam)];
    bytes = frame ? Buffer.from(frame.jpegBase64, "base64") : null;
  } else {
    const row = await prisma.competitorAd.findUnique({ where: { id: adId }, select: { thumb: true } });
    bytes = row?.thumb ?? null;
  }
  if (!bytes) return NextResponse.json({ error: "Not found." }, { status: 404 });

  return new Response(Buffer.from(bytes), {
    headers: {
      "Content-Type": "image/jpeg",
      "Content-Length": String(bytes.byteLength),
      // A re-analysis can replace the thumbnail, so cache briefly rather than immutably.
      "Cache-Control": "private, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
