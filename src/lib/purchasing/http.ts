import { NextResponse } from "next/server";
import { z } from "zod";
import { PurchasingError } from "./errors";

/**
 * One error → response mapping for every /api/purchasing route, so the client forms
 * can rely on `{ error: string }` plus optional zod `issues` regardless of which
 * handler failed. Anything unrecognised is re-thrown and becomes a 500.
 */
export function jsonError(err: unknown): NextResponse {
  if (err instanceof PurchasingError) {
    return NextResponse.json({ error: err.message }, { status: err.status });
  }
  if (err instanceof z.ZodError) {
    return NextResponse.json({ error: z.prettifyError(err), issues: err.issues }, { status: 400 });
  }
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (code === "P2002") {
      return NextResponse.json({ error: "A product with that SKU already exists." }, { status: 409 });
    }
    if (code === "P2025") {
      return NextResponse.json({ error: "Not found." }, { status: 404 });
    }
  }
  throw err;
}

/** Parse or throw a ZodError (caught by jsonError). */
export function parseBody<T extends z.ZodType>(schema: T, body: unknown): z.output<T> {
  return schema.parse(body);
}
