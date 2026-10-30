#!/usr/bin/env python3
"""Host local stdio MCP servers over Streamable HTTP for Claude.

For local-only use (the default), no login, OAuth, token, or password is required:

    python3 hostmcp.py
    claude mcp add --transport http tnlu-ads http://127.0.0.1:8765/mcp

If bound off loopback (e.g. behind a reverse proxy), set MCP_PUBLIC_TOKEN (or --token) to a
long random value — every request must then include it as a URL path segment
(/mcp/<token>), or it 404s. No OAuth flow is ever offered either way.
"""

from __future__ import annotations

import argparse
import hmac
import json
import os
import shutil
import signal
import subprocess
import sys
import threading
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from queue import Empty, Queue
from typing import Any
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parent

# Add more stdio MCPs here. Each one is served at /mcp/<name>.
# The first entry is also served at /mcp so Claude can use a single URL.
SERVERS: dict[str, dict[str, Any]] = {
    "tnlu": {
        "command": str(ROOT / "node_modules" / ".bin" / "tsx"),
        "args": [str(ROOT / "mcp-server" / "src" / "index.ts")],
        "cwd": str(ROOT),
        "env": {},
    },
}

DEFAULT_SERVER = next(iter(SERVERS))
# claude.ai and Claude Desktop give up on a tool call after 240 s. Some tools legitimately take
# minutes (an ad-advisor turn, a competitor ad analysis), so a tool call may run until just
# before that; every other request keeps the short wait.
TOOL_CALL_TIMEOUT = 230.0
SESSION_HEADER = "Mcp-Session-Id"
PROTOCOL_HEADER = "Mcp-Protocol-Version"

# Set from --token/MCP_PUBLIC_TOKEN in main() before the server starts. None means the
# local-only, zero-auth behavior this file always had; any other value means every
# request must carry it as a URL path segment (see _resolve_server).
PUBLIC_TOKEN: str | None = None

# Never advertise OAuth. Claude treats these as "please log in".
_OAUTH_PATHS = {
    "/.well-known/oauth-authorization-server",
    "/.well-known/oauth-protected-resource",
    "/.well-known/openid-configuration",
    "/authorize",
    "/token",
    "/register",
}


class StdioBridge:
    """One stdio MCP child process, JSON-RPC over newline-delimited stdin/stdout."""

    def __init__(self, spec: dict[str, Any]) -> None:
        command = spec["command"]
        if not Path(command).exists() and shutil.which(command) is None:
            raise FileNotFoundError(
                f"MCP command not found: {command}. Run `npm install` first."
            )
        env = {**os.environ, **spec.get("env", {})}
        self.proc = subprocess.Popen(
            [command, *spec.get("args", [])],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            cwd=spec.get("cwd") or str(ROOT),
            env=env,
        )
        if self.proc.stdin is None or self.proc.stdout is None:
            raise RuntimeError("stdio pipes were not created")
        self._lock = threading.Lock()
        self._pending: dict[str, Queue] = {}
        self._alive = True
        threading.Thread(target=self._read_stdout, daemon=True).start()
        threading.Thread(target=self._read_stderr, daemon=True).start()

    def _read_stderr(self) -> None:
        assert self.proc.stderr is not None
        for raw in self.proc.stderr:
            sys.stderr.write(f"[mcp] {raw.decode('utf-8', errors='replace')}")
            sys.stderr.flush()

    def _read_stdout(self) -> None:
        assert self.proc.stdout is not None
        for raw in self.proc.stdout:
            line = raw.decode("utf-8", errors="replace").strip()
            if not line:
                continue
            try:
                message = json.loads(line)
            except json.JSONDecodeError:
                sys.stderr.write(f"[mcp] non-json stdout: {line}\n")
                continue
            msg_id = message.get("id")
            if msg_id is None:
                continue
            key = str(msg_id)
            with self._lock:
                waiter = self._pending.get(key)
            if waiter is not None:
                waiter.put(message)

    def exchange(self, message: dict[str, Any], timeout: float = 120.0) -> dict[str, Any] | None:
        if self.proc.poll() is not None:
            raise RuntimeError(f"MCP process exited with code {self.proc.returncode}")
        msg_id = message.get("id")
        waiter: Queue | None = None
        if msg_id is not None:
            waiter = Queue()
            with self._lock:
                self._pending[str(msg_id)] = waiter
        payload = json.dumps(message, separators=(",", ":")) + "\n"
        assert self.proc.stdin is not None
        with self._lock:
            self.proc.stdin.write(payload.encode("utf-8"))
            self.proc.stdin.flush()
        if waiter is None:
            return None
        try:
            return waiter.get(timeout=timeout)
        except Empty as exc:
            raise TimeoutError(f"Timed out waiting for MCP response id={msg_id}") from exc
        finally:
            with self._lock:
                self._pending.pop(str(msg_id), None)

    def close(self) -> None:
        if not self._alive:
            return
        self._alive = False
        try:
            self.proc.terminate()
            self.proc.wait(timeout=3)
        except Exception:
            self.proc.kill()


