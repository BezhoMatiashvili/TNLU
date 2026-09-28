import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { isUuid } from "@/lib/inventory/images";
import { AUTO_OFF_SOURCE } from "@/lib/competitors/coverage";

const Body = z.object({ enabled: z.boolean() });

/**
 * Pauses or resumes a search term. Turning back on a term the scan switched off (no competitor in
 * 5 complete searches) makes it the owner's: "manual" terms are never switched off automatically.
 */
export async function PATCH(request: NextRequest, ctx: RouteContext<"/api/competitors/keywords/[keywordId]">) {
  const { keywordId } = await ctx.params;
  const parsed = Body.safeParse(await request.json().catch(() => ({})));
  if (!isUuid(keywordId) || !parsed.success) return NextResponse.json({ error: "Bad request." }, { status: 400 });
  const keyword = await prisma.competitorKeyword.findUnique({ where: { id: keywordId }, select: { source: true } });
  if (!keyword) return NextResponse.json({ error: "Keyword not found." }, { status: 404 });
  await prisma.competitorKeyword.update({
    where: { id: keywordId },
    data: {
      enabled: parsed.data.enabled,
      ...(parsed.data.enabled && keyword.source === AUTO_OFF_SOURCE ? { source: "manual" } : {}),
    },
  });
  return NextResponse.json({ ok: true });
}

export async function DELETE(_request: NextRequest, ctx: RouteContext<"/api/competitors/keywords/[keywordId]">) {
  const { keywordId } = await ctx.params;
  if (!isUuid(keywordId)) return NextResponse.json({ error: "Keyword not found." }, { status: 404 });
  await prisma.competitorKeyword.deleteMany({ where: { id: keywordId } });
  return NextResponse.json({ ok: true });
}
