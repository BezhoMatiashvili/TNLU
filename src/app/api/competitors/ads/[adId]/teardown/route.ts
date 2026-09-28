import { after, NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { isTeardownRunning, parseStoredTeardown, teardownAd } from "@/lib/competitors/teardown";
import { isUuid } from "@/lib/inventory/images";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";

// Session-gated by src/proxy.ts like every /api/* route.

/**
 * Starts a "why it wins" teardown (a deep re-watch + a strategist model, 1-3 minutes) and returns at
 * once; progress is written to the ad row, which GET reports for the page to poll.
 */
export async function POST(_request: NextRequest, ctx: RouteContext<"/api/competitors/ads/[adId]/teardown">) {
  const { adId } = await ctx.params;
  if (!isUuid(adId)) return NextResponse.json({ error: "Ad not found." }, { status: 404 });
  try {
    const ad = await prisma.competitorAd.findUnique({ where: { id: adId }, select: { teardown: true, analysis: true } });
    if (!ad) return NextResponse.json({ error: "Ad not found." }, { status: 404 });
    if (!ad.analysis) return NextResponse.json({ error: "Analyse the ad first." }, { status: 409 });
    if (isTeardownRunning(parseStoredTeardown(ad.teardown))) {
      return NextResponse.json({ error: "A teardown of this ad is already running." }, { status: 409 });
    }
    const startedAt = new Date().toISOString();
    after(() => teardownAd(adId));
    return NextResponse.json({ ok: true, startedAt }, { status: 202 });
  } catch (err) {
    return unexpectedErrorResponse("competitors-teardown", err, "Could not start the teardown.");
  }
}

export async function GET(_request: NextRequest, ctx: RouteContext<"/api/competitors/ads/[adId]/teardown">) {
  const { adId } = await ctx.params;
  if (!isUuid(adId)) return NextResponse.json({ error: "Ad not found." }, { status: 404 });
  const ad = await prisma.competitorAd.findUnique({ where: { id: adId }, select: { teardown: true } });
  if (!ad) return NextResponse.json({ error: "Ad not found." }, { status: 404 });
  const t = parseStoredTeardown(ad.teardown);
  return NextResponse.json({
    status: t ? (t.status === "running" && !isTeardownRunning(t) ? "error" : t.status) : null,
    startedAt: t?.startedAt ?? null,
    finishedAt: t?.finishedAt ?? null,
    error: t?.error ?? null,
    steps: t?.steps.slice(-6) ?? [],
  });
}
