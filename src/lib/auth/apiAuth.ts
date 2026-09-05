import { NextRequest } from "next/server";
import { SESSION_COOKIE, verifySessionToken } from "@/lib/auth/session";
import { assertStrongSecret } from "@/lib/auth/secretGuard";
import { safeCompare } from "@/lib/auth/timingSafeEqual";

/**
 * Checked inside each /api/ads/* route handler itself, not only via
 * middleware — the MCP server authenticates with INTERNAL_API_TOKEN (it has
 * no browser session), while the dashboard UI authenticates with the signed
 * session cookie. Either is sufficient.
 */
export async function isAuthorizedRequest(request: NextRequest): Promise<boolean> {
  const internalToken = assertStrongSecret("INTERNAL_API_TOKEN", process.env.INTERNAL_API_TOKEN);
  const headerToken = request.headers.get("x-internal-api-token");
  if (internalToken && headerToken && safeCompare(headerToken, internalToken)) {
    return true;
  }

  const sessionCookie = request.cookies.get(SESSION_COOKIE)?.value;
  if (sessionCookie) {
    const session = await verifySessionToken(sessionCookie);
    if (session) return true;
  }

  return false;
}

export function actorFromRequest(request: NextRequest): string {
  return isInternalTokenRequest(request) ? "mcp-client" : "dashboard-ui";
}

/**
 * True when the caller presented the server-side shared secret — the MCP server, or an
 * operator script. Distinct from isAuthorizedRequest, which also accepts a browser
 * session: this answers "is this us, not a visitor", which is what the public chat
 * endpoint needs to tell an operator test apart from a real customer.
 */
export function isInternalTokenRequest(request: NextRequest): boolean {
  const internalToken = assertStrongSecret("INTERNAL_API_TOKEN", process.env.INTERNAL_API_TOKEN);
  const headerToken = request.headers.get("x-internal-api-token");
  return Boolean(internalToken && headerToken && safeCompare(headerToken, internalToken));
}
