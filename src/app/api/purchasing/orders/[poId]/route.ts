import { NextRequest, NextResponse } from "next/server";
import { actorFromRequest, isAuthorizedRequest } from "@/lib/auth/apiAuth";
import { jsonError, parseBody } from "@/lib/purchasing/http";
import {
  cancelPurchaseOrder,
  deletePurchaseOrder,
  getPurchaseOrder,
  setPurchaseOrderStatus,
  updatePurchaseOrder,
  updatePurchaseOrderNotes,
} from "@/lib/purchasing/orders";
import { receivePurchaseOrder } from "@/lib/purchasing/receive";
import { notesSchema, purchaseOrderInputSchema, setStatusSchema } from "@/lib/purchasing/schemas";

export async function GET(request: NextRequest, ctx: RouteContext<"/api/purchasing/orders/[poId]">) {
  if (!(await isAuthorizedRequest(request))) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  const { poId } = await ctx.params;
  const order = await getPurchaseOrder(poId);
  if (!order) return NextResponse.json({ error: "No purchase order with that id." }, { status: 404 });
  return NextResponse.json({ order });
}

/**
 * Every mutation of one purchase order, dispatched on `action`. The lifecycle rules
 * (what may be edited, received, cancelled or deleted in which status) live in
 * lib/purchasing, not here; this file only maps bodies to calls and errors to codes.
 */
export async function POST(request: NextRequest, ctx: RouteContext<"/api/purchasing/orders/[poId]">) {
  if (!(await isAuthorizedRequest(request))) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  const { poId } = await ctx.params;
  const body = await request.json().catch(() => ({}));
  const actor = actorFromRequest(request) === "mcp-client" ? "purchasing-mcp" : "purchasing-ui";

  try {
    switch (body.action) {
      case "update":
        return NextResponse.json({ order: await updatePurchaseOrder(poId, parseBody(purchaseOrderInputSchema, body)) });
      case "update_notes": {
        const { notes } = parseBody(notesSchema, body);
        return NextResponse.json({ order: await updatePurchaseOrderNotes(poId, notes) });
      }
      case "set_status": {
        const { status } = parseBody(setStatusSchema, body);
        return NextResponse.json({ order: await setPurchaseOrderStatus(poId, status) });
      }
      case "receive":
        return NextResponse.json(await receivePurchaseOrder(poId, actor));
      case "cancel":
        return NextResponse.json({ order: await cancelPurchaseOrder(poId) });
      case "delete":
        await deletePurchaseOrder(poId);
        return NextResponse.json({ ok: true });
      default:
        return NextResponse.json(
          { error: "action must be one of: update, update_notes, set_status, receive, cancel, delete." },
          { status: 400 },
        );
    }
  } catch (err) {
    return jsonError(err);
  }
}
