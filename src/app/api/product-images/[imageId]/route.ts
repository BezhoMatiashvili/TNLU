import { NextRequest, NextResponse } from "next/server";
import { getImageBytes, isUuid } from "@/lib/inventory/images";

// Public (bypassed in src/proxy.ts): the chat widget's host page and customers'
// browsers fetch these without an admin session. Image ids are uuids and the bytes
// behind an id never change (replacing a photo is delete + new id), so the immutable
// cache header is safe and stops the dashboard re-downloading thumbnails on every
// navigation.
export async function GET(request: NextRequest, ctx: RouteContext<"/api/product-images/[imageId]">) {
  const { imageId } = await ctx.params;
  if (!isUuid(imageId)) {
    return NextResponse.json({ error: "Image not found." }, { status: 404 });
  }

  const variant = request.nextUrl.searchParams.get("v") === "thumb" ? "thumb" : "full";
  const image = await getImageBytes(imageId, variant);
  if (!image) {
    return NextResponse.json({ error: "Image not found." }, { status: 404 });
  }

  return new Response(image.bytes, {
    headers: {
      "Content-Type": image.mimeType,
      "Content-Length": String(image.bytes.byteLength),
      "Cache-Control": "public, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
