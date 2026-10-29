import { NextRequest, NextResponse } from "next/server";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";
import { WestoreAccountError, connectWestore, disconnectWestore } from "@/lib/westore/account";
import { getWestoreOverview } from "@/lib/westore/catalog";
import { WestoreError } from "@/lib/westore/client";

// Session-protected by src/proxy.ts like every /api/settings route. No response ever carries
// the Westore password or API token — only the ID number, Westore's company ID and dates.

export async function GET() {
  return NextResponse.json(await getWestoreOverview());
}

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => ({}));
  const idnumber = typeof body.idnumber === "string" ? body.idnumber : "";
  const password = typeof body.password === "string" ? body.password : "";
  try {
    await connectWestore(idnumber, password);
    return NextResponse.json(await getWestoreOverview());
  } catch (err) {
    if (err instanceof WestoreAccountError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    if (err instanceof WestoreError) {
      return NextResponse.json({ error: err.message }, { status: 502 });
    }
    return unexpectedErrorResponse("westore-connect", err, "Connect failed.");
  }
}

export async function DELETE() {
  await disconnectWestore();
  return NextResponse.json(await getWestoreOverview());
}
