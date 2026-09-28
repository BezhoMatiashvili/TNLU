import { NextRequest, NextResponse } from "next/server";
import { getCustomerVoice, labelCustomerVoice } from "@/lib/competitors/customerVoice";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";

/** One synchronous batch: ~200 chats at 10 parallel Jev calls is ~10-15 s. Scans label the rest. */
const BATCH = 200;

export async function GET(request: NextRequest) {
  const product = request.nextUrl.searchParams.get("product")?.slice(0, 40) || null;
  return NextResponse.json(await getCustomerVoice({ productType: product }));
}

/** Labels chats analysed since the last run (newest first) and says how many are left. */
export async function POST() {
  try {
    return NextResponse.json({ ok: true, ...(await labelCustomerVoice(BATCH)) });
  } catch (err) {
    return unexpectedErrorResponse("competitors-voice", err, "Could not label the chats.");
  }
}
