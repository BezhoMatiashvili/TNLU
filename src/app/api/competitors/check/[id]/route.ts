import { NextRequest, NextResponse } from "next/server";
import { isUuid } from "@/lib/inventory/images";
import { getCheck } from "@/lib/competitors/checker";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";

// Session-protected by src/proxy.ts. Typed by hand: new routes have no generated RouteContext until the next build.
type Ctx = { params: Promise<{ id: string }> };

/** One pre-flight check — polled every few seconds while it runs. */
export async function GET(_request: NextRequest, ctx: Ctx) {
  const { id } = await ctx.params;
  if (!isUuid(id)) return NextResponse.json({ error: "Not found." }, { status: 404 });
  try {
    const check = await getCheck(id);
    if (!check) return NextResponse.json({ error: "Not found." }, { status: 404 });
    return NextResponse.json({ check }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return unexpectedErrorResponse("competitors-check", err, "Could not load the check.");
  }
}
