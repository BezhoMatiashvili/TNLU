import { NextRequest, NextResponse } from "next/server";
import { isAuthorizedRequest } from "@/lib/auth/apiAuth";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";
import { isUuid } from "@/lib/inventory/images";
import { toShipmentDto, toShipmentEventDto } from "@/lib/westore/shipments";
import { refreshShipmentForOrder } from "@/lib/westore/sync";

/**
 * "Check now" on one order's Westore hand-over: an unknown send is looked for by its marker, a
 * sent one has its Westore page read and is applied exactly like the 10-minute sync would apply
 * it (westore_sync_apply decides whether the TNLU order moves). At most once per 20 s per
 * shipment; a call sooner answers "throttled" with the current state.
 *
 * Business outcomes are HTTP 200 with a `status` (checked | throttled | busy | nothing_to_check |
 * unavailable), like the send route; 4xx only for auth and unknown orders. Session or internal
 * token: it only reads Westore, and changes nothing the scheduled sync wouldn't.
 */

// Typed by hand: the generated RouteContext union only learns new routes at the next build.
type Ctx = { params: Promise<{ orderId: string }> };

const NOT_FOUND = { error: "Order not found." };

export async function POST(request: NextRequest, ctx: Ctx) {
  if (!(await isAuthorizedRequest(request))) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  const { orderId } = await ctx.params;
  if (!isUuid(orderId)) return NextResponse.json(NOT_FOUND, { status: 404 });

  try {
    const result = await refreshShipmentForOrder(orderId);
    if (!result) return NextResponse.json(NOT_FOUND, { status: 404 });
    return NextResponse.json({
      status: result.status,
      message: result.message,
      shipment: result.shipment ? toShipmentDto(result.shipment) : null,
      events: result.events.map(toShipmentEventDto),
    });
  } catch (err) {
    return unexpectedErrorResponse("sales/orders/[orderId]/westore/refresh", err, "Could not check the order in Westore.");
  }
}
