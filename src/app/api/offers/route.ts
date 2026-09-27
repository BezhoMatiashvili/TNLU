import { NextRequest, NextResponse } from "next/server";
import { createOffer, listOffers, OfferError, parseOfferCreate } from "@/lib/offers/offers";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";

// Protected by src/proxy.ts's session-cookie gate like every other /api/* route.

export async function GET() {
  return NextResponse.json({ offers: await listOffers() });
}

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => ({}));
  const parsed = parseOfferCreate(typeof body === "object" && body !== null ? body : {});
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: 400 });
  }
  try {
    const offer = await createOffer(parsed.value);
    return NextResponse.json({ ok: true, offer });
  } catch (err) {
    if (err instanceof OfferError) return NextResponse.json({ error: err.message }, { status: err.status });
    return unexpectedErrorResponse("offers", err, "Could not create the offer.");
  }
}
