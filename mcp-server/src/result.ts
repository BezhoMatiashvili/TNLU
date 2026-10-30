/**
 * Tool results as every Claude client receives them. Claude Code refuses a tool result over 25,000
 * tokens by default, and claude.ai has to fit the whole reply in the conversation — yet a long
 * Messenger chat or a 500-row list is several hundred thousand characters. So every result is kept
 * under MAX_RESULT_TOKENS: the biggest list is cut to what fits and the reply says so, with how to
 * ask for the rest. JSON is compact: indentation alone cost a quarter of the budget.
 */
export const MAX_RESULT_TOKENS = 20_000;

/**
 * Deliberately high: about 3.5 ASCII characters per token, and one token for every other
 * character — Georgian text tokenizes far worse than English.
 */
export function estimateTokens(text: string): number {
  let ascii = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) < 128) ascii += 1;
  return Math.ceil(ascii / 3.5) + (text.length - ascii);
}

const CUT_NOTE =
  "Cut to fit one reply — ask for fewer (limit/take), narrow the filter, or page (query_table: skip; " +
  "get_conversation: before).";

/** The leading items whose JSON fits in budget tokens (at least one, so a reply is never empty). */
function leadingThatFit(items: unknown[], budget: number): unknown[] {
  const kept: unknown[] = [];
  let used = 2;
  for (const item of items) {
    const cost = estimateTokens(JSON.stringify(item) ?? "null") + 1;
    if (kept.length > 0 && used + cost > budget) break;
    kept.push(item);
    used += cost;
  }
  return kept;
}

function fit(data: unknown): string {
  const whole = JSON.stringify(data) ?? "null";
  if (estimateTokens(whole) <= MAX_RESULT_TOKENS) return whole;

  if (Array.isArray(data)) {
    const items = leadingThatFit(data, MAX_RESULT_TOKENS - 200);
    const cut = JSON.stringify({ truncated: true, shown: items.length, total: data.length, note: CUT_NOTE, items });
    if (estimateTokens(cut) <= MAX_RESULT_TOKENS) return cut;
  } else if (data && typeof data === "object") {
    // Trim the object's biggest list, keeping every other field as it is.
    const record = data as Record<string, unknown>;
    let biggest: string | null = null;
    let biggestSize = 0;
    for (const [key, value] of Object.entries(record)) {
      if (!Array.isArray(value)) continue;
      const size = (JSON.stringify(value) ?? "").length;
      if (size > biggestSize) [biggest, biggestSize] = [key, size];
    }
    if (biggest) {
      const list = record[biggest] as unknown[];
      const rest = estimateTokens(JSON.stringify({ ...record, [biggest]: [] }));
      const items = leadingThatFit(list, MAX_RESULT_TOKENS - rest - 200);
      const cut = JSON.stringify({
        ...record,
        truncated: { field: biggest, shown: items.length, total: list.length, note: CUT_NOTE },
        [biggest]: items,
      });
      if (estimateTokens(cut) <= MAX_RESULT_TOKENS) return cut;
    }
  }

  // No list to shorten (or one huge item): cut the text itself, and say so.
  let end = Math.min(whole.length, MAX_RESULT_TOKENS * 3);
  while (end > 0 && estimateTokens(whole.slice(0, end)) > MAX_RESULT_TOKENS - 100) end = Math.floor(end * 0.9);
  return `${whole.slice(0, end)}\n… [cut: the full result is ${whole.length} characters. ${CUT_NOTE}]`;
}

export function textResult(data: unknown) {
  return { content: [{ type: "text" as const, text: fit(data) }] };
}

export function errorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return { content: [{ type: "text" as const, text: message }], isError: true };
}
