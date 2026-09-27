import { NextRequest, NextResponse } from "next/server";
import { isAuthorizedRequest } from "@/lib/auth/apiAuth";
import { jsonError, parseBody } from "@/lib/purchasing/http";
import { getRestockPlan, saveRestockSettings } from "@/lib/purchasing/restock";
import { restockSettingsSchema } from "@/lib/purchasing/restockPlan";

/** The restock plan (GET) and the assumptions behind it (PUT: lead time, buffer, planned pace…). */
export async function GET(request: NextRequest) {
  if (!(await isAuthorizedRequest(request))) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  return NextResponse.json({ plan: await getRestockPlan() });
}

export async function PUT(request: NextRequest) {
  if (!(await isAuthorizedRequest(request))) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  const body = await request.json().catch(() => ({}));
  try {
    await saveRestockSettings(parseBody(restockSettingsSchema, body));
    return NextResponse.json({ plan: await getRestockPlan() });
  } catch (err) {
    return jsonError(err);
  }
}
