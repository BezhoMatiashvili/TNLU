import { after, NextResponse } from "next/server";
import { ScanBusyError, executeScan, startScan } from "@/lib/competitors/scan";
import { latestRuns } from "@/lib/competitors/queries";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";

// Protected by src/proxy.ts's session-cookie gate like every other /api/* route.

/** Latest scan runs, newest first — polled by the "Scan now" button while a scan is running. */
export async function GET() {
  const runs = await latestRuns(1);
  return NextResponse.json({ run: runs[0] ?? null });
}

/**
 * Starts a scan and returns at once: a scan takes several minutes (Ad Library pages are fetched a
 * few seconds apart, then each new camera ad is watched by Gemini), so it runs after the response.
 */
export async function POST() {
  try {
    const runId = await startScan("manual");
    after(() => executeScan(runId));
    return NextResponse.json({ ok: true, runId }, { status: 202 });
  } catch (err) {
    if (err instanceof ScanBusyError) {
      return NextResponse.json({ error: err.message, runId: err.runId }, { status: 409 });
    }
    return unexpectedErrorResponse("competitors-scan", err, "Could not start the scan.");
  }
}
