import { NextResponse } from "next/server";
import { generateInsight } from "@/lib/competitors/insights";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";

/** Recomputes the winners-vs-losers statistics and has Gemini 2.5 Pro explain them (~30-90s). */
export async function POST() {
  try {
    const res = await generateInsight();
    if ("error" in res) return NextResponse.json({ error: res.error }, { status: 422 });
    return NextResponse.json({ ok: true, id: res.id });
  } catch (err) {
    return unexpectedErrorResponse("competitors-insights", err, "Could not generate the report.");
  }
}
