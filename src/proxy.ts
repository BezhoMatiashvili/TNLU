import { NextRequest, NextResponse } from "next/server";
import { SESSION_COOKIE, verifySessionToken } from "@/lib/auth/session";
import { assertStrongSecret } from "@/lib/auth/secretGuard";
import { safeCompare } from "@/lib/auth/timingSafeEqual";

// /chat, /chat-widget.js and /api/chat are the public-facing chat widget — visitors
// hitting these have no admin session (they aren't logged into the dashboard), so
// they must bypass the cookie check below entirely, unlike every other route here.
// /api/webhooks/meta is Meta calling us directly — it has no cookie either, and
// authenticates itself via the GET verify-token / POST signature check instead (see
// that route for why).
// /privacy is the privacy policy Meta's App Review links to from the app's Basic
// Settings — it has to be reachable by Meta's reviewer and by the public, neither of
// whom has a dashboard session.
const PUBLIC_PATHS = [
  "/login",
  "/chat",
  "/chat-widget.js",
  "/api/chat",
  "/api/webhooks/meta",
  "/privacy",
];

// Exact routes, not prefixes: /api/settings/westore and /api/settings/messenger-login hold
// credentials and must stay browser-only.
const UUID = "[0-9a-f-]{36}";
const MCP_TOKEN_ROUTES = [
  /^\/api\/ads\//,
  /^\/api\/sales\//,
  /^\/api\/purchasing\//,
  new RegExp(`^/api/products(/${UUID})?$`),
  new RegExp(`^/api/offers(/${UUID})?$`),
  /^\/api\/settings\/bot$/,
  /^\/api\/conversations\/[^/]+\/bot-toggle$/,
  new RegExp(`^/api/competitors/(ads/${UUID}/(analyze|teardown)|ideas|insights|scan|voice|profiles|keywords(/${UUID})?|pages/\\d+)$`),
];

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // /api/product-images/* is GET-only catalog photo bytes: the public chat widget's
  // host page and Messenger users' browsers load them without any admin session.
  if (
    PUBLIC_PATHS.some((path) => pathname === path) ||
    pathname.startsWith("/api/auth/") ||
    pathname.startsWith("/api/product-images/")
  ) {
    return NextResponse.next();
  }

  // The MCP server has no browser session — it authenticates with the shared
  // INTERNAL_API_TOKEN header instead. Let it past the cookie check here, for the
  // routes its tools call and nothing else. Ads, sales and purchasing handlers
  // re-validate the header themselves (isAuthorizedRequest); for the rest this check is
  // the gate, exactly as the cookie check is for the browser.
  if (MCP_TOKEN_ROUTES.some((route) => route.test(pathname))) {
    const internalToken = assertStrongSecret("INTERNAL_API_TOKEN", process.env.INTERNAL_API_TOKEN);
    const headerToken = request.headers.get("x-internal-api-token");
    if (headerToken && safeCompare(headerToken, internalToken)) {
      return NextResponse.next();
    }
  }

  const token = request.cookies.get(SESSION_COOKIE)?.value;
  const session = token ? await verifySessionToken(token) : null;

  if (!session) {
    if (pathname.startsWith("/api/")) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const loginUrl = new URL("/login", request.url);
    loginUrl.searchParams.set("next", pathname);
    return NextResponse.redirect(loginUrl);
  }

  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
