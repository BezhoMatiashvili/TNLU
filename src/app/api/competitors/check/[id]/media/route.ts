import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { isUuid } from "@/lib/inventory/images";
import type { KeyFrame } from "@/lib/competitors/media";

// Session-protected by src/proxy.ts. ?frame=N serves key frame N of the checked draft (JPEG).
type Ctx = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, ctx: Ctx) {
  const { id } = await ctx.params;
  if (!isUuid(id)) return NextResponse.json({ error: "Not found." }, { status: 404 });
  const index = Number(request.nextUrl.searchParams.get("frame") ?? 0);
  const row = await prisma.competitorAdCheck.findUnique({ where: { id }, select: { frames: true } });
  const frame = Number.isInteger(index) && index >= 0 ? ((row?.frames as KeyFrame[] | null) ?? [])[index] : undefined;
  if (!frame) return NextResponse.json({ error: "Not found." }, { status: 404 });
  const bytes = Buffer.from(frame.jpegBase64, "base64");
  return new Response(bytes, {
    headers: {
      "Content-Type": "image/jpeg",
      "Content-Length": String(bytes.byteLength),
      "Cache-Control": "private, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
