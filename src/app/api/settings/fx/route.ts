import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";
import { MAX_GEL_PER_UNIT, MIN_GEL_PER_UNIT } from "@/lib/fx/core";
import { FxSettingsError, readFxOverview, saveManualFxRate } from "@/lib/fx/sync";

// Session-protected by src/proxy.ts like every /api/settings route. Reads the database only:
// NBG is fetched by the scheduler (lib/fx/scheduler.ts), never on a page view.

const bodySchema = z.object({
  currency: z.string().trim().regex(/^[A-Za-z]{3}$/),
  /** GEL per one unit; null removes the manual rate. */
  gelPerUnit: z.number().min(MIN_GEL_PER_UNIT).max(MAX_GEL_PER_UNIT).nullable(),
});

export async function GET() {
  try {
    return NextResponse.json(await readFxOverview());
  } catch (err) {
    return unexpectedErrorResponse("fx-settings", err, "კურსების ჩატვირთვა ვერ მოხერხდა.");
  }
}

/** { currency: "USD", gelPerUnit: 2.7 } sets the owner's fallback rate; gelPerUnit: null removes it. */
export async function PUT(request: NextRequest) {
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: `კურსი უნდა იყოს რიცხვი ${MIN_GEL_PER_UNIT}-დან ${MAX_GEL_PER_UNIT}-მდე (ლარი ერთ ერთეულზე), ვალუტა — სამი ლათინური ასო, მაგ. USD.` },
      { status: 400 },
    );
  }
  try {
    await saveManualFxRate(parsed.data.currency, parsed.data.gelPerUnit);
    return NextResponse.json(await readFxOverview());
  } catch (err) {
    if (err instanceof FxSettingsError) return NextResponse.json({ error: err.message }, { status: 400 });
    return unexpectedErrorResponse("fx-settings", err, "შენახვა ვერ მოხერხდა.");
  }
}
