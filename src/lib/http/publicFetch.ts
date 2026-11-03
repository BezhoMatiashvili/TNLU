import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import type { ClientRequest, IncomingMessage } from "node:http";
import { request, type RequestOptions } from "node:https";
import { isIP, type LookupFunction } from "node:net";

/**
 * Downloads from the public internet only, for URLs a model passes to a tool (an image for a
 * product photo or an ad). Those URLs can come from text the owner didn't write (a customer chat,
 * a competitor ad), so a plain fetch() would let a link (or a redirect behind it) reach this
 * server's own network: the app on 127.0.0.1:3000, the MCP bridge, the cloud metadata service.
 *
 * Guards: https only on port 443, no credentials in the URL; every address the hostname resolves
 * to must be public, checked inside the connection's own DNS lookup (so a DNS-rebinding answer
 * can't slip in between a check and the connect); redirects are followed by hand, at most 3, each
 * hop re-checked the same way; a byte cap, a socket idle timeout, and an overall deadline shared by
 * every hop and the whole body (a server trickling one byte at a time never trips the idle timer).
 */

export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeUrlError";
  }
}

function ipv4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
}

const IPV4_BLOCKED: [string, number][] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

function ipv4Blocked(ip: string): boolean {
  const value = ipv4ToInt(ip);
  return IPV4_BLOCKED.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (value & mask) === (ipv4ToInt(base) & mask);
  });
}

