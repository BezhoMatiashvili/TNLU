import { NextRequest, NextResponse } from "next/server";
import { SESSION_COOKIE, verifySessionToken } from "@/lib/auth/session";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";
import { readStockFollowView, saveStockFollowSwitch } from "@/lib/westore/stockFollowDb";

/**
 * The owner's switch for "stock follows Westore" (lib/westore/stockFollow.ts) and what the last round
 * did, for the Settings → Westore card. Database only: it never asks Westore anything.
 *
 * The owner's only, from a logged-in browser, like the other two Westore switches. src/proxy.ts keeps
 * the MCP token away from /api/settings/westore*; this handler checks again, so a later proxy rule
 * can't hand a model the switch that rewrites the stock the bot sells from.
 */

async function ownerOnly(request: NextRequest): Promise<NextResponse | null> {
  if (request.headers.has("x-internal-api-token")) {
    return NextResponse.json({ error: "The Westore switches are changed by the owner in Settings only." }, { status: 403 });
  }
  const token = request.cookies.get(SESSION_COOKIE)?.value;
  if (!token || !(await verifySessionToken(token))) return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  return null;
}

export async function GET(request: NextRequest) {
  const refused = await ownerOnly(request);
  if (refused) return refused;
  try {
    return NextResponse.json(await readStockFollowView());
  } catch (err) {
    return unexpectedErrorResponse("westore-stock-follow", err, "Couldn't read the stock switch.");
  }
}

/** { enabled: boolean } → { switch, state } */
export async function PUT(request: NextRequest) {
  const refused = await ownerOnly(request);
  if (refused) return refused;
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (typeof body?.enabled !== "boolean") {
    return NextResponse.json({ error: "Expected { enabled: true | false }." }, { status: 400 });
  }
  try {
    await saveStockFollowSwitch(body.enabled, "dashboard-ui");
    return NextResponse.json(await readStockFollowView());
  } catch (err) {
    return unexpectedErrorResponse("westore-stock-follow", err, "Couldn't change the stock switch.");
  }
}
