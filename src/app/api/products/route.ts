import { NextRequest, NextResponse } from "next/server";
import {
  createProduct,
  listProducts,
  parseCreateInput,
  ProductSkuConflictError,
} from "@/lib/inventory/products";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";

// Protected by src/proxy.ts's session-cookie gate like every other /api/* route.

export async function GET(request: NextRequest) {
  const q = request.nextUrl.searchParams.get("q") ?? undefined;
  const { products, totalCount } = await listProducts({ q, pageSize: 200 });
  return NextResponse.json({ products, totalCount });
}

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => ({}));
  const parsed = parseCreateInput(typeof body === "object" && body !== null ? body : {});
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: 400 });
  }

  try {
    const product = await createProduct(parsed.value);
    return NextResponse.json({ ok: true, product });
  } catch (err) {
    if (err instanceof ProductSkuConflictError) {
      return NextResponse.json({ error: err.message }, { status: 409 });
    }
    return unexpectedErrorResponse("products", err, "Could not create the product.");
  }
}