class SessionStore:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._sessions: dict[str, StdioBridge] = {}

    def get_or_create(self, server: str, session_id: str | None, is_initialize: bool) -> tuple[str, StdioBridge]:
        spec = SERVERS[server]
        with self._lock:
            if session_id and session_id in self._sessions and not is_initialize:
                return session_id, self._sessions[session_id]
            if session_id and session_id in self._sessions and is_initialize:
                self._sessions.pop(session_id).close()
            new_id = session_id or uuid.uuid4().hex
            bridge = StdioBridge(spec)
            self._sessions[new_id] = bridge
            return new_id, bridge

    def close(self, session_id: str) -> None:
        with self._lock:
            bridge = self._sessions.pop(session_id, None)
        if bridge is not None:
            bridge.close()

    def close_all(self) -> None:
        with self._lock:
            bridges = list(self._sessions.values())
            self._sessions.clear()
        for bridge in bridges:
            bridge.close()


SESSIONS = SessionStore()


def _resolve_server(path: str) -> str | None:
    clean = path.rstrip("/") or "/"
    if PUBLIC_TOKEN is None:
        if clean in {"/mcp", "/"}:
            return DEFAULT_SERVER
        prefix = "/mcp/"
        if clean.startswith(prefix):
            name = clean[len(prefix) :]
            if name in SERVERS:
                return name
        return None
    # Token configured: bare /mcp (and /) stop routing entirely — only a path
    # carrying the correct token does. Compared with hmac.compare_digest, not
    # ==, so a wrong guess can't be timed byte-by-byte.
    prefix = "/mcp/"
    if not clean.startswith(prefix):
        return None
    candidate, _, name = clean[len(prefix) :].partition("/")
    if not hmac.compare_digest(candidate, PUBLIC_TOKEN):
        return None
    if name == "":
        return DEFAULT_SERVER
    if name in SERVERS:
        return name
    return None


