import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { readBotLearningToggle, saveBotLearningToggle } from "@/lib/botLearning/toggle";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";

// Session-protected by src/proxy.ts like every /api/settings route. Its neighbour /api/settings/bot
// is on the proxy's token list for Claude; this one is not: set_bot_learning
// (mcp-server/src/botLessonTools.ts) writes the switches through toggle.ts itself.

/** Either switch alone or both; the one not named keeps its value (toggle.ts). */
const bodySchema = z
  .object({ enabled: z.boolean().optional(), autoApply: z.boolean().optional() })
  .refine((body) => body.enabled !== undefined || body.autoApply !== undefined);

export async function GET() {
  try {
    return NextResponse.json(await readBotLearningToggle());
  } catch (err) {
    return unexpectedErrorResponse("settings/bot/learning", err, "Could not read the learning switches.");
  }
}

/** { enabled?, autoApply? }: learning from the owner's replies on or off, and whether safe lessons go live by themselves. */
export async function POST(request: NextRequest) {
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "enabled and/or autoApply (true or false) are required." }, { status: 400 });
  }
  try {
    return NextResponse.json({ ok: true, ...(await saveBotLearningToggle(parsed.data, "owner")) });
  } catch (err) {
    return unexpectedErrorResponse("settings/bot/learning", err, "Could not save the switch.");
  }
}
