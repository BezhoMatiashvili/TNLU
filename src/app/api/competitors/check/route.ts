import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse, after } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { CTA_TYPES, listChecks, runCheck } from "@/lib/competitors/checker";
import { MAX_DRAFT_BYTES, MAX_REQUEST_BYTES, saveDraftMedia, sniffMedia } from "@/lib/competitors/checkerUpload";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";

// Session-protected by src/proxy.ts like every /api/* route.

const Fields = z.object({
  productSku: z.string().trim().min(1).max(80),
  primaryText: z.string().trim().max(5_000).optional(),
  headline: z.string().trim().max(255).optional(),
  cta: z.enum(CTA_TYPES).optional(),
});

/** Two checks at a time: each holds a video in memory while Gemini watches it. */
const MAX_RUNNING = 2;

export async function GET() {
  try {
    return NextResponse.json({ checks: await listChecks() });
  } catch (err) {
    return unexpectedErrorResponse("competitors-check", err, "Could not load the checks.");
  }
}

/**
 * Starts a pre-flight check of a draft ad (multipart: productSku, primaryText, headline, cta, file?).
 * Returns at once with the check id; the check runs in the background (~1-2 min) and is polled.
 */
export async function POST(request: NextRequest) {
  // Bodies over the proxy's 20 MB cap arrive truncated, so refuse them before reading.
  const length = Number(request.headers.get("content-length") ?? 0);
  if (length > MAX_REQUEST_BYTES) return NextResponse.json({ error: "The file is too large (max 19 MB)." }, { status: 413 });
  const form = await request.formData().catch(() => null);
  if (!form) return NextResponse.json({ error: "Send the draft as a form." }, { status: 400 });
  const text = (name: string) => {
    const v = form.get(name);
    return typeof v === "string" && v.trim() ? v : undefined;
  };
  const parsed = Fields.safeParse({ productSku: text("productSku"), primaryText: text("primaryText"), headline: text("headline"), cta: text("cta") });
  if (!parsed.success) return NextResponse.json({ error: "Pick one of our products and check the text fields." }, { status: 400 });
  const file = form.get("file");
  const upload = file instanceof File && file.size > 0 ? file : null;
  if (!upload && !parsed.data.primaryText) return NextResponse.json({ error: "Add the ad text, a video or an image." }, { status: 400 });
  if (upload && upload.size > MAX_DRAFT_BYTES) return NextResponse.json({ error: "The file is too large (max 19 MB)." }, { status: 413 });

  try {
    if (!(await prisma.product.findUnique({ where: { sku: parsed.data.productSku }, select: { id: true } }))) {
      return NextResponse.json({ error: "Unknown product." }, { status: 400 });
    }
    const running = await prisma.competitorAdCheck.count({ where: { status: "running", createdAt: { gt: new Date(Date.now() - 15 * 60_000) } } });
    if (running >= MAX_RUNNING) return NextResponse.json({ error: "Two checks are already running — try again in a minute." }, { status: 429 });

    const id = randomUUID();
    let mediaKind: string | null = null;
    let mediaFile: string | null = null;
    if (upload) {
      const bytes = new Uint8Array(await upload.arrayBuffer());
      const sniffed = sniffMedia(bytes);
      if (!sniffed) return NextResponse.json({ error: "Upload an MP4 or MOV video, or a JPEG, PNG or WebP image." }, { status: 415 });
      mediaFile = await saveDraftMedia(id, bytes, sniffed);
      mediaKind = sniffed.kind;
    }
    await prisma.competitorAdCheck.create({
      data: {
        id,
        productSku: parsed.data.productSku,
        primaryText: parsed.data.primaryText ?? null,
        headline: parsed.data.headline ?? null,
        cta: parsed.data.cta ?? "MESSAGE_PAGE",
        mediaKind,
        mediaFile,
        status: "running",
        steps: [],
      },
    });
    after(() => runCheck(id));
    return NextResponse.json({ ok: true, id }, { status: 202 });
  } catch (err) {
    return unexpectedErrorResponse("competitors-check", err, "Could not start the check.");
  }
}
