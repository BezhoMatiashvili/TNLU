import { NextRequest, NextResponse } from "next/server";
import { SESSION_COOKIE, verifySessionToken } from "@/lib/auth/session";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";
import { CityAliasError, deleteCityAlias } from "@/lib/westore/cityAliases";

/**
 * Forgets a place the send panel learned (ხულო → ბათუმი, lib/westore/cityAliases.ts). New ones are
 * learned only from the send panel's "remember" box, so this route only deletes.
 *
 * The owner's only, from a logged-in browser: src/proxy.ts keeps the MCP token off
 * /api/settings/*, and this handler checks again in case a later proxy rule widens that.
 */

async function ownerOnly(request: NextRequest): Promise<NextResponse | null> {
  if (request.headers.has("x-internal-api-token")) {
    return NextResponse.json({ error: "Learned places are managed by the owner in Settings only." }, { status: 403 });
  }
  const token = request.cookies.get(SESSION_COOKIE)?.value;
  if (!token || !(await verifySessionToken(token))) return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  return null;
}

/** { place } (or ?place=) → { ok: true, places: [remaining places] } */
export async function DELETE(request: NextRequest) {
  const refused = await ownerOnly(request);
  if (refused) return refused;
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const place = typeof body?.place === "string" ? body.place : request.nextUrl.searchParams.get("place");
  if (!place || !place.trim() || place.length > 120) {
    return NextResponse.json({ error: "Expected { place } — the learned place to forget." }, { status: 400 });
  }
  try {
    const aliases = await deleteCityAlias(place);
    return NextResponse.json({ ok: true, places: Object.keys(aliases) });
  } catch (err) {
    if (err instanceof CityAliasError) return NextResponse.json({ error: err.message }, { status: 400 });
    return unexpectedErrorResponse("westore-aliases", err, "Couldn't forget that place.");
  }
}
