import { NextRequest, NextResponse } from "next/server";
import { isAuthorizedRequest } from "@/lib/auth/apiAuth";
import { jsonError, parseBody } from "@/lib/purchasing/http";
import { supplierInputSchema } from "@/lib/purchasing/schemas";
import { createSupplier, listSuppliers } from "@/lib/purchasing/suppliers";

export async function GET(request: NextRequest) {
  if (!(await isAuthorizedRequest(request))) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  const activeOnly = request.nextUrl.searchParams.get("active") === "1";
  return NextResponse.json({ suppliers: await listSuppliers({ activeOnly }) });
}

export async function POST(request: NextRequest) {
  if (!(await isAuthorizedRequest(request))) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  const body = await request.json().catch(() => ({}));
  try {
    const supplier = await createSupplier(parseBody(supplierInputSchema, body));
    return NextResponse.json({ supplier }, { status: 201 });
  } catch (err) {
    return jsonError(err);
  }
}
