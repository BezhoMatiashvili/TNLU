import { NextRequest, NextResponse } from "next/server";
import { isUuid } from "@/lib/inventory/images";
import {
  deleteProduct,
  getProductDetail,
  parseUpdateInput,
  ProductHasHistoryError,
  ProductNotFoundError,
  ProductSkuConflictError,
  updateProduct,
} from "@/lib/inventory/products";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";

export async function GET(_request: NextRequest, ctx: RouteContext<"/api/products/[productId]">) {
  const { productId } = await ctx.params;
  const product = isUuid(productId) ? await getProductDetail(productId) : null;
  if (!product) {
    return NextResponse.json({ error: "Product not found." }, { status: 404 });
  }
  return NextResponse.json({ product });
}

export async function POST(request: NextRequest, ctx: RouteContext<"/api/products/[productId]">) {
  const { productId } = await ctx.params;
  if (!isUuid(productId)) {
    return NextResponse.json({ error: "Product not found." }, { status: 404 });
  }
  const body = await request.json().catch(() => ({}));
  const action = typeof body.action === "string" ? body.action : null;

  try {
    if (action === "update") {
      const parsed = parseUpdateInput(body);
      if (!parsed.ok) {
        return NextResponse.json({ error: parsed.error }, { status: 400 });
      }
      const product = await updateProduct(productId, parsed.value);
      return NextResponse.json({ ok: true, product });
    }

    if (action === "set_active") {
      if (typeof body.isActive !== "boolean") {
        return NextResponse.json({ error: "isActive (boolean) is required for action=set_active." }, { status: 400 });
      }
      const product = await updateProduct(productId, { isActive: body.isActive });
      return NextResponse.json({ ok: true, product });
    }

    if (action === "delete") {
      await deleteProduct(productId);
      return NextResponse.json({ ok: true });
    }

    return NextResponse.json(
      { error: 'action must be one of "update", "set_active", or "delete".' },
      { status: 400 },
    );
  } catch (err) {
    if (err instanceof ProductNotFoundError) {
      return NextResponse.json({ error: err.message }, { status: 404 });
    }
    if (err instanceof ProductSkuConflictError || err instanceof ProductHasHistoryError) {
      return NextResponse.json({ error: err.message }, { status: 409 });
    }
    return unexpectedErrorResponse("products/[productId]", err, "Could not update the product.");
  }
}
