import { NextResponse } from "next/server";
import { runAllSyncs } from "@/lib/sync/runAll";

// Protected by src/proxy.ts's session-cookie gate like every other /api/* route in this
// app except /api/ads/* (which the MCP server also calls, hence its extra token check).
export async function POST() {
  const results = await runAllSyncs();
  // "skipped" = that sync was already running (e.g. the scheduler's round): nothing failed.
  const ok = results.every((r) => r.status !== "error");
  return NextResponse.json({ ok, results }, { status: ok ? 200 : 207 });
}
