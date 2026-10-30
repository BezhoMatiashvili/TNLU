import { after, NextRequest, NextResponse } from "next/server";
import { isAuthorizedRequest } from "@/lib/auth/apiAuth";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";
import { startManualWestoreSync, type WestoreSyncSummary } from "@/lib/westore/sync";

/**
 * "Check Westore now": the full status sync (light pass included), the same run the scheduler
 * makes every 10 minutes, recorded as a `westore` SyncRun. One per process at a time: a call
 * while one runs gets that run's result; one within 60 s of the last start gets "throttled" with
 * the last result. Used by Settings and by scripts/westore-sync-once.ts (internal token).
 *
 * Always HTTP 200 with a `status` (success | error | skipped | throttled | running); a sync that
 * outlasts the wait answers "running" and finishes in the background.
 */

/** Long enough for a normal run (a few cabinet pages), short enough for any HTTP client. */
const WAIT_MS = 50_000;

export async function POST(request: NextRequest) {
  if (!(await isAuthorizedRequest(request))) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  try {
    const start = startManualWestoreSync();
    if (start.kind === "throttled") {
      return NextResponse.json({
        status: "throttled",
        retryAfterSeconds: Math.ceil(start.retryAfterMs / 1000),
        last: start.last,
      });
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = await Promise.race([
      start.run,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
    if (waited === null) {
      // Still going: keep it alive past the response (and a graceful shutdown) until it records itself.
      try {
        after(start.run.then(() => undefined));
      } catch (err) {
        console.error("[sales/westore/sync] after() unavailable:", err instanceof Error ? err.message : err);
      }
      return NextResponse.json({ status: "running", joined: start.joined, note: "The Westore sync is still running; its result lands in Settings → sync status." });
    }
    const summary: WestoreSyncSummary = waited;
    return NextResponse.json({ ...summary, joined: start.joined });
  } catch (err) {
    return unexpectedErrorResponse("sales/westore/sync", err, "Could not run the Westore sync.");
  }
}
