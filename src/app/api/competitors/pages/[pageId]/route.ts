import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { rescoreAll } from "@/lib/competitors/analyze";

const Body = z.object({ status: z.enum(["competitor", "ignored"]) });

/**
 * The owner overrides Jev's verdict on an advertiser. `statusSource: "manual"` makes it stick:
 * later scans never re-classify a page the owner has decided on.
 */
export async function PATCH(request: NextRequest, ctx: RouteContext<"/api/competitors/pages/[pageId]">) {
  const { pageId } = await ctx.params;
  const parsed = Body.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "status must be competitor or ignored." }, { status: 400 });
  const page = await prisma.competitorPage.findUnique({ where: { pageId }, select: { status: true } });
  if (!page || page.status === "self") return NextResponse.json({ error: "Advertiser not found." }, { status: 404 });
  await prisma.competitorPage.update({ where: { pageId }, data: { status: parsed.data.status, statusSource: "manual" } });
  await rescoreAll();
  return NextResponse.json({ ok: true });
}
