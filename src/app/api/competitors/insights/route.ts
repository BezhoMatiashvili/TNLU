import { after, NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { insightJobStatus, runInsightJob, startInsightJob } from "@/lib/competitors/insights";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";

const Body = z.object({ segment: z.string().trim().max(40).nullish() });

/** Status of one report job — polled by the "Generate report" button every few seconds. */
export async function GET(request: NextRequest) {
  const id = request.nextUrl.searchParams.get("id");
  if (!id || !z.uuid().safeParse(id).success) return NextResponse.json({ error: "id is required." }, { status: 400 });
  const status = await insightJobStatus(id);
  return status ? NextResponse.json(status) : NextResponse.json({ error: "Report not found." }, { status: 404 });
}

/**
 * Starts a winners-vs-others report for one segment and returns at once: counting is instant, but
 * the writer model takes 30-90 s, so it runs after the response (job row: running → done | error).
 */
export async function POST(request: NextRequest) {
  const parsed = Body.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "segment must be a product type or family key." }, { status: 400 });
  try {
    const job = await startInsightJob(parsed.data.segment ?? null);
    if (job.busy) return NextResponse.json({ error: "A report for this segment is already being written.", id: job.id }, { status: 409 });
    after(() => runInsightJob(job.id));
    return NextResponse.json({ ok: true, id: job.id }, { status: 202 });
  } catch (err) {
    return unexpectedErrorResponse("competitors-insights", err, "Could not start the report.");
  }
}
