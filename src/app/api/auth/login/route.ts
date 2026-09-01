import { NextRequest, NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import { createSessionToken, SESSION_COOKIE, SESSION_MAX_AGE_SECONDS } from "@/lib/auth/session";
import { safeCompare } from "@/lib/auth/timingSafeEqual";
import { clientIp, createRateLimiter } from "@/lib/rateLimit";

// Single fixed admin account with no lockout, so this is the most
// brute-forceable endpoint in the app — cap attempts well below the chat
// widget's limiter (10/min).
const loginLimiter = createRateLimiter(15 * 60_000, 5);

export async function POST(request: NextRequest) {
  if (loginLimiter.isLimited(clientIp(request))) {
    return NextResponse.json({ error: "Too many login attempts — please try again later." }, { status: 429 });
  }

  const { username, password } = await request.json().catch(() => ({}));

  const expectedUsername = process.env.ADMIN_USERNAME;
  const expectedHash = process.env.ADMIN_PASSWORD_HASH;

  if (!expectedUsername || !expectedHash) {
    return NextResponse.json(
      { error: "Admin credentials are not configured on the server." },
      { status: 500 },
    );
  }

  // Both checks always run (no short-circuit on username), and both use
  // constant-time comparisons — otherwise an early return on a wrong
  // username avoids bcrypt's cost and leaks, via response timing, whether a
  // guessed username is the valid one.
  const isValidUsername = typeof username === "string" && safeCompare(username, expectedUsername);
  const isValidPassword = typeof password === "string" && (await bcrypt.compare(password, expectedHash));

  if (!isValidUsername || !isValidPassword) {
    return NextResponse.json({ error: "Invalid username or password." }, { status: 401 });
  }

  const token = await createSessionToken(expectedUsername);
  const response = NextResponse.json({ ok: true });
  response.cookies.set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: SESSION_MAX_AGE_SECONDS,
  });
  return response;
}
