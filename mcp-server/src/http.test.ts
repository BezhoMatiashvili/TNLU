import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { applyTimeouts, isLoopbackHost, redact, resolveRoute } from "./http.js";

const TOKEN = "a".repeat(48);

test("with a token only /mcp/<token> routes to the MCP (hostmcp.py's contract)", () => {
  assert.deepEqual(resolveRoute("POST", `/mcp/${TOKEN}`, TOKEN), { kind: "mcp" });
  assert.deepEqual(resolveRoute("POST", `/mcp/${TOKEN}/`, TOKEN), { kind: "mcp" });
  assert.deepEqual(resolveRoute("POST", `/mcp/${TOKEN}/tnlu`, TOKEN), { kind: "mcp" });
  assert.deepEqual(resolveRoute("POST", `/mcp/${TOKEN}?x=1`, TOKEN), { kind: "mcp" });
  for (const path of ["/mcp", "/mcp/", "/", `/mcp/${"b".repeat(48)}`, `/mcp/${TOKEN}x`, `/mcp/${TOKEN.slice(1)}`, `/mcp/${TOKEN}/other`, `/mcp/${TOKEN}/tnlu/x`, `/x/${TOKEN}`]) {
    if (path === "/") continue; // POST / is not health and not MCP in token mode
    assert.deepEqual(resolveRoute("POST", path, TOKEN), { kind: "none" }, path);
  }
  assert.deepEqual(resolveRoute("POST", "/", TOKEN), { kind: "none" });
});

test("without a token /mcp, / and /mcp/tnlu route", () => {
  for (const path of ["/mcp", "/mcp/", "/mcp/tnlu"]) assert.deepEqual(resolveRoute("POST", path, null), { kind: "mcp" }, path);
  assert.deepEqual(resolveRoute("POST", "/", null), { kind: "mcp" });
  assert.deepEqual(resolveRoute("POST", "/mcp/other", null), { kind: "none" });
});

test("health, and OAuth discovery is always a 404 route", () => {
  assert.deepEqual(resolveRoute("GET", "/health", TOKEN), { kind: "health" });
  assert.deepEqual(resolveRoute("GET", "/", TOKEN), { kind: "health" });
  for (const path of ["/.well-known/oauth-authorization-server", "/.well-known/anything", "/authorize", "/token", "/register"]) {
    assert.deepEqual(resolveRoute("POST", path, TOKEN), { kind: "oauth" }, path);
    assert.deepEqual(resolveRoute("GET", path, null), { kind: "oauth" }, path);
  }
});

test("only loopback Host headers are accepted", () => {
  for (const h of ["127.0.0.1", "127.0.0.1:8765", "localhost", "LOCALHOST:80", "[::1]", "[::1]:8765"]) assert.ok(isLoopbackHost(h), h);
  for (const h of [undefined, "", "tnlu.duckdns.org", "167.172.97.91:8765", "evil.com:8765", "127.0.0.1.evil.com"]) assert.ok(!isLoopbackHost(h), String(h));
});

test("Node keeps an idle connection longer than Caddy's 2 min, and the headers timer longer still", () => {
  const server = createServer();
  applyTimeouts(server);
  assert.ok(server.keepAliveTimeout > 120_000, `keepAliveTimeout ${server.keepAliveTimeout}`);
  assert.ok(server.headersTimeout > server.keepAliveTimeout, `headersTimeout ${server.headersTimeout}`);
  assert.ok(server.requestTimeout >= server.headersTimeout, "a request may take at least as long as its headers");
  assert.ok(server.requestTimeout > 240_000, "longer than claude.ai's 240 s per tool call");
});

test("the token never survives into a log line", () => {
  assert.equal(redact(`/mcp/${TOKEN}/tnlu`, TOKEN), "/mcp/<token>/tnlu");
  assert.equal(redact("/health", TOKEN), "/health");
  assert.equal(redact(`/mcp/${TOKEN}`, null), `/mcp/${TOKEN}`);
});
