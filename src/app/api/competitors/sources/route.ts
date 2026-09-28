import { NextResponse } from "next/server";
import { listCapabilities, runCapabilityProbe } from "@/lib/meta/sources";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";

// Protected by src/proxy.ts's session-cookie gate like every other /api/* route.

/** What each Meta data source returns for our tokens, as of the last check. */
export async function GET() {
  try {
    return NextResponse.json({ sources: await listCapabilities() });
  } catch (err) {
    return unexpectedErrorResponse("competitors-sources", err, "Could not load the Meta data sources.");
  }
}

/**
 * Re-checks every source now. About 15 read-only Graph GETs, 4 at a time with a 10 s timeout each,
 * so it finishes in seconds and runs inside the request — no background job. Concurrent presses
 * share one run (runCapabilityProbe's in-flight lock).
 */
export async function POST() {
  try {
    const result = await runCapabilityProbe();
    return NextResponse.json({ ok: true, ...result, sources: await listCapabilities() });
  } catch (err) {
    return unexpectedErrorResponse("competitors-sources", err, "Could not re-check the Meta data sources.");
  }
}
