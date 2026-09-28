import { NextRequest, NextResponse } from "next/server";
import { isUuid } from "@/lib/inventory/images";
import { deleteThread, getThread } from "@/lib/competitors/advisor/threads";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";

// Session-protected by src/proxy.ts. Typed by hand: new routes have no generated RouteContext until the next build.
type Ctx = { params: Promise<{ threadId: string }> };

/** One conversation with its messages — polled every few seconds while an answer is running. */
export async function GET(_request: NextRequest, ctx: Ctx) {
  const { threadId } = await ctx.params;
  if (!isUuid(threadId)) return NextResponse.json({ error: "Not found." }, { status: 404 });
  try {
    const thread = await getThread(threadId);
    if (!thread) return NextResponse.json({ error: "Not found." }, { status: 404 });
    return NextResponse.json(thread, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return unexpectedErrorResponse("competitors-advisor-thread", err, "Could not load the conversation.");
  }
}

export async function DELETE(_request: NextRequest, ctx: Ctx) {
  const { threadId } = await ctx.params;
  if (!isUuid(threadId)) return NextResponse.json({ error: "Not found." }, { status: 404 });
  try {
    const deleted = await deleteThread(threadId);
    return deleted ? NextResponse.json({ ok: true }) : NextResponse.json({ error: "Not found." }, { status: 404 });
  } catch (err) {
    return unexpectedErrorResponse("competitors-advisor-thread", err, "Could not delete the conversation.");
  }
}
