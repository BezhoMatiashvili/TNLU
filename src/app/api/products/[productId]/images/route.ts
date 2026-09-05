import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import {
  ACCEPTED_UPLOAD_MIME,
  addProductImage,
  InvalidImageError,
  isUuid,
  MAX_UPLOAD_BYTES,
  ProductImageLimitError,
} from "@/lib/inventory/images";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";

/**
 * Multipart upload of ONE photo (field "file"). One file per request keeps each
 * request well under the proxy body buffer (next.config.ts) and lets the form report
 * per-file success.
 */
export async function POST(request: NextRequest, ctx: RouteContext<"/api/products/[productId]/images">) {
  const { productId } = await ctx.params;
  if (!isUuid(productId)) {
    return NextResponse.json({ error: "Product not found." }, { status: 404 });
  }
  const product = await prisma.product.findUnique({ where: { id: productId }, select: { id: true } });
  if (!product) {
    return NextResponse.json({ error: "Product not found." }, { status: 404 });
  }

  const formData = await request.formData().catch(() => null);
  const file = formData?.get("file");
  if (!(file instanceof File)) {
    return NextResponse.json({ error: 'A file is required in the multipart field "file".' }, { status: 400 });
  }
  if (!ACCEPTED_UPLOAD_MIME.has(file.type)) {
    return NextResponse.json({ error: "Only JPEG, PNG and WebP images are accepted." }, { status: 415 });
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    return NextResponse.json(
      { error: `Each image must be ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB or smaller.` },
      { status: 413 },
    );
  }

  try {
    const image = await addProductImage(productId, new Uint8Array(await file.arrayBuffer()));
    return NextResponse.json({ ok: true, image });
  } catch (err) {
    if (err instanceof ProductImageLimitError) {
      return NextResponse.json({ error: err.message }, { status: 409 });
    }
    if (err instanceof InvalidImageError) {
      return NextResponse.json({ error: err.message }, { status: 422 });
    }
    return unexpectedErrorResponse("products/[productId]/images", err, "Could not upload the image.");
  }
}
