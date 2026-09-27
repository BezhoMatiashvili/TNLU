import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { generateIdeas } from "@/lib/competitors/ideas";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";

const Body = z.object({
  productSku: z.string().min(1),
  sourceAdId: z.uuid().nullish(),
  instructions: z.string().trim().max(1_000).nullish(),
});

/** Gemini 2.5 Pro writes 3 ad variants for one of our products; Jev scores each (~30-90s). */
export async function POST(request: NextRequest) {
  const parsed = Body.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "Pick one of our products." }, { status: 400 });
  try {
    const res = await generateIdeas(parsed.data);
    if ("error" in res) return NextResponse.json({ error: res.error }, { status: 422 });
    return NextResponse.json({ ok: true, id: res.id });
  } catch (err) {
    return unexpectedErrorResponse("competitors-ideas", err, "Could not write the ads.");
  }
}
