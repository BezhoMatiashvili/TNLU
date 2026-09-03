import { NextRequest, NextResponse } from "next/server";
import { isAuthorizedRequest } from "@/lib/auth/apiAuth";
import { jsonError, parseBody } from "@/lib/purchasing/http";
import { createPurchaseOrder, listPurchaseOrders } from "@/lib/purchasing/orders";
import { purchaseOrderInputSchema } from "@/lib/purchasing/schemas";
import { isPoStatus } from "@/lib/purchasing/status";

export async function GET(request: NextRequest) {
  if (!(await isAuthorizedRequest(request))) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  const params = request.nextUrl.searchParams;
  const status = params.get("status");
  const supplierId = params.get("supplierId");
  const orders = await listPurchaseOrders({
    status: isPoStatus(status) ? status : null,
    supplierId: supplierId || null,
  });
  return NextResponse.json({ orders });
}

export async function POST(request: NextRequest) {
  if (!(await isAuthorizedRequest(request))) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  const body = await request.json().catch(() => ({}));
  try {
    const order = await createPurchaseOrder(parseBody(purchaseOrderInputSchema, body));
    return NextResponse.json({ order }, { status: 201 });
  } catch (err) {
    return jsonError(err);
  }
}
