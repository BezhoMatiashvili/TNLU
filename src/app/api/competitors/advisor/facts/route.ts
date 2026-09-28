import { NextRequest, NextResponse } from "next/server";
import { OwnerTermsInput, getOwnerTerms, saveOwnerTerms } from "@/lib/competitors/offerFacts";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";

// Session-protected by src/proxy.ts. The owner's confirmations of the facts no data can know
// (pay on delivery, warranty, installation) — AppSetting competitor_offer_facts only.

export async function GET() {
  try {
    return NextResponse.json({ terms: await getOwnerTerms() });
  } catch (err) {
    return unexpectedErrorResponse("competitors-offer-facts", err, "Could not load the confirmed terms.");
  }
}

export async function POST(request: NextRequest) {
  const parsed = OwnerTermsInput.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "Invalid terms." }, { status: 400 });
  try {
    return NextResponse.json({ ok: true, terms: await saveOwnerTerms(parsed.data) });
  } catch (err) {
    return unexpectedErrorResponse("competitors-offer-facts", err, "Could not save the terms.");
  }
}
