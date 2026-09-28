import { after, NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { analyzeAd } from "@/lib/competitors/analyze";
import { isUuid } from "@/lib/inventory/images";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";

// Session-gated by src/proxy.ts like every /api/* route.

/** Ads being analysed by this server process — a second click must not start a second paid run. */
const running = new Set<string>();

/**
 * Starts a full v2 re-analysis (archived media first, 30-120 s: Gemini watches, Jev judges) and
 * returns at once. The client polls GET until `analyzedAt` passes the returned `startedAt` —
 * analyzeAd always stamps analyzedAt, with or without an error.
 */
export async function POST(_request: NextRequest, ctx: RouteContext<"/api/competitors/ads/[adId]/analyze">) {
  const { adId } = await ctx.params;
  if (!isUuid(adId)) return NextResponse.json({ error: "Ad not found." }, { status: 404 });
  try {
    const ad = await prisma.competitorAd.findUnique({ where: { id: adId }, select: { id: true } });
    if (!ad) return NextResponse.json({ error: "Ad not found." }, { status: 404 });
    const startedAt = new Date().toISOString();
    if (!running.has(adId)) {
      running.add(adId);
      after(async () => {
        try {
          await analyzeAd(adId);
        } finally {
          running.delete(adId);
        }
      });
    }
    return NextResponse.json({ ok: true, startedAt }, { status: 202 });
  } catch (err) {
    return unexpectedErrorResponse("competitors-analyze", err, "Could not start the analysis.");
  }
}

export async function GET(_request: NextRequest, ctx: RouteContext<"/api/competitors/ads/[adId]/analyze">) {
  const { adId } = await ctx.params;
  if (!isUuid(adId)) return NextResponse.json({ error: "Ad not found." }, { status: 404 });
  const ad = await prisma.competitorAd.findUnique({ where: { id: adId }, select: { analyzedAt: true, analysisError: true, analysisVersion: true } });
  if (!ad) return NextResponse.json({ error: "Ad not found." }, { status: 404 });
  return NextResponse.json({
    running: running.has(adId),
    analyzedAt: ad.analyzedAt?.toISOString() ?? null,
    analysisError: ad.analysisError,
    analysisVersion: ad.analysisVersion,
  });
}
