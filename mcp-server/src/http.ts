import { config } from "dotenv";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Same reason as index.ts: the server modules read process.env at import time, so .env must be
// loaded before they are imported (dynamically, below). Values already set (systemd
// EnvironmentFile) win, because dotenv never overrides.
config({ path: new URL("../../.env", import.meta.url).pathname });

/**
 * The MCP over Streamable HTTP, as ONE warm process: what claude.ai, the phone and desktop apps
 * reach through Caddy (/mcp/<token>) and what replaces hostmcp.py's one-process-per-session
 * bridge.
 *
 * Why: hostmcp.py started two Node processes plus esbuild for every MCP session, compiled the
 * code, opened a Prisma pool and kept it all until a reap. On the 2 GB droplet that made new
 * sessions slow enough to time out ("TNLU's tools aren't enabled in this chat") and, with no
 * reaper, starved the box. Here the code is loaded once and every request is STATELESS: a fresh
 * McpServer + transport per POST (cheap: registrations only), no session ids, so there is no
 * session to lose, reap or 404. A chat still holding an old hostmcp session id just works.
 *
 * The URL contract is hostmcp.py's, unchanged, so the connector saved in claude.ai keeps working:
 *   - with a token (MCP_PUBLIC_TOKEN or --token): only /mcp/<token> (and /mcp/<token>/tnlu) route;
 *     anything else, including bare /mcp, is a 404. Compared in constant time.
 *   - without a token: /mcp, / and /mcp/tnlu route — loopback only (refuses to bind elsewhere).
 *   - GET /health and GET / answer a small status JSON; OAuth and /.well-known paths are 404
 *     (never 401: Claude must not start a login flow); a non-loopback Host header is 403
 *     (Caddy rewrites Host to the upstream; a hostile page rebinding DNS cannot).
 *   - the token never reaches a log line.
 */

const SERVER_NAME = "tnlu";
const MAX_BODY_BYTES = 8 * 1024 * 1024;
/** claude.ai gives a tool call 240 s; tools that can run long return "running" before ~200 s. */
export const REQUEST_TIMEOUT_MS = 245_000;
/**
 * Caddy keeps an idle upstream connection for up to 2 min and reuses it for the next tool call.
 * If Node closed it first, a POST Caddy wrote onto the closing socket would come back as a 502
 * (Go never replays a POST), so Node must outlast Caddy: 130 s > 120 s.
 */
