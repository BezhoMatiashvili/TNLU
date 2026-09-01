import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";

export async function POST(request: NextRequest, ctx: RouteContext<"/api/conversations/[conversationId]/bot-toggle">) {
  const { conversationId } = await ctx.params;
  const body = await request.json().catch(() => ({}));
  const enabled = typeof body.enabled === "boolean" ? body.enabled : null;

  if (enabled === null) {
    return NextResponse.json({ error: "enabled (boolean) is required." }, { status: 400 });
  }

  const conversation = await prisma.conversation.update({
    where: { conversationId },
    data: { botEnabled: enabled },
  });

  return NextResponse.json({ ok: true, botEnabled: conversation.botEnabled });
}
