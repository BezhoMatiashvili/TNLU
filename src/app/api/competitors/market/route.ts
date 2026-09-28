import { NextRequest, NextResponse } from "next/server";
import { getMarketOverview } from "@/lib/competitors/market";
import { getCustomerVoice } from "@/lib/competitors/customerVoice";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";

/** The market overview and customer voice for one segment (?product=<type or family>), as JSON. */
export async function GET(request: NextRequest) {
  const product = request.nextUrl.searchParams.get("product")?.slice(0, 40) || null;
  try {
    const [market, voice] = await Promise.all([getMarketOverview({ productType: product }), getCustomerVoice({ productType: product })]);
    return NextResponse.json({ market, voice });
  } catch (err) {
    return unexpectedErrorResponse("competitors-market", err, "Could not compute the market overview.");
  }
}
