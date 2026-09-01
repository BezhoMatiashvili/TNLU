import { createHash, timingSafeEqual } from "node:crypto";

// crypto.timingSafeEqual throws on mismatched buffer lengths, which would
// itself leak the expected secret's length through a thrown-vs-not signal.
// Hashing both sides to a fixed-length digest first sidesteps that and keeps
// the comparison constant-time regardless of the input lengths.
export function safeCompare(a: string, b: string): boolean {
  const hashA = createHash("sha256").update(a).digest();
  const hashB = createHash("sha256").update(b).digest();
  return timingSafeEqual(hashA, hashB);
}
