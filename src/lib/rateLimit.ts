import type { NextRequest } from "next/server";

// Caveat: this trusts X-Forwarded-For as-is, which only identifies the real
// caller when a trusted reverse proxy (Vercel, nginx, etc.) overwrites that
// header before the request reaches Next.js. If this app is ever exposed
// directly to the internet without such a proxy in front of it, a caller can
// set an arbitrary X-Forwarded-For value and get a fresh bucket per request.
export function clientIp(request: NextRequest): string {
  return request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
}

/**
 * In-memory sliding-window limiter — acceptable for this app's current
 * single-process deployment; would need a shared store (Redis) behind a
 * load balancer.
 */
export function createRateLimiter(windowMs: number, maxRequests: number) {
  const buckets = new Map<string, number[]>();

  return {
    isLimited(key: string): boolean {
      const now = Date.now();
      for (const [k, timestamps] of buckets) {
        if (timestamps.every((t) => now - t >= windowMs)) buckets.delete(k);
      }
      const timestamps = (buckets.get(key) ?? []).filter((t) => now - t < windowMs);
      timestamps.push(now);
      buckets.set(key, timestamps);
      return timestamps.length > maxRequests;
    },
  };
}
