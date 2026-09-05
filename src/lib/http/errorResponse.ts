import { NextResponse } from "next/server";

/**
 * Last-resort catch for a route's typed-error checks: never hand an unexpected
 * error's message or stack trace to the client — log it server-side and return a
 * generic message instead. `next dev` (unlike `next start`) renders a full stack
 * trace for an uncaught exception, so this is the difference between a real
 * customer or an admin session seeing internals and seeing a plain error.
 */
export function unexpectedErrorResponse(context: string, err: unknown, fallbackMessage: string) {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`[${context}] unexpected error:`, message);
  return NextResponse.json({ error: fallbackMessage }, { status: 500 });
}