/** Expands an IPv6 address to its 8 hextets (handles "::" and a trailing dotted IPv4). */
function ipv6Hextets(ip: string): number[] | null {
  let text = ip.toLowerCase().split("%")[0] ?? "";
  const dotted = text.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const v4 = ipv4ToInt(dotted[1]!);
    text = text.slice(0, -dotted[1]!.length) + `${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }
  const [head, tail] = text.split("::");
  const parts = (s: string | undefined) => (s ? s.split(":").filter(Boolean) : []);
  const left = parts(head);
  const right = parts(tail);
  const missing = text.includes("::") ? 8 - left.length - right.length : 0;
  const all = [...left, ...Array(Math.max(0, missing)).fill("0"), ...right];
  if (all.length !== 8) return null;
  const nums = all.map((h) => parseInt(h, 16));
  return nums.some((n) => Number.isNaN(n) || n < 0 || n > 0xffff) ? null : nums;
}

/** True for every address a server-side download must never reach (exported for tests). */
export function isNonPublicAddress(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) return ipv4Blocked(ip);
  if (version !== 6) return true;
  const h = ipv6Hextets(ip);
  if (!h) return true;
  const embeddedV4 = () => `${h[6]! >> 8}.${h[6]! & 0xff}.${h[7]! >> 8}.${h[7]! & 0xff}`;
  if (h.every((x) => x === 0)) return true; // ::
  if (h.slice(0, 7).every((x) => x === 0) && h[7] === 1) return true; // ::1
  if (h.slice(0, 5).every((x) => x === 0) && h[5] === 0xffff) return ipv4Blocked(embeddedV4()); // ::ffff:a.b.c.d
  if (h[0] === 0x64 && h[1] === 0xff9b) return ipv4Blocked(embeddedV4()); // NAT64 64:ff9b::/96
  if ((h[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((h[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10 link local
  if ((h[0]! & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (h[0] === 0x2001 && h[1] === 0x0db8) return true; // documentation
  return false;
}

/** The URL's shape is acceptable before any network access (exported for tests). */
export function checkUrlShape(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UnsafeUrlError("That is not a valid link.");
  }
  if (url.protocol !== "https:") throw new UnsafeUrlError("Only https:// links can be downloaded.");
  if (url.username || url.password) throw new UnsafeUrlError("Links with a user name or password are not downloaded.");
  if (url.port && url.port !== "443") throw new UnsafeUrlError("Only links on the standard https port are downloaded.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && isNonPublicAddress(host)) throw new UnsafeUrlError("That link points at a private network address.");
  if (/^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i.test(host)) throw new UnsafeUrlError("That link points at a local host name.");
  return url;
}

/** DNS lookup for the connection itself: refuses any non-public answer. */
const publicOnlyLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, "", 0);
    const list = (Array.isArray(addresses) ? addresses : []) as LookupAddress[];
    if (list.length === 0 || list.some((a) => isNonPublicAddress(a.address))) {
      return callback(new UnsafeUrlError(`${hostname} resolves to a private network address; not downloaded.`), "", 0);
    }
    if ((options as { all?: boolean }).all) return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, list);
    callback(null, list[0]!.address, list[0]!.family);
  });
};

type Hop = { status: number; location: string | null; contentType: string | null; bytes: Buffer };

/** How one hop goes on the wire: https.request's shape, so a test can hand in plain http. */
export type SendRequest = (url: URL, options: RequestOptions, onResponse: (res: IncomingMessage) => void) => ClientRequest;

/** The only transport fetchPublicBytes uses: https, with the public-only DNS lookup on the connection. */
const guardedRequest: SendRequest = (url, options, onResponse) => request(url, { ...options, lookup: publicOnlyLookup }, onResponse);

/**
 * A server that sends nothing for this long is dead. It is only the socket's idle timer: a server
 * trickling a byte at a time resets it forever, which is what the overall deadline is for.
 */
const IDLE_TIMEOUT_MS = 15_000;

export type HopLimits = {
  maxBytes: number;
  /** Socket inactivity allowed between chunks. */
  idleMs: number;
  /** Epoch ms by which the whole download (every hop, every byte) must be done. */
  deadlineAt: number;
  /** The overall budget, for the error message. */
  totalMs: number;
};

/**
 * One GET, bounded by the shared deadline as well as the idle timer (exported for tests, which pass
 * plain http to a local server; fetchPublicBytes always uses the guarded https transport). Every way
 * it ends clears the deadline timer, and the first ending wins.
 */
export function getOnce(url: URL, limits: HopLimits, send: SendRequest = guardedRequest): Promise<Hop> {
  return new Promise((resolve, reject) => {
    let settled = false;
    // A holder, not a `let`: the deadline timer is set below, after the closures that clear it.
    const deadline: { timer?: ReturnType<typeof setTimeout> } = {};
    const settle = () => {
      if (settled) return false;
      settled = true;
      clearTimeout(deadline.timer);
      return true;
    };
    const fail = (err: Error) => {
      if (settle()) reject(err);
    };
    const done = (hop: Hop) => {
      if (settle()) resolve(hop);
    };
    const overdue = () => new Error(`The download did not finish within ${Math.round(limits.totalMs / 1000)} s.`);
    const remaining = limits.deadlineAt - Date.now();
    if (remaining <= 0) return fail(overdue());

    const req = send(url, { method: "GET", headers: { "User-Agent": "TNLU-dashboard/1.0", Accept: "image/*,*/*;q=0.5" } }, (res) => {
      const status = res.statusCode ?? 0;
      res.on("error", fail);
      if (status >= 300 && status < 400) {
        res.resume();
        return done({ status, location: res.headers.location ?? null, contentType: null, bytes: Buffer.alloc(0) });
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        if (settled) return;
        size += chunk.length;
        if (size > limits.maxBytes) {
          const err = new UnsafeUrlError(`The file is over ${Math.round(limits.maxBytes / 1024 / 1024)} MB.`);
          fail(err);
          req.destroy(err);
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () =>
        done({ status, location: null, contentType: (res.headers["content-type"] as string | undefined) ?? null, bytes: Buffer.concat(chunks) }),
      );
    });
    // Rejected here as well as by destroy(): settled however Node reports the destroyed request.
    deadline.timer = setTimeout(() => {
      const err = overdue();
      fail(err);
      req.destroy(err);
    }, remaining);
    req.setTimeout(limits.idleMs, () => {
      const err = new Error(`The download stalled: nothing arrived for ${Math.round(limits.idleMs / 1000)} s.`);
      fail(err);
      req.destroy(err);
    });
    req.on("error", fail);
    req.end();
  });
}

export type HopFetcher = (url: URL, limits: HopLimits) => Promise<Hop>;

/**
 * `timeoutMs` (default 30 s) is the OVERALL deadline: every redirect hop and the whole body share it.
 * `hop` is for tests only; production always fetches through getOnce's guarded transport.
 */
export async function fetchPublicBytes(
  rawUrl: string,
  opts: { maxBytes: number; timeoutMs?: number; maxRedirects?: number },
  hop: HopFetcher = getOnce,
): Promise<{ bytes: Buffer; contentType: string | null; finalUrl: string }> {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const maxRedirects = opts.maxRedirects ?? 3;
  const limits: HopLimits = {
    maxBytes: opts.maxBytes,
    idleMs: Math.min(IDLE_TIMEOUT_MS, timeoutMs),
    deadlineAt: Date.now() + timeoutMs,
    totalMs: timeoutMs,
  };
  let url = checkUrlShape(rawUrl);
  for (let hopNumber = 0; ; hopNumber++) {
    const res = await hop(url, limits);
    if (res.status >= 300 && res.status < 400) {
      if (!res.location) throw new Error(`The link redirected (HTTP ${res.status}) without saying where.`);
      if (hopNumber >= maxRedirects) throw new UnsafeUrlError("The link redirected too many times.");
      url = checkUrlShape(new URL(res.location, url).toString());
      continue;
    }
    if (res.status < 200 || res.status >= 300) throw new Error(`Could not download it (HTTP ${res.status}).`);
    return { bytes: res.bytes, contentType: res.contentType, finalUrl: url.toString() };
  }
}
