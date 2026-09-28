import { NextRequest, NextResponse, after } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { runAdvisorTurn } from "@/lib/competitors/advisor/agent";
import { ThreadBusyError, ThreadNotFoundError, createTurn, listThreads } from "@/lib/competitors/advisor/threads";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";

// Session-protected by src/proxy.ts like every /api/* route.

const Body = z.object({
  question: z.string().trim().min(2).max(2_000),
  threadId: z.uuid().nullish(),
  productSku: z.string().trim().min(1).max(80).nullish(),
});

/** At most this many answers are researched at once (one CPU on the droplet; each turn is ~1-3 min of model calls). */
const MAX_RUNNING = 3;

/** The advisor's conversations, newest first. */
export async function GET() {
  try {
    return NextResponse.json({ threads: await listThreads() });
  } catch (err) {
    return unexpectedErrorResponse("competitors-advisor", err, "Could not load the conversations.");
  }
}

/** Asks the advisor a question: returns at once, the answer is researched in the background (poll the thread). */
export async function POST(request: NextRequest) {
  const parsed = Body.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "Write a question (2-2000 characters)." }, { status: 400 });
  try {
    const { question, threadId, productSku } = parsed.data;
    if (productSku && !(await prisma.product.findUnique({ where: { sku: productSku }, select: { id: true } }))) {
      return NextResponse.json({ error: "Unknown product." }, { status: 400 });
    }
    const running = await prisma.advisorMessage.count({ where: { status: "running" } });
    if (running >= MAX_RUNNING) return NextResponse.json({ error: "The advisor is busy with other questions — try again in a minute." }, { status: 429 });
    const turn = await createTurn({ question, threadId: threadId ?? null, productSku: productSku ?? null });
    after(() => runAdvisorTurn(turn.messageId));
    return NextResponse.json({ ok: true, ...turn }, { status: 202 });
  } catch (err) {
    if (err instanceof ThreadBusyError) return NextResponse.json({ error: err.message }, { status: 409 });
    if (err instanceof ThreadNotFoundError) return NextResponse.json({ error: err.message }, { status: 404 });
    return unexpectedErrorResponse("competitors-advisor", err, "Could not ask the advisor.");
  }
}
