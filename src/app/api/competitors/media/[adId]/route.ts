import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { isUuid } from "@/lib/inventory/images";
import { archiveFilePath, parseArchive, parseRange } from "@/lib/competitors/archive";
import type { KeyFrame } from "@/lib/competitors/media";

// Session-protected (src/proxy.ts): competitor creatives are for the dashboard only.
//   ?file=video|image|poster  the archived creative file (HTTP Range supported, so <video> can seek)
//   ?frame=N                  key frame N of a measured video
//   (nothing)                 the ad's thumbnail
// Files are looked up through the ad's own archive entries — the query never names a path.

const HEADERS = { "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff" };

async function archivedFile(request: NextRequest, adId: string, kind: string) {
  const row = await prisma.competitorAd.findUnique({ where: { id: adId }, select: { archive: true } });
  const entry = parseArchive(row?.archive).find((e) => e.kind === kind);
  const file = entry ? await archiveFilePath(entry) : null;
  if (!entry || !file) return NextResponse.json({ error: "Not found." }, { status: 404 });

  const range = parseRange(request.headers.get("range"), file.size);
  if (range === "unsatisfiable") {
    return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${file.size}`, ...HEADERS } });
  }
  const { start, end } = range ?? { start: 0, end: file.size - 1 };
  const stream = Readable.toWeb(createReadStream(file.path, { start, end })) as ReadableStream<Uint8Array>;
  return new Response(stream, {
    status: range ? 206 : 200,
    headers: {
      "Content-Type": entry.mimeType,
      "Content-Length": String(end - start + 1),
      "Accept-Ranges": "bytes",
      ...(range ? { "Content-Range": `bytes ${start}-${end}/${file.size}` } : {}),
      ...HEADERS,
    },
  });
}

export async function GET(request: NextRequest, ctx: RouteContext<"/api/competitors/media/[adId]">) {
  const { adId } = await ctx.params;
  if (!isUuid(adId)) return NextResponse.json({ error: "Not found." }, { status: 404 });

  const fileParam = request.nextUrl.searchParams.get("file");
  if (fileParam !== null) {
    if (!["video", "image", "poster"].includes(fileParam)) return NextResponse.json({ error: "Not found." }, { status: 404 });
    return archivedFile(request, adId, fileParam);
  }

  const frameParam = request.nextUrl.searchParams.get("frame");
  let bytes: Uint8Array | null = null;
  if (frameParam !== null) {
    const row = await prisma.competitorAd.findUnique({ where: { id: adId }, select: { frames: true } });
    const frame = ((row?.frames as KeyFrame[] | null) ?? [])[Number(frameParam)];
    bytes = frame ? Buffer.from(frame.jpegBase64, "base64") : null;
  } else {
    const row = await prisma.competitorAd.findUnique({ where: { id: adId }, select: { thumb: true } });
    bytes = row?.thumb ?? null;
  }
  if (!bytes) return NextResponse.json({ error: "Not found." }, { status: 404 });

  return new Response(Buffer.from(bytes), {
    headers: {
      "Content-Type": "image/jpeg",
      "Content-Length": String(bytes.byteLength),
      // A re-analysis can replace the thumbnail, so cache briefly rather than immutably.
      ...HEADERS,
    },
  });
}
