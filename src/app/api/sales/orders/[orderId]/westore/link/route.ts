import { NextRequest, NextResponse } from "next/server";
import { actorFromRequest, isAuthorizedRequest, isInternalTokenRequest } from "@/lib/auth/apiAuth";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";
import { isUuid } from "@/lib/inventory/images";
import {
  WestoreRequestError,
  allowResend,
  clearWestoreAttention,
  linkWestoreOrder,
  unlinkWestoreShipment,
  type OwnerActionResult,
} from "@/lib/westore/send";
import { toShipmentDto } from "@/lib/westore/shipments";

/**
 * The owner's corrections to an order's Westore hand-over, from the order page:
 *   { action: "link", westoreOrderId }  — it is this Westore order (made by hand in the cabinet)
 *   { action: "unlink", reason }        — a wrong link; frees the Westore id
 *   { action: "allow_resend" }          — "it is not in Westore": an unknown send may go again
 *   { action: "clear_attention", code, note? } — "resolved": the attention flag the card showed
 *                                        goes, only while it is still that code
 *
 * Browser session only. These are the actions that can make an order sendable again, point it
 * at another parcel or take a warning off the owner's screen, so the internal token (MCP,
 * reachable from a model that reads customer chats) is refused here even though proxy.ts lets it
 * reach /api/sales/.
 */

// Typed by hand: the generated RouteContext union only learns new routes at the next build.
type Ctx = { params: Promise<{ orderId: string }> };

const NOT_FOUND = { error: "Order not found." };

function reply(result: OwnerActionResult) {
  if (result.ok) {
    return NextResponse.json({
      ok: true,
      status: result.status,
      message: result.message,
      warnings: result.warnings,
      shipment: result.shipment ? toShipmentDto(result.shipment) : null,
    });
  }
  return NextResponse.json({ ok: false, status: result.status, error: result.error }, { status: result.status === "unavailable" ? 502 : 409 });
}

export async function POST(request: NextRequest, ctx: Ctx) {
  if (!(await isAuthorizedRequest(request))) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  if (isInternalTokenRequest(request)) {
    return NextResponse.json(
      { error: "Linking, unlinking, allowing a resend and clearing an attention flag are done by the owner on the order page only." },
      { status: 403 },
    );
  }
  const { orderId } = await ctx.params;
  if (!isUuid(orderId)) return NextResponse.json(NOT_FOUND, { status: 404 });

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: 'Expected { action: "link" | "unlink" | "allow_resend" | "clear_attention", … }.' }, { status: 400 });
  }
  const actor = actorFromRequest(request);

  try {
    let result: OwnerActionResult | null;
    if (body.action === "link") {
      if (typeof body.westoreOrderId !== "string" && typeof body.westoreOrderId !== "number") {
        return NextResponse.json({ error: "link needs westoreOrderId (the Westore order number)." }, { status: 400 });
      }
      result = await linkWestoreOrder(orderId, String(body.westoreOrderId), actor);
    } else if (body.action === "unlink") {
      if (typeof body.reason !== "string") return NextResponse.json({ error: "unlink needs a reason." }, { status: 400 });
      result = await unlinkWestoreShipment(orderId, body.reason, actor);
    } else if (body.action === "allow_resend") {
      result = await allowResend(orderId, actor);
    } else if (body.action === "clear_attention") {
      // The code the card showed: only that one is cleared, never a flag raised since.
      if (typeof body.code !== "string") {
        return NextResponse.json({ error: "clear_attention needs code (the attention code the order card shows)." }, { status: 400 });
      }
      if (body.note !== undefined && body.note !== null && typeof body.note !== "string") {
        return NextResponse.json({ error: "note is text." }, { status: 400 });
      }
      result = await clearWestoreAttention(orderId, body.code, typeof body.note === "string" ? body.note : null, actor);
    } else {
      return NextResponse.json({ error: 'action must be "link", "unlink", "allow_resend" or "clear_attention".' }, { status: 400 });
    }
    if (!result) return NextResponse.json(NOT_FOUND, { status: 404 });
    return reply(result);
  } catch (err) {
    if (err instanceof WestoreRequestError) return NextResponse.json({ error: err.message }, { status: 400 });
    return unexpectedErrorResponse("sales/orders/[orderId]/westore/link", err, "Could not change the order's Westore link.");
  }
}
