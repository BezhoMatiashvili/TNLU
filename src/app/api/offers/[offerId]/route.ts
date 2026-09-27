import { NextRequest, NextResponse } from "next/server";
import { isUuid } from "@/lib/inventory/images";
import { deleteOffer, getOffer, OfferError, parseOfferUpdate, updateOffer } from "@/lib/offers/offers";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";

export async function GET(_request: NextRequest, ctx: RouteContext<"/api/offers/[offerId]">) {
  const { offerId } = await ctx.params;
  const offer = isUuid(offerId) ? await getOffer(offerId) : null;
  if (!offer) return NextResponse.json({ error: "Offer not found." }, { status: 404 });
  return NextResponse.json({ offer });
}

/** Same action-dispatch shape as /api/products/[productId]: update, set_active, delete. */
export async function POST(request: NextRequest, ctx: RouteContext<"/api/offers/[offerId]">) {
  const { offerId } = await ctx.params;
  if (!isUuid(offerId)) return NextResponse.json({ error: "Offer not found." }, { status: 404 });
  const body = await request.json().catch(() => ({}));
  const action = typeof body.action === "string" ? body.action : null;

  try {
    if (action === "update") {
      const parsed = parseOfferUpdate(body);
      if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
      return NextResponse.json({ ok: true, offer: await updateOffer(offerId, parsed.value) });
    }
    if (action === "set_active") {
      if (typeof body.isActive !== "boolean") {
        return NextResponse.json({ error: "isActive (boolean) is required for action=set_active." }, { status: 400 });
      }
      return NextResponse.json({ ok: true, offer: await updateOffer(offerId, { isActive: body.isActive }) });
    }
    if (action === "delete") {
      return NextResponse.json({ ok: true, ...(await deleteOffer(offerId)) });
    }
    return NextResponse.json({ error: 'action must be one of "update", "set_active", or "delete".' }, { status: 400 });
  } catch (err) {
    if (err instanceof OfferError) return NextResponse.json({ error: err.message }, { status: err.status });
    return unexpectedErrorResponse("offers/[offerId]", err, "Could not update the offer.");
  }
}
