import { NextResponse } from "next/server";

export async function GET() {
  const appId = process.env.META_APP_ID;
  const systemUserToken = process.env.META_SYSTEM_USER_TOKEN;
  const pageId = process.env.META_PAGE_ID;
  const graphVersion = process.env.META_GRAPH_API_VERSION || "v21.0";

  const configured = {
    META_APP_ID: Boolean(appId),
    META_APP_SECRET: Boolean(process.env.META_APP_SECRET),
    META_SYSTEM_USER_TOKEN: Boolean(systemUserToken),
    META_PAGE_ID: Boolean(pageId),
    META_BUSINESS_ID: Boolean(process.env.META_BUSINESS_ID),
  };

  const missing = Object.entries(configured)
    .filter(([, present]) => !present)
    .map(([key]) => key);

  if (missing.length > 0) {
    return NextResponse.json({
      ok: false,
      configured,
      missing,
      message: `Not configured — missing: ${missing.join(", ")}. See the Manual setup steps in README.md.`,
    });
  }

  try {
    const url = `https://graph.facebook.com/${graphVersion}/${pageId}?fields=name,category&access_token=${systemUserToken}`;
    const res = await fetch(url, { cache: "no-store" });
    const body = await res.json();

    if (!res.ok) {
      return NextResponse.json({
        ok: false,
        configured,
        missing: [],
        message: `Graph API call failed: ${body?.error?.message ?? res.statusText}`,
      });
    }

    return NextResponse.json({
      ok: true,
      configured,
      missing: [],
      message: `Connected — page "${body.name}" (${body.category ?? "no category"}).`,
    });
  } catch (err) {
    return NextResponse.json({
      ok: false,
      configured,
      missing: [],
      message: `Network error calling Graph API: ${(err as Error).message}`,
    });
  }
}
