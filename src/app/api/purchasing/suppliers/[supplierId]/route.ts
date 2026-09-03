import { NextRequest, NextResponse } from "next/server";
import { isAuthorizedRequest } from "@/lib/auth/apiAuth";
import { jsonError, parseBody } from "@/lib/purchasing/http";
import { supplierInputSchema } from "@/lib/purchasing/schemas";
import { setSupplierActive, updateSupplier } from "@/lib/purchasing/suppliers";

/** One route dispatching on `action`, matching /api/ads/campaigns/[campaignId]. */
export async function POST(request: NextRequest, ctx: RouteContext<"/api/purchasing/suppliers/[supplierId]">) {
  if (!(await isAuthorizedRequest(request))) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  const { supplierId } = await ctx.params;
  const body = await request.json().catch(() => ({}));

  try {
    switch (body.action) {
      case "update":
        return NextResponse.json({ supplier: await updateSupplier(supplierId, parseBody(supplierInputSchema, body)) });
      case "deactivate":
        return NextResponse.json({ supplier: await setSupplierActive(supplierId, false) });
      case "activate":
        return NextResponse.json({ supplier: await setSupplierActive(supplierId, true) });
      default:
        return NextResponse.json({ error: "action must be one of: update, deactivate, activate." }, { status: 400 });
    }
  } catch (err) {
    return jsonError(err);
  }
}
