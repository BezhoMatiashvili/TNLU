import { NextRequest, NextResponse } from "next/server";
import { actorFromRequest, isAuthorizedRequest } from "@/lib/auth/apiAuth";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";
import { isUuid } from "@/lib/inventory/images";
import {
  deleteOrder,
  getOrder,
  parseDashboardOrderWrite,
  recordOrder,
  SalesError,
  setOrderStatus,
  type OrderStatus,
} from "@/lib/sales/orders";

const VALID_STATUSES: OrderStatus[] = ["pending", "delivered", "cancelled"];

export async function GET(request: NextRequest, ctx: RouteContext<"/api/sales/orders/[orderId]">) {
  if (!(await isAuthorizedRequest(request))) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  const { orderId } = await ctx.params;
  if (!isUuid(orderId)) {
    return NextResponse.json({ error: "Order not found." }, { status: 404 });
  }
  const order = await getOrder(orderId);
  if (!order) {
    return NextResponse.json({ error: "Order not found." }, { status: 404 });
  }
  return NextResponse.json({ order });
}

/**
 * Mutations for one customer order. Status changes keep the legacy `{ status }` body
 * so the list-page buttons and MCP keep working. Item/customer edits go through
 * recordOrder so stock moves by the basket difference, never by a separate write.
 */
export async function POST(request: NextRequest, ctx: RouteContext<"/api/sales/orders/[orderId]">) {
  if (!(await isAuthorizedRequest(request))) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const { orderId } = await ctx.params;
  if (!isUuid(orderId)) {
    return NextResponse.json({ error: "Order not found." }, { status: 404 });
  }

  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const action = typeof body.action === "string" ? body.action : null;
  const actor = actorFromRequest(request);

  try {
    if (action === "update") {
      const parsed = parseDashboardOrderWrite(body);
      const result = await recordOrder({
        ...parsed,
        orderId,
        source: "dashboard",
        actor,
        replaceCustomerDetails: true,
      });
      return NextResponse.json({ ok: true, ...result });
    }

    if (action === "delete") {
      await deleteOrder(orderId);
      return NextResponse.json({ ok: true });
    }

    const status = (typeof body.status === "string" ? body.status : null) as OrderStatus | null;
    if (status && VALID_STATUSES.includes(status) && (action === null || action === "set_status")) {
      const result = await setOrderStatus(orderId, status, actor);
      return NextResponse.json({ ok: true, ...result });
    }

    return NextResponse.json(
      { error: 'action must be one of "update", "delete", or a status of pending, delivered, cancelled.' },
      { status: 400 },
    );
  } catch (err) {
    if (err instanceof SalesError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    return unexpectedErrorResponse("sales/orders/[orderId]", err, "Could not update the order.");
  }
}