export const KEEP_ALIVE_TIMEOUT_MS = 130_000;
/** Above the keep-alive, so the headers timer can never cut a kept-alive connection before it does. */
export const HEADERS_TIMEOUT_MS = 135_000;
const OAUTH_PATHS = new Set([
  "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-protected-resource",
  "/.well-known/openid-configuration",
  "/authorize",
  "/token",
  "/register",
]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

export type RouteResult = { kind: "mcp" } | { kind: "health" } | { kind: "oauth" } | { kind: "none" };

function sameSecret(candidate: string, token: string): boolean {
  const a = Buffer.from(candidate);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Which handler a path goes to (exported for tests). Mirrors hostmcp.py's _resolve_server. */
export function resolveRoute(method: string, rawPath: string, token: string | null): RouteResult {
  const path = rawPath.split("?")[0] ?? "/";
  if (method === "GET" && (path === "/health" || path === "/")) return { kind: "health" };
  if (OAUTH_PATHS.has(path) || path.startsWith("/.well-known/")) return { kind: "oauth" };
  const clean = path.replace(/\/+$/, "") || "/";
  if (token === null) {
    if (clean === "/mcp" || clean === "/" || clean === `/mcp/${SERVER_NAME}`) return { kind: "mcp" };
    return { kind: "none" };
  }
  if (!clean.startsWith("/mcp/")) return { kind: "none" };
  const [candidate = "", name = "", ...rest] = clean.slice("/mcp/".length).split("/");
  if (rest.length > 0 || !sameSecret(candidate, token)) return { kind: "none" };
  return name === "" || name === SERVER_NAME ? { kind: "mcp" } : { kind: "none" };
}

/** The Host header's hostname is loopback (exported for tests). */
export function isLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const host = hostHeader.startsWith("[") ? hostHeader.slice(1, hostHeader.indexOf("]")) : hostHeader.replace(/:\d+$/, "");
  return LOOPBACK_HOSTS.has(host.toLowerCase());
}

/** A path safe to log: the token replaced (exported for tests). */
export function redact(text: string, token: string | null): string {
  return token ? text.split(token).join("<token>") : text;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error("body too large"), { status: 413 });
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/** The server's timeouts (exported for tests): see KEEP_ALIVE_TIMEOUT_MS for why they are this long. */
export function applyTimeouts(server: Pick<Server, "requestTimeout" | "headersTimeout" | "keepAliveTimeout">): void {
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
}

/** What one request asked for, for the log line: "tools/call get_today" or "initialize". */
function describeRpc(body: unknown): string {
  const one = (m: unknown): string => {
    if (!m || typeof m !== "object") return "?";
    const msg = m as { method?: unknown; params?: { name?: unknown } };
    const method = typeof msg.method === "string" ? msg.method : "response";
    return method === "tools/call" && typeof msg.params?.name === "string" ? `${method} ${msg.params.name}` : method;
  };
  return Array.isArray(body) ? `batch[${body.map(one).join(",")}]` : one(body);
}

async function main() {
  const { values } = parseArgs({
    options: {
      host: { type: "string", default: process.env.MCP_HOST ?? "127.0.0.1" },
      port: { type: "string", default: process.env.MCP_PORT ?? "8765" },
      token: { type: "string" },
    },
  });
  const host = values.host!;
  const port = Number(values.port);
  const token = (values.token ?? process.env.MCP_PUBLIC_TOKEN ?? "").trim() || null;
  if (token === null && !LOOPBACK_HOSTS.has(host)) {
    throw new Error(`Refusing to listen on ${host} without a token: set MCP_PUBLIC_TOKEN or --token.`);
  }

  // Loaded once for the process: Prisma, the Meta client, the competitor/advisor code, sharp.
  const [{ createServer: createMcpServer }, { StreamableHTTPServerTransport }] = await Promise.all([
    import("./server.js"),
    import("@modelcontextprotocol/sdk/server/streamableHttp.js"),
  ]);
  // Fail fast at boot (not on the first chat) if the server can't even be built.
  const probe = createMcpServer();
  await probe.close();

  let inFlight = 0;
  const http = createHttpServer(async (req, res) => {
    const started = Date.now();
    const method = req.method ?? "GET";
    let rpc = "-";
    res.on("finish", () => {
      const path = redact(req.url ?? "/", token);
      console.info(`[mcp-http] ${method} ${path} ${rpc} -> ${res.statusCode} ${Date.now() - started}ms`);
    });

    if (!isLoopbackHost(req.headers.host)) return sendJson(res, 403, { error: "bad host" });
    if (method === "OPTIONS") {
      res.writeHead(204, { "Cache-Control": "no-store" });
      return res.end();
    }
    const route = resolveRoute(method, req.url ?? "/", token);
    if (route.kind === "health") return sendJson(res, 200, { status: "ok", auth: token ? "token" : "none", servers: [SERVER_NAME], mode: "stateless" });
    if (route.kind === "oauth") return sendJson(res, 404, { error: "no auth on this host" });
    if (route.kind === "none") return sendJson(res, 404, { error: "not found" });

    // Stateless: there is no standalone SSE stream to open and no session to end.
    if (method === "GET" || method === "DELETE") {
      res.writeHead(405, { Allow: "POST", "Content-Type": "application/json" });
      return res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null }));
    }
    if (method !== "POST") return sendJson(res, 405, { error: "method not allowed" });

    let body: unknown;
    try {
      const raw = await readBody(req);
      body = raw.length ? JSON.parse(raw.toString("utf8")) : undefined;
    } catch (err) {
      const status = (err as { status?: number }).status ?? 400;
      return sendJson(res, status, { error: status === 413 ? "body too large" : "invalid json" });
    }
    rpc = describeRpc(body);

    inFlight++;
    const server = createMcpServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      inFlight--;
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (err) {
      console.error(`[mcp-http] ${rpc} failed:`, err instanceof Error ? err.message : err);
      if (!res.headersSent) {
        sendJson(res, 500, { jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
      }
    }
  });
  applyTimeouts(http);

  http.listen(port, host, () => {
    // Never print the token: the path shape is enough to configure a client.
    console.info(`[mcp-http] TNLU MCP listening on http://${host}:${port}/mcp${token ? "/<token>" : ""} (stateless, ${token ? "token" : "no"} auth)`);
  });

  const shutdown = (signal: string) => {
    console.info(`[mcp-http] ${signal}: closing (in flight: ${inFlight})`);
    http.close(() => process.exit(0));
    // A tool call can run for minutes; don't hold a restart longer than this.
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

// Importable by tests (resolveRoute & co.) without starting a server.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
