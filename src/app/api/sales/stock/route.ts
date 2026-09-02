import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { isAuthorizedRequest, actorFromRequest } from "@/lib/auth/apiAuth";
import { applyStockDelta, setStockCount, type StockReason } from "@/lib/sales/stock";

const VALID_REASONS: StockReason[] = ["purchase", "adjustment", "initial_count", "sale", "cancel_restore"];

/**
 * The one write endpoint for stock outside a sale — counting a shelf, correcting
 * breakage, receiving goods. Both forms go through lib/sales/stock.ts inside a
 * transaction, so every change lands in the ledger with a reason attached; nothing here
 * writes stockQty directly.
 *
 * setTo   — "I counted the shelf and there are 12" (absolute)
 * delta   — "3 more arrived" / "one was broken" (relative)
 */
export async function POST(request: NextRequest) {
  if (!(await isAuthorizedRequest(request))) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const body = await request.json().catch(() => ({}));
  const sku = typeof body.sku === "string" ? body.sku.trim() : null;
  const productId = typeof body.productId === "string" ? body.productId : null;
  const note = typeof body.note === "string" ? body.note : null;
  const reason: StockReason = VALID_REASONS.includes(body.reason) ? body.reason : "adjustment";

  if (!sku && !productId) {
    return NextResponse.json({ error: "Either sku or productId is required." }, { status: 400 });
  }

  const product = productId
    ? await prisma.product.findUnique({ where: { id: productId } })
    : await prisma.product.findUnique({ where: { sku: sku! } });

  if (!product) {
    return NextResponse.json({ error: `No product matching ${sku ?? productId}.` }, { status: 404 });
  }

  const hasSetTo = body.setTo !== undefined && body.setTo !== null && body.setTo !== "";
  const hasDelta = body.delta !== undefined && body.delta !== null && body.delta !== "";

  if (hasSetTo === hasDelta) {
    return NextResponse.json(
      { error: "Provide exactly one of setTo (absolute count) or delta (relative change)." },
      { status: 400 },
    );
  }

  const actor = actorFromRequest(request);

  try {
    const result = await prisma.$transaction(async (tx) => {
      if (hasSetTo) {
        const newQty = Number(body.setTo);
        if (!Number.isInteger(newQty) || newQty < 0) {
          throw new Error("setTo must be a whole number of 0 or more.");
        }
        return setStockCount(tx, {
          productId: product.id,
          newQty,
          actor,
          note,
          reason: reason === "adjustment" ? "initial_count" : reason,
        });
      }

      const delta = Number(body.delta);
      if (!Number.isInteger(delta) || delta === 0) {
        throw new Error("delta must be a non-zero whole number.");
      }
      return applyStockDelta(tx, { productId: product.id, delta, reason, actor, note });
    });

    return NextResponse.json({ ok: true, product: result });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
