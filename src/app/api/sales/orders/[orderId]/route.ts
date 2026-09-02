import { NextRequest, NextResponse } from "next/server";
import { isAuthorizedRequest, actorFromRequest } from "@/lib/auth/apiAuth";
import { SalesError, setOrderStatus, type OrderStatus } from "@/lib/sales/orders";

const VALID_STATUSES: OrderStatus[] = ["pending", "delivered", "cancelled"];

/**
 * Move an order through its lifecycle from the dashboard. Stock follows the status
 * automatically (cancelling puts the units back, un-cancelling takes them out again) —
 * see setOrderStatus, which owns that rule for every caller.
 */
export async function POST(request: NextRequest, ctx: RouteContext<"/api/sales/orders/[orderId]">) {
  if (!(await isAuthorizedRequest(request))) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const { orderId } = await ctx.params;
  const body = await request.json().catch(() => ({}));
  const status = body.status as OrderStatus;

  if (!VALID_STATUSES.includes(status)) {
    return NextResponse.json(
      { error: `status must be one of: ${VALID_STATUSES.join(", ")}.` },
      { status: 400 },
    );
  }

  try {
    const result = await setOrderStatus(orderId, status, actorFromRequest(request));
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    if (err instanceof SalesError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    const message = err instanceof Error ? err.message : String(err);
    console.error("[sales] order status change failed:", message);
    return NextResponse.json({ error: "Could not update the order." }, { status: 500 });
  }
}
