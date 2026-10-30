import { NextRequest, NextResponse } from "next/server";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";
import { WestoreAccountError } from "@/lib/westore/account";
import { getWestoreOverview, saveProductLinks, type LinkInput } from "@/lib/westore/catalog";
import { WestoreError } from "@/lib/westore/client";

/**
 * One entry per item: { productId, mode, number?, weightKg?, hostProductId? }.
 *  - mode "product": ships as Westore product `number` (weight optional);
 *  - mode "inside":  rides in `hostProductId`'s box, never a cart line of its own;
 *  - mode "none":    not linked.
 * An entry without `mode` is the older client's { productId, number, weightKg }, which can't show
 * an inside link; catalog.ts keeps such a link when that client saves an empty number.
 */
function parseLinks(raw: unknown): LinkInput[] | null {
  if (!Array.isArray(raw)) return null;
  const links: LinkInput[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || typeof entry.productId !== "string") return null;
    const { productId, mode } = entry as Record<string, unknown> & { productId: string };
    if (mode === "none") {
      // An explicit mode with no number clears the link, an inside one included.
      links.push({ productId, mode: "product", number: null, weightKg: null });
      continue;
    }
    if (mode === "inside") {
      const host = typeof entry.hostProductId === "string" ? entry.hostProductId : null;
      links.push({ productId, mode: "inside", hostProductId: host });
      continue;
    }
    if (mode !== undefined && mode !== null && mode !== "product") return null;
    const number = typeof entry.number === "string" ? entry.number : null;
    const weightKg = entry.weightKg == null || entry.weightKg === "" ? null : Number(entry.weightKg);
    links.push({ productId, ...(mode === "product" ? { mode } : {}), number, weightKg });
  }
  return links;
}

/** Saves how each TNLU item ships at Westore: as a Westore product, inside another item's box, or not at all. */
export async function PUT(request: NextRequest) {
  const body = await request.json().catch(() => ({}));
  const links = parseLinks(body.links);
  if (!links) {
    return NextResponse.json(
      { error: 'Expected { links: [{ productId, mode: "product" | "inside" | "none", number?, weightKg?, hostProductId? }] }.' },
      { status: 400 },
    );
  }
  try {
    await saveProductLinks(links);
    return NextResponse.json(await getWestoreOverview());
  } catch (err) {
    if (err instanceof WestoreAccountError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    if (err instanceof WestoreError) {
      return NextResponse.json({ error: err.message }, { status: 502 });
    }
    return unexpectedErrorResponse("westore-links", err, "Saving the product links failed.");
  }
}
