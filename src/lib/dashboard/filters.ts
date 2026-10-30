/**
 * Which orders and chats are tests rather than customers. There is no isTest flag in the
 * schema, so three signals stand in for one:
 * - conversation ids the verify scripts create ("verify-bundle-…", "verify:race-…",
 *   "web:verify-…"). Never all of "web:*": real website customers use it too;
 * - restock_settings.excludeConversationIds, the owner's own test chats (exact ids);
 * - the exclude_order_ids AppSetting, for test orders with no chat behind them (owner
 *   test #148 — a chat-based filter can't see an order typed in by hand).
 *
 * A null conversationId is NOT a test: phone and walk-in orders have no thread, and a
 * plain NOT IN would silently drop exactly those (restock.ts:147 learned this already).
 * DB loading lives with the loaders; this file stays pure so it can be unit-tested.
 */

export const TEST_CONVERSATION_PREFIXES = ["verify-", "verify:", "web:verify-"] as const;

/** AppSetting listing orders to leave out of every figure. */
export const EXCLUDE_ORDER_IDS_SETTING_KEY = "exclude_order_ids";

/**
 * An entry of exclude_order_ids: an order NUMBER (148, "148" or "#148" — what the owner
 * sees) or an order id (the uuid). Both are accepted so the setting can't silently miss.
 */
export type ExcludedOrderRef = string | number;

/**
 * What the test predicate needs from an order. orderNumber is required (null only when truly
 * unknown) so a loader that forgets it fails to compile instead of letting excluded order
 * #148 count as revenue: number entries can only match a number.
 */
export type TestCandidate = { id: string; orderNumber: number | null; conversationId: string | null };
export type IsTest = (order: TestCandidate) => boolean;
export type IsTestConversation = (conversationId: string | null | undefined) => boolean;

export function hasTestPrefix(conversationId: string): boolean {
  return TEST_CONVERSATION_PREFIXES.some((prefix) => conversationId.startsWith(prefix));
}

/** For chats, messages and bot attempts — sections that have no order to pass in. */
export function makeIsTestConversation(excludedConversationIds: Iterable<string> = []): IsTestConversation {
  const excluded = new Set<string>();
  for (const id of excludedConversationIds) {
    const trimmed = typeof id === "string" ? id.trim() : "";
    if (trimmed) excluded.add(trimmed);
  }
  return (conversationId) => !!conversationId && (hasTestPrefix(conversationId) || excluded.has(conversationId));
}

const ORDER_NUMBER_RE = /^#?\s*(\d+)$/;

function refOf(entry: unknown): ExcludedOrderRef | null {
  if (typeof entry === "number") return Number.isSafeInteger(entry) && entry > 0 ? entry : null;
  if (typeof entry !== "string") return null;
  const text = entry.trim();
  if (!text) return null;
  const number = ORDER_NUMBER_RE.exec(text);
  return number ? Number(number[1]) : text;
}

/**
 * The exclude_order_ids setting, read tolerantly: an array of numbers/strings, a
 * comma-or-space separated string, or an object holding such an array under ids/orderIds/
 * orders. Anything unreadable is dropped rather than thrown — a malformed setting must not
 * take the dashboard down (it shows up instead as a test order still being counted).
 */
export function parseExcludedOrderIds(value: unknown): ExcludedOrderRef[] {
  let entries: unknown[] = [];
  if (Array.isArray(value)) entries = value;
  else if (typeof value === "string") entries = value.split(/[\s,;]+/);
  else if (typeof value === "number") entries = [value];
  else if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const inner = record.ids ?? record.orderIds ?? record.orders;
    return inner === undefined ? [] : parseExcludedOrderIds(inner);
  }
  const refs: ExcludedOrderRef[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const ref = refOf(entry);
    const key = `${typeof ref}:${ref}`;
    if (ref !== null && !seen.has(key)) {
      seen.add(key);
      refs.push(ref);
    }
  }
  return refs;
}

/**
 * What exclude_order_ids means while its row doesn't exist yet: owner test #148, the one known
 * test order since tracking began. Without this, a deploy that skips seeding the row would count
 * that test as a real sale. A row that exists — even an empty list — wins, so the owner can take
 * #148 back in by writing [].
 */
export const DEFAULT_EXCLUDED_ORDER_REFS: readonly ExcludedOrderRef[] = [148];

/** The setting's entries, or the default above when the AppSetting row is absent. */
export function excludedOrderRefsFromSetting(row: { value: unknown } | null | undefined): ExcludedOrderRef[] {
  return row ? parseExcludedOrderIds(row.value) : [...DEFAULT_EXCLUDED_ORDER_REFS];
}

/**
 * The order-level test predicate: an excluded order (by id or number), or an order whose
 * conversation is a test one. Use it through classifyOrder (outcome.ts).
 */
export function makeIsTest(
  excludedConversationIds: Iterable<string> = [],
  excludedOrderIds: Iterable<ExcludedOrderRef> = [],
): IsTest {
  const isTestConversation = makeIsTestConversation(excludedConversationIds);
  const ids = new Set<string>();
  const numbers = new Set<number>();
  for (const ref of parseExcludedOrderIds([...excludedOrderIds])) {
    if (typeof ref === "number") numbers.add(ref);
    else ids.add(ref);
  }
  return (order) =>
    ids.has(order.id) ||
    (order.orderNumber != null && numbers.has(order.orderNumber)) ||
    isTestConversation(order.conversationId);
}
