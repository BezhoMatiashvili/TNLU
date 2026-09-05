import { NextRequest, NextResponse } from "next/server";
import {
  deleteProductImage,
  isUuid,
  makePrimaryImage,
  moveProductImage,
  ProductImageNotFoundError,
} from "@/lib/inventory/images";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";

export async function POST(
  request: NextRequest,
  ctx: RouteContext<"/api/products/[productId]/images/[imageId]">,
) {
  const { productId, imageId } = await ctx.params;
  if (!isUuid(productId) || !isUuid(imageId)) {
    return NextResponse.json({ error: "Image not found." }, { status: 404 });
  }
  const body = await request.json().catch(() => ({}));
  const action = typeof body.action === "string" ? body.action : null;

  try {
    if (action === "delete") {
      await deleteProductImage(productId, imageId);
      return NextResponse.json({ ok: true });
    }
    if (action === "move_up" || action === "move_down") {
      const images = await moveProductImage(productId, imageId, action === "move_up" ? "up" : "down");
      return NextResponse.json({ ok: true, images });
    }
    if (action === "make_primary") {
      const images = await makePrimaryImage(productId, imageId);
      return NextResponse.json({ ok: true, images });
    }
    return NextResponse.json(
      { error: 'action must be one of "delete", "move_up", "move_down", or "make_primary".' },
      { status: 400 },
    );
  } catch (err) {
    if (err instanceof ProductImageNotFoundError) {
      return NextResponse.json({ error: err.message }, { status: 404 });
    }
    return unexpectedErrorResponse("products/[productId]/images/[imageId]", err, "Could not update the image.");
  }
}
