import { after, NextRequest, NextResponse } from "next/server";
import { actorFromRequest, isAuthorizedRequest, isInternalTokenRequest } from "@/lib/auth/apiAuth";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";
import { isUuid } from "@/lib/inventory/images";
import {
  WestoreRequestError,
  getWestoreShipmentView,
  previewWestoreSend,
  sendOrderToWestore,
} from "@/lib/westore/send";
import { toShipmentDto, toShipmentEventDto } from "@/lib/westore/shipments";

/**
 * One order's Westore hand-over: its state (GET, polled while a send runs), the send form's
 * preview, and the send itself. Business outcomes are always HTTP 200 with a `status` — the MCP
 * client discards the body of any non-2xx reply, and the owner must see why a send didn't start.
 * 4xx is for auth and malformed requests only; every 404 carries an {error} (a bare 404 reads as
 * "route not deployed" to the MCP client).
 *
 * Over the internal token (MCP) only form.cityId and form.shippingType are taken; name, phone,
 * address and cash on delivery come from the order (lib/westore/send.ts parseFormInput).
 */

// The route segment's params, typed by hand: the generated RouteContext union only learns new
// routes at the next `next dev`/`next build`.
type Ctx = { params: Promise<{ orderId: string }> };

const NOT_FOUND = { error: "Order not found." };

export async function GET(request: NextRequest, ctx: Ctx) {
  if (!(await isAuthorizedRequest(request))) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  const { orderId } = await ctx.params;
  if (!isUuid(orderId)) return NextResponse.json(NOT_FOUND, { status: 404 });

  try {
    const view = await getWestoreShipmentView(orderId);
    if (!view) return NextResponse.json(NOT_FOUND, { status: 404 });
    const body: Record<string, unknown> = {
      shipment: view.shipment ? toShipmentDto(view.shipment) : null,
      events: view.events.map(toShipmentEventDto),
    };
    if (request.nextUrl.searchParams.get("preview") === "1") {
      body.preview = await previewWestoreSend(orderId, { viaToken: isInternalTokenRequest(request) });
    }
    return NextResponse.json(body);
  } catch (err) {
    return unexpectedErrorResponse("sales/orders/[orderId]/westore", err, "Could not read the order's Westore state.");
  }
}

export async function POST(request: NextRequest, ctx: Ctx) {
  if (!(await isAuthorizedRequest(request))) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  const { orderId } = await ctx.params;
  if (!isUuid(orderId)) return NextResponse.json(NOT_FOUND, { status: 404 });

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Expected a JSON object: { confirm, form?, confirmToken?, duplicateDecision? }." }, { status: 400 });
  }
  if (body.confirm !== undefined && typeof body.confirm !== "boolean") {
    return NextResponse.json({ error: "confirm is true or false." }, { status: 400 });
  }
  const viaToken = isInternalTokenRequest(request);

  try {
    if (body.confirm !== true) {
      const preview = await previewWestoreSend(orderId, { form: body.form, viaToken });
      if (!preview) return NextResponse.json(NOT_FOUND, { status: 404 });
      return NextResponse.json(preview);
    }

    if (typeof body.confirmToken !== "string" || !body.confirmToken.trim()) {
      return NextResponse.json({ error: "confirm:true needs the confirmToken from the preview the owner approved." }, { status: 400 });
    }
    const result = await sendOrderToWestore(
      orderId,
      { form: body.form, confirmToken: body.confirmToken.trim(), duplicateDecision: body.duplicateDecision, viaToken },
      actorFromRequest(request),
    );
    if (!result) return NextResponse.json(NOT_FOUND, { status: 404 });
    if (result.status === "accepted") {
      if (result.continuation) {
        // Already running; after() only keeps the request's lifetime (and a graceful shutdown)
        // waiting for it. Clients poll GET until shipment.state is no longer "sending".
        try {
          after(result.continuation);
        } catch (err) {
          console.error("[sales/orders/[orderId]/westore] after() unavailable:", err instanceof Error ? err.message : err);
        }
      }
      return NextResponse.json({ status: "accepted", shipmentId: result.shipmentId });
    }
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof WestoreRequestError) return NextResponse.json({ error: err.message }, { status: 400 });
    return unexpectedErrorResponse("sales/orders/[orderId]/westore", err, "Could not prepare or start the Westore send.");
  }
}
