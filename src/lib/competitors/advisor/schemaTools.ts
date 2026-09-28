import { z } from "zod";

/**
 * Anthropic's strict structured output compiles the JSON schema into a grammar and rejects big ones
 * ("The compiled grammar is too large") — bounded arrays (maxItems) are unrolled into it. The writer
 * therefore gets an UNBOUNDED copy of a taxonomy schema (same fields, types, enums, descriptions), and
 * code applies the caps afterwards with clampArrays(). Supports the constructs the taxonomy's writer
 * schemas use: objects, arrays, nullables, and leaves (strings, numbers, booleans, enums).
 */

type Any = z.ZodType;

function describe<T extends Any>(target: T, source: Any): T {
  return source.description ? (target.describe(source.description) as T) : target;
}

export function unbounded<T extends Any>(schema: T): z.ZodType<z.infer<T>> {
  return strip(schema) as z.ZodType<z.infer<T>>;
}

function strip(schema: Any): Any {
  if (schema instanceof z.ZodNullable) return describe(strip(schema.unwrap() as Any).nullable(), schema);
  if (schema instanceof z.ZodArray) return describe(z.array(strip(schema.element as Any)), schema);
  if (schema instanceof z.ZodObject) {
    const shape = Object.fromEntries(Object.entries(schema.shape as Record<string, Any>).map(([k, v]) => [k, strip(v)]));
    return describe(z.object(shape), schema);
  }
  return schema;
}

function maxOf(schema: z.ZodArray): number | null {
  const bag = (schema as unknown as { _zod?: { bag?: { maximum?: number } } })._zod?.bag;
  return typeof bag?.maximum === "number" ? bag.maximum : null;
}

/** Slices every array in `value` to the `.max()` its (bounded) schema declares. */
export function clampArrays<T>(value: T, schema: Any): T {
  return clamp(value, schema) as T;
}

function clamp(value: unknown, schema: Any): unknown {
  if (value === null || value === undefined) return value;
  if (schema instanceof z.ZodNullable) return clamp(value, schema.unwrap() as Any);
  if (schema instanceof z.ZodArray && Array.isArray(value)) {
    const max = maxOf(schema);
    const list = max === null ? value : value.slice(0, max);
    return list.map((v) => clamp(v, schema.element as Any));
  }
  if (schema instanceof z.ZodObject && typeof value === "object") {
    const shape = schema.shape as Record<string, Any>;
    const out: Record<string, unknown> = { ...(value as Record<string, unknown>) };
    for (const [k, s] of Object.entries(shape)) if (k in out) out[k] = clamp(out[k], s);
    return out;
  }
  return value;
}
