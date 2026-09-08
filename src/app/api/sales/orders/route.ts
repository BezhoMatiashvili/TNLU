import { NextRequest, NextResponse } from "next/server";
import { actorFromRequest, isAuthorizedRequest } from "@/lib/auth/apiAuth";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";
import { parseDashboardOrderWrite, recordOrder, SalesError } from "@/lib/sales/orders";

/**
 * Create a customer order from the dashboard. Stock moves through recordOrder —
 * the same function the bot uses — so a walk-in sale and a Messenger sale cannot
 * disagree about what left the shelf.
 */
export async function POST(request: NextRequest) {
  if (!(await isAuthorizedRequest(request))) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;

  try {
    const parsed = parseDashboardOrderWrite(body);
    const result = await recordOrder({
      ...parsed,
      source: "dashboard",
      actor: actorFromRequest(request),
      replaceCustomerDetails: true,
    });
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    if (err instanceof SalesError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    return unexpectedErrorResponse("sales/orders", err, "Could not create the order.");
  }
}
