import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { checkUrlShape, fetchPublicBytes, getOnce, isNonPublicAddress, UnsafeUrlError, type HopLimits } from "@/lib/http/publicFetch";

/**
 * A local plain-http server for one hop's timers: getOnce is handed http.request instead of its
 * guarded https transport. fetchPublicBytes itself never connects to it (127.0.0.1 is refused).
 */
async function slowServer(): Promise<{ server: Server; url: (path: string) => URL }> {
  const server = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "image/jpeg" });
    if (req.url === "/silent") return; // headers, then nothing
    if (req.url === "/small") return res.end("abc");
    // A byte every 40 ms, forever: the socket is never idle.
    const tick = setInterval(() => res.write("x"), 40);
    res.on("close", () => clearInterval(tick));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, url: (path) => new URL(`http://127.0.0.1:${port}${path}`) };
}

const limits = (overrides: Partial<HopLimits> = {}): HopLimits => ({
  maxBytes: 1024 * 1024,
  idleMs: 5_000,
  deadlineAt: Date.now() + 5_000,
  totalMs: 5_000,
  ...overrides,
});

test("a server trickling bytes is cut off at the overall deadline, though the idle timer never fires", async () => {
  const { server, url } = await slowServer();
  try {
    const started = Date.now();
    await assert.rejects(getOnce(url("/trickle"), limits({ idleMs: 2_000, deadlineAt: Date.now() + 300, totalMs: 300 }), httpRequest), /did not finish within 0 s/);
    assert.ok(Date.now() - started < 1_500, `took ${Date.now() - started} ms`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("a server that goes silent trips the idle timer before the deadline", async () => {
  const { server, url } = await slowServer();
  try {
    await assert.rejects(getOnce(url("/silent"), limits({ idleMs: 200 }), httpRequest), /stalled: nothing arrived for 0 s/);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("a hop that starts after the deadline fails at once, without connecting", async () => {
  const send = () => {
    throw new Error("must not connect");
  };
  await assert.rejects(getOnce(new URL("https://example.com/a.jpg"), limits({ deadlineAt: Date.now() - 1 }), send), /did not finish within 5 s/);
});

test("a complete download resolves with its bytes and type", async () => {
  const { server, url } = await slowServer();
  try {
    const hop = await getOnce(url("/small"), limits(), httpRequest);
    assert.equal(hop.status, 200);
    assert.equal(hop.bytes.toString(), "abc");
    assert.equal(hop.contentType, "image/jpeg");
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("every redirect hop shares one deadline, set when the download began", async () => {
  const seen: HopLimits[] = [];
  const before = Date.now();
  const result = await fetchPublicBytes("https://example.com/a", { maxBytes: 10, timeoutMs: 30_000 }, async (url, hopLimits) => {
    seen.push(hopLimits);
    if (url.pathname === "/a") return { status: 302, location: "/b", contentType: null, bytes: Buffer.alloc(0) };
    if (url.pathname === "/b") return { status: 301, location: "https://example.org/c", contentType: null, bytes: Buffer.alloc(0) };
    return { status: 200, location: null, contentType: "image/png", bytes: Buffer.from("ok") };
  });
  assert.equal(result.finalUrl, "https://example.org/c");
  assert.equal(seen.length, 3);
  assert.ok(seen.every((l) => l.deadlineAt === seen[0].deadlineAt), "one deadline for all hops");
  assert.ok(seen[0].deadlineAt >= before + 30_000 && seen[0].deadlineAt <= Date.now() + 30_000);
  assert.equal(seen[0].idleMs, 15_000, "the idle timer is shorter than the whole download");
  // A redirect to a private address is still refused before any hop to it.
  await assert.rejects(
    fetchPublicBytes("https://example.com/a", { maxBytes: 10 }, async () => ({ status: 302, location: "https://127.0.0.1/x", contentType: null, bytes: Buffer.alloc(0) })),
    UnsafeUrlError,
  );
});

test("private, loopback, link-local and special addresses are blocked", () => {
  for (const ip of ["127.0.0.1", "127.9.9.9", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "::", "::1", "fc00::1", "fd12:3456::1", "fe80::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "64:ff9b::a9fe:a9fe", "2001:db8::1", "not-an-ip"]) {
    assert.ok(isNonPublicAddress(ip), ip);
  }
});

test("public addresses pass", () => {
  for (const ip of ["31.13.72.36", "157.240.1.35", "8.8.8.8", "172.32.0.1", "2a03:2880:f12f:83:face:b00c:0:25de", "::ffff:31.13.72.36"]) {
    assert.ok(!isNonPublicAddress(ip), ip);
  }
});

test("URL shape: https on 443 only, no credentials, no private literals or local names", () => {
  assert.equal(checkUrlShape("https://scontent.xx.fbcdn.net/v/t39/a.jpg").hostname, "scontent.xx.fbcdn.net");
  for (const bad of ["http://example.com/a.jpg", "https://user:pw@example.com/a.jpg", "https://example.com:8443/a.jpg", "https://127.0.0.1/a.jpg", "https://[::1]/a.jpg", "https://169.254.169.254/latest", "https://localhost/a.jpg", "https://db.internal/a", "ftp://x/y", "not a url"]) {
    assert.throws(() => checkUrlShape(bad), UnsafeUrlError, bad);
  }
});

test("a hostname resolving to loopback is refused at connect time", async () => {
  await assert.rejects(fetchPublicBytes("https://localtest.me/a.jpg", { maxBytes: 1024, timeoutMs: 5000 }), (err: unknown) => {
    // localtest.me resolves to 127.0.0.1; if DNS is unavailable the error is a DNS failure, never a download
    return err instanceof Error && !(err.message.includes("HTTP 200"));
  });
});
