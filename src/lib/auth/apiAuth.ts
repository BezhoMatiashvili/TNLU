import { NextRequest } from "next/server";
import { SESSION_COOKIE, verifySessionToken } from "@/lib/auth/session";
import { safeCompare } from "@/lib/auth/timingSafeEqual";

/**
 * Checked inside each /api/ads/* route handler itself, not only via
 * middleware — the MCP server authenticates with INTERNAL_API_TOKEN (it has
 * no browser session), while the dashboard UI authenticates with the signed
 * session cookie. Either is sufficient.
 */
export async function isAuthorizedRequest(request: NextRequest): Promise<boolean> {
  const internalToken = process.env.INTERNAL_API_TOKEN;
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
  const internalToken = process.env.INTERNAL_API_TOKEN;
  const headerToken = request.headers.get("x-internal-api-token");
  return internalToken && headerToken && safeCompare(headerToken, internalToken) ? "mcp-client" : "dashboard-ui";
}
