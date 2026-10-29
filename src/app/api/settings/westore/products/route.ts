import { NextRequest, NextResponse } from "next/server";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";
import { WestoreAccountError } from "@/lib/westore/account";
import { getWestoreOverview, saveProductLinks, type LinkInput } from "@/lib/westore/catalog";
import { WestoreError } from "@/lib/westore/client";

function parseLinks(raw: unknown): LinkInput[] | null {
  if (!Array.isArray(raw)) return null;
  const links: LinkInput[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || typeof entry.productId !== "string") return null;
    const number = typeof entry.number === "string" ? entry.number : null;
    const weightKg = entry.weightKg == null || entry.weightKg === "" ? null : Number(entry.weightKg);
    links.push({ productId: entry.productId, number, weightKg });
  }
  return links;
}

/** Saves which Westore product number (and per-unit weight) each TNLU item ships as. */
export async function PUT(request: NextRequest) {
  const body = await request.json().catch(() => ({}));
  const links = parseLinks(body.links);
  if (!links) return NextResponse.json({ error: "Expected { links: [{ productId, number, weightKg }] }." }, { status: 400 });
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
