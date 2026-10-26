import { NextRequest, NextResponse } from "next/server";
import {
  MessengerLoginError,
  connectMessengerLogin,
  disconnectMessengerLogin,
  getMessengerLoginStatus,
  probeMessengerGate,
} from "@/lib/meta/messengerLogin";

// Session-protected by src/proxy.ts like every /api/settings route. No response ever carries
// a token — only page name, dates, scopes and validity.

export async function GET() {
  return NextResponse.json(await getMessengerLoginStatus());
}

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => ({}));

  if (body.action === "probe") {
    return NextResponse.json(await probeMessengerGate());
  }

  const userToken = typeof body.userToken === "string" ? body.userToken.trim() : "";
  if (!userToken) {
    return NextResponse.json({ error: "Paste the User token from Graph API Explorer." }, { status: 400 });
  }
  try {
    await connectMessengerLogin(userToken);
    return NextResponse.json(await getMessengerLoginStatus());
  } catch (err) {
    if (err instanceof MessengerLoginError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    // Graph error messages never include the request URL (lib/meta/client.ts builds them from
    // the response body), so neither the app secret nor the pasted token can leak through here.
    console.error("[messenger-login] connect failed:", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: err instanceof Error ? err.message : "Connect failed." }, { status: 500 });
  }
}

export async function DELETE() {
  await disconnectMessengerLogin();
  return NextResponse.json({ connected: false });
}
