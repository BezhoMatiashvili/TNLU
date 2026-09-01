import { NextResponse } from "next/server";
import { SESSION_COOKIE } from "@/lib/auth/session";

export async function POST() {
  const response = NextResponse.json({ ok: true });
  // Explicit path (matching login's cookies.set) rather than relying on
  // cookies.delete()'s default — a mismatched path means the browser treats
  // it as a different cookie and the original session cookie is never cleared.
  response.cookies.set(SESSION_COOKIE, "", { path: "/", maxAge: 0 });
  return response;
}
