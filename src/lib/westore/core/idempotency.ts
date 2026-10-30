import { createHash } from "node:crypto";

/**
 * The idempotency_key sent with the cabinet's submit_order. Westore accepts at most 32 characters
 * of [A-Za-z0-9_-]; a hex digest slice fits. The key is derived rather than random, so a retry of
 * the same shipment generation always repeats the same key, and Westore can refuse the duplicate
 * on its side too.
 *
 * It is built from Order.id (a uuid), never the order number: the local and droplet databases hand
 * out the same numbers, so "#151" names a different sale on each.
 */
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

export function idempotencyKeyFor(orderId: string, generation: number): string {
  if (!orderId) throw new Error("An idempotency key needs the order's id.");
  // generation counts closed/unlinked attempts + 1, so it starts at 1.
  if (!Number.isInteger(generation) || generation < 1) {
    throw new Error(`A shipment generation is a whole number from 1, not ${generation}.`);
  }
  return createHash("sha256").update(`${orderId}:${generation}`).digest("hex").slice(0, 32);
}
