import { test } from "node:test";
import assert from "node:assert/strict";

// The owner's corrections route (app/api/sales/orders/[orderId]/westore/link) at its door. Unlike
// the other tests here it loads a route, so Next's request types, the Prisma client and sharp come
// with it: loaded, never queried, because every request below is answered before any store call.
// Should a change ever let one through, DATABASE_URL points at a socket that doesn't exist, so it
// fails here instead of reaching a real database.

const TOKEN = "test-internal-token-".padEnd(48, "t");
const ORDER_ID = "0b6c1d2e-0000-4000-8000-000000000151";

process.env.INTERNAL_API_TOKEN = TOKEN;
process.env.SESSION_SECRET = "test-session-secret-".padEnd(48, "s");
process.env.DATABASE_URL = "postgresql://test@localhost/none?host=/nonexistent-tnlu-test-socket";

// Loaded only now: the Prisma client reads DATABASE_URL when its module loads.
const loaded = Promise.all([
  import("../../app/api/sales/orders/[orderId]/westore/link/route"),
  import("next/server"),
  import("../auth/session"),
]);

async function post(body: unknown, headers: Record<string, string>) {
  const [{ POST }, { NextRequest }] = await loaded;
  const request = new NextRequest(`http://localhost/api/sales/orders/${ORDER_ID}/westore/link`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const res = await POST(request, { params: Promise.resolve({ orderId: ORDER_ID }) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

test("over the internal token (MCP) clear_attention is refused like every owner correction, before the body is read", async () => {
  const bodies = [
    { action: "clear_attention", code: "customer_cancel_request" },
    { action: "link", westoreOrderId: "18224" },
    { action: "unlink", reason: "wrong" },
    { action: "allow_resend" },
  ];
  for (const body of bodies) {
    const res = await post(body, { "x-internal-api-token": TOKEN });
    assert.equal(res.status, 403, body.action);
    assert.match(String(res.body.error), /order page only/);
  }
  assert.equal((await post(bodies[0], {})).status, 401, "neither a token nor a session");
});

test("a browser session reaches clear_attention: a missing code, a non-text note or a malformed code is a 400", async () => {
  const [, , { SESSION_COOKIE, createSessionToken }] = await loaded;
  const cookie = `${SESSION_COOKIE}=${await createSessionToken("owner")}`;
  const bodies = [
    { action: "clear_attention" },
    { action: "clear_attention", code: 7 },
    { action: "clear_attention", code: "needs_owner", note: { text: "x" } },
    { action: "clear_attention", code: "needs owner; drop" },
  ];
  for (const body of bodies) {
    const res = await post(body, { cookie });
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  const unknown = await post({ action: "dismiss" }, { cookie });
  assert.equal(unknown.status, 400);
  assert.match(String(unknown.body.error), /clear_attention/);
});
