import { NextRequest, NextResponse } from "next/server";
import { SESSION_COOKIE, verifySessionToken } from "@/lib/auth/session";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";
import { readWestoreToggles, saveWestoreToggle, type WestoreToggleName } from "@/lib/westore/toggles";

/**
 * The owner's Westore kill switches (lib/westore/toggles.ts): sendEnabled, syncApply and setupVideo.
 *
 * The owner's only, from a logged-in browser. src/proxy.ts already keeps the MCP token away from
 * /api/settings/*; this handler checks again, so a later proxy rule can't hand a model that reads
 * customer chats the switch that lets parcels go out.
 */

const NAMES: readonly WestoreToggleName[] = ["sendEnabled", "syncApply", "setupVideo"];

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
    return NextResponse.json({ toggles: await readWestoreToggles() });
  } catch (err) {
    return unexpectedErrorResponse("westore-toggles", err, "Couldn't read the Westore switches.");
  }
}

/** { name: "sendEnabled" | "syncApply" | "setupVideo", enabled: boolean } → { toggles } */
export async function PUT(request: NextRequest) {
  const refused = await ownerOnly(request);
  if (refused) return refused;
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const name = body?.name;
  if (typeof name !== "string" || !NAMES.includes(name as WestoreToggleName) || typeof body?.enabled !== "boolean") {
    return NextResponse.json({ error: 'Expected { name: "sendEnabled" | "syncApply" | "setupVideo", enabled: true | false }.' }, { status: 400 });
  }
  try {
    const toggles = await saveWestoreToggle(name as WestoreToggleName, body.enabled, "dashboard-ui");
    return NextResponse.json({ toggles });
  } catch (err) {
    return unexpectedErrorResponse("westore-toggles", err, "Couldn't change the Westore switch.");
  }
}