def _json_bytes(payload: Any) -> bytes:
    return json.dumps(payload, separators=(",", ":")).encode("utf-8")


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "hostmcp/1.0"

    def log_message(self, fmt: str, *args: Any) -> None:
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

    # Only 127.0.0.1/localhost/::1 are ever legitimate callers of this bridge (it
    # forwards straight to the project's stdio MCP tools with no auth). Checking
    # only CORS/Origin is not enough — a page on a hostile domain can rebind that
    # domain's DNS to 127.0.0.1 after the browser's same-origin checks pass, so the
    # Host header (which the browser sets from the URL, not from DNS) must be
    # validated too.
    _ALLOWED_HOSTS = {"127.0.0.1", "localhost", "::1"}

    def _valid_host(self) -> bool:
        host = self.headers.get("Host", "").rsplit(":", 1)[0].strip("[]").lower()
        return host in self._ALLOWED_HOSTS

    def _reject_bad_host(self) -> bool:
        if self._valid_host():
            return False
        self._send(403, b'{"error":"bad host"}', "application/json")
        return True

    def _cors(self) -> None:
        # No browser page has a legitimate reason to call this bridge, so it does
        # not reflect a wildcard/allowlisted Origin — only same-origin (non-CORS)
        # callers like Claude Code's own HTTP client get a usable response.
        self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
        self.send_header(
            "Access-Control-Allow-Headers",
            "Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Authorization",
        )
        self.send_header("Access-Control-Expose-Headers", SESSION_HEADER)
        self.send_header("Access-Control-Max-Age", "86400")

    def _send(self, status: int, body: bytes, content_type: str, session_id: str | None = None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if session_id:
            self.send_header(SESSION_HEADER, session_id)
        self._cors()
        self.end_headers()
        if body:
            self.wfile.write(body)

    def do_OPTIONS(self) -> None:  # noqa: N802
        if self._reject_bad_host():
            return
        self._send(204, b"", "text/plain")

    def do_GET(self) -> None:  # noqa: N802
        if self._reject_bad_host():
            return
        parsed = urlparse(self.path)
        if parsed.path in {"/health", "/"}:
            self._send(
                200,
                _json_bytes(
                    {
                        "status": "ok",
                        "auth": "token" if PUBLIC_TOKEN else "none",
                        "servers": list(SERVERS),
                    }
                ),
                "application/json",
            )
            return
        if parsed.path in _OAUTH_PATHS or parsed.path.startswith("/.well-known/"):
            # 404, not 401 — Claude must not start a login/password flow.
            self._send(404, b'{"error":"no auth on this host"}', "application/json")
            return
        if _resolve_server(parsed.path) is None:
            self._send(404, b'{"error":"not found"}', "application/json")
            return
        # Streamable HTTP GET opens an SSE stream. Claude Code does not need it
        # for tool calls; keep the session alive with an empty stream comment.
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "keep-alive")
        self._cors()
        self.end_headers()
        self.wfile.write(b": hostmcp ready\n\n")

    def do_DELETE(self) -> None:  # noqa: N802
        if self._reject_bad_host():
            return
        session_id = self.headers.get(SESSION_HEADER)
        if session_id:
            SESSIONS.close(session_id)
        self._send(204, b"", "text/plain")

    def do_POST(self) -> None:  # noqa: N802
        if self._reject_bad_host():
            return
        parsed = urlparse(self.path)
        if parsed.path in _OAUTH_PATHS or parsed.path.startswith("/.well-known/"):
            self._send(404, b'{"error":"no auth on this host"}', "application/json")
            return
        server = _resolve_server(parsed.path)
        if server is None:
            self._send(404, b'{"error":"not found"}', "application/json")
            return

        length = int(self.headers.get("Content-Length") or "0")
        raw = self.rfile.read(length) if length else b""
        try:
            message = json.loads(raw.decode("utf-8") or "{}")
        except json.JSONDecodeError:
            self._send(400, b'{"error":"invalid json"}', "application/json")
            return

        is_initialize = message.get("method") == "initialize"
        session_id = self.headers.get(SESSION_HEADER)
        timeout = TOOL_CALL_TIMEOUT if message.get("method") == "tools/call" else 120.0
        try:
            session_id, bridge = SESSIONS.get_or_create(server, session_id, is_initialize)
            reply = bridge.exchange(message, timeout=timeout)
        except Exception as exc:
            err = {
                "jsonrpc": "2.0",
                "id": message.get("id"),
                "error": {"code": -32000, "message": str(exc)},
            }
            self._send(200, _json_bytes(err), "application/json", session_id)
            return

        if reply is None:
            self._send(202, b"", "text/plain", session_id)
            return

        accept = self.headers.get("Accept", "")
        if "text/event-stream" in accept and "application/json" not in accept:
            sse = f"event: message\ndata: {json.dumps(reply, separators=(',', ':'))}\n\n"
            self._send(200, sse.encode("utf-8"), "text/event-stream", session_id)
            return
        self._send(200, _json_bytes(reply), "application/json", session_id)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Host local MCP servers over HTTP with no password.")
    parser.add_argument(
        "--host",
        default=os.environ.get("MCP_HOST", "127.0.0.1"),
        help="Bind address (default 127.0.0.1 — only this machine can connect)",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=int(os.environ.get("MCP_PORT", "8765")),
        help="Port (default 8765)",
    )
    parser.add_argument(
        "--token",
        default=os.environ.get("MCP_PUBLIC_TOKEN") or None,
        help=(
            "Require this value as a URL path segment (/mcp/<token>) before routing any "
            "request; wrong or missing token 404s. Required once --host is off loopback — "
            "generate one with `openssl rand -hex 32`. Leave unset for local-only use."
        ),
    )
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    global PUBLIC_TOKEN
    PUBLIC_TOKEN = args.token
    base = f"http://{args.host}:{args.port}"
    url = f"{base}/mcp/{PUBLIC_TOKEN}" if PUBLIC_TOKEN else f"{base}/mcp"

    for name, spec in SERVERS.items():
        command = spec["command"]
        if not Path(command).exists() and shutil.which(command) is None:
            raise SystemExit(
                f"MCP '{name}' command not found: {command}\nRun `npm install` first."
            )

    if args.host not in {"127.0.0.1", "localhost", "::1"} and not PUBLIC_TOKEN:
        print(
            "Warning: bound off localhost with no token configured. Anyone who can "
            "reach this host can call ads/stock write tools. Set MCP_PUBLIC_TOKEN or --token.\n",
            file=sys.stderr,
        )

    httpd = ThreadingHTTPServer((args.host, args.port), Handler)

    def _stop(*_args: Any) -> None:
        SESSIONS.close_all()
        threading.Thread(target=httpd.shutdown, daemon=True).start()

    signal.signal(signal.SIGINT, _stop)
    signal.signal(signal.SIGTERM, _stop)

    print(f"Hosting {', '.join(SERVERS)} at {url}", flush=True)
    if PUBLIC_TOKEN:
        print("Auth: token required in the URL path\n", flush=True)
    else:
        print("Auth: none — Claude will not ask for a password\n", flush=True)
    print("Add this to Claude Code (once, while the host is running):", flush=True)
    print(f"  claude mcp add --transport http tnlu-ads {url}\n", flush=True)
    print("Or put this in .mcp.json:", flush=True)
    print(f'  {{"mcpServers": {{"tnlu-ads": {{"type": "http", "url": "{url}"}}}}}}\n', flush=True)

    try:
        httpd.serve_forever()
    finally:
        SESSIONS.close_all()
        httpd.server_close()


if __name__ == "__main__":
    main()
