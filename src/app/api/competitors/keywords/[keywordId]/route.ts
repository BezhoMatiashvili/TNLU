import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { isUuid } from "@/lib/inventory/images";

const Body = z.object({ enabled: z.boolean() });

export async function PATCH(request: NextRequest, ctx: RouteContext<"/api/competitors/keywords/[keywordId]">) {
  const { keywordId } = await ctx.params;
  const parsed = Body.safeParse(await request.json().catch(() => ({})));
  if (!isUuid(keywordId) || !parsed.success) return NextResponse.json({ error: "Bad request." }, { status: 400 });
  const res = await prisma.competitorKeyword.updateMany({ where: { id: keywordId }, data: { enabled: parsed.data.enabled } });
  if (res.count === 0) return NextResponse.json({ error: "Keyword not found." }, { status: 404 });
  return NextResponse.json({ ok: true });
}

export async function DELETE(_request: NextRequest, ctx: RouteContext<"/api/competitors/keywords/[keywordId]">) {
  const { keywordId } = await ctx.params;
  if (!isUuid(keywordId)) return NextResponse.json({ error: "Keyword not found." }, { status: 404 });
  await prisma.competitorKeyword.deleteMany({ where: { id: keywordId } });
  return NextResponse.json({ ok: true });
}
