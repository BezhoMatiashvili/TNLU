import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";
import { listUnitCostRows } from "@/lib/dashboard/costs";
import {
  MAX_UNIT_COST_GEL,
  MAX_UNIT_COST_NOTE_CHARS,
  UnitCostError,
  saveManualUnitCost,
} from "@/lib/dashboard/unitCostStore";

// Session-protected by src/proxy.ts like every /api/settings route.

const bodySchema = z.object({
  productId: z.string().trim().min(1).max(100),
  /** GEL for one unit landed; null removes the owner's cost ("unknown", never 0). */
  gel: z.number().min(0).max(MAX_UNIT_COST_GEL).nullable(),
  note: z.string().max(MAX_UNIT_COST_NOTE_CHARS).nullable().optional(),
});

/** Sent with the list, so the client editor needn't import unitCostStore (a server module) for them. */
const LIMITS = { maxGel: MAX_UNIT_COST_GEL, maxNoteChars: MAX_UNIT_COST_NOTE_CHARS };

export async function GET() {
  try {
    return NextResponse.json({ items: await listUnitCostRows(), limits: LIMITS });
  } catch (err) {
    return unexpectedErrorResponse("unit-costs", err, "თვითღირებულებების ჩატვირთვა ვერ მოხერხდა.");
  }
}

/** { productId, gel, note? } sets one item's cost; gel: null removes it. Returns the refreshed list. */
export async function PUT(request: NextRequest) {
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: `თანხა უნდა იყოს 0-დან ${MAX_UNIT_COST_GEL}-მდე ლარი, შენიშვნა — მაქსიმუმ ${MAX_UNIT_COST_NOTE_CHARS} სიმბოლო.`,
      },
      { status: 400 },
    );
  }
  try {
    await saveManualUnitCost(parsed.data.productId, parsed.data.gel, parsed.data.note ?? null);
    return NextResponse.json({ items: await listUnitCostRows(), limits: LIMITS });
  } catch (err) {
    if (err instanceof UnitCostError) return NextResponse.json({ error: err.message }, { status: 400 });
    return unexpectedErrorResponse("unit-costs", err, "შენახვა ვერ მოხერხდა.");
  }
}
