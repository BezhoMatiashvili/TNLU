import { Client } from "pg";
import type { BroadcastLogRow } from "../src/lib/bot/broadcasts";

/**
 * Read-only replay of the owner rules over real history: what would the bot have done, in a past
 * window, had it seen every Page message the moment it was sent and applied the rules in
 * lib/bot/pageRows.ts and lib/bot/replyQueue.ts?
 *
 * It answers the three questions the release depends on:
 *   - is every burst the bot answered still answered (unless the owner had answered it first)?
 *   - which bursts would now be left to the owner, and how long after the customer did the owner write?
 *   - does any customer message that got an answer then get NONE now? Each such message is listed
 *     and has to be explained before the release.
 *
 * How it is safe to point at production:
 *   - one database session, put into read-only mode before anything else
 *     (SET default_transaction_read_only = on, then SHOW must say "on" or it stops), and every
 *     query runs inside a READ ONLY transaction (two: the chats' rows, then the audit rows) that
 *     is rolled back at its end;
 *   - it loads no .env and makes no network call (fetch is replaced with one that throws);
 *   - it runs only the pure decision functions (classifyPageRows, selectBurst and their helpers)
 *     on the rows it read, with a virtual clock. The app's own database client is never used;
 *   - it prints counts, conversation ids and timestamps. Never a message's text, never a name.
 *
 * Messages Claude sent through send_message are stored as `page_human` like the owner's own lines;
 * only their audit rows in write_action_log tell them apart (lib/bot/broadcasts.ts). The replay reads
 * those rows in the same read-only session and hands each chat's ids to classifyPageRows exactly as
 * the live claim does, so a broadcast is counted as a broadcast, never as the owner answering.
 *
 * What "then" means here: a burst is the set of customer messages one bot reply was recorded for
 * (bot_reply_attempt rows sharing a sentMessageId). The claim is replayed at the moment the first
 * of those rows was written, the pre-send check at the moment the bot's reply was stamped, each
 * with exactly the messages stamped up to that instant — which is what webhook echoes and the
 * thread read give the live bot.
 *
 * "The owner answered this message" is the live bot's one predicate, pageRows.ownerAnswersCustomer: the
 * owner's newest row (stamped by Graph in whole seconds, counted from the START of its second) must be
 * stamped after the latest instant the customer message can have arrived. The claim's walk, the list of
 * answered messages and the check before the send all use it, and so does this replay at the same three
 * places. It used to read a whole-second owner stamp as the END of its second, which silenced a customer
 * message that crossed the owner's line (CLAIM-1 of the review of 7 Nov): a replay that kept that reading
 * would report "left to the owner" for exactly the messages the bot now answers.
 *
 * What it cannot see: whether a turn booked or cancelled an order through its tools (such a turn
 * still sends). It is approximated by an order of that chat created or changed during the turn.
 *
 *   DATABASE_URL=postgresql://…read-only… npx tsx scripts/replay-owner-rules.ts --from 2026-10-24 --to 2026-11-07
 *
 * --from / --to are UTC days (to is exclusive). --max-list N caps the two informational lists
 * (default 200); the "no answer now" list is never capped.
 */

// ─── the pure replay ────────────────────────────────────────────────────────────────────────

export type ReplayMessage = {
  messageId: string;
  senderType: string;
  messageText: string | null;
  createdTime: Date;
};

export type ReplayAttempt = {
  replyingToMessageId: string;
  status: string;
  sentMessageId: string | null;
  createdAt: Date;
};

export type ReplayConversation = {
  conversationId: string;
  participantName: string | null;
  /** Every message of the chat in the loaded range, any order. */
  messages: ReplayMessage[];
  attempts: ReplayAttempt[];
  /** When an order of this chat was created or last changed. */
  orderTimes: Date[];
  /**
   * The ids of the messages Claude's send_message sent to this chat (audit rows, lib/bot/broadcasts.ts),
   * passed to the classification as the live claim passes them. Required: a chat replayed without
   * them reads every broadcast as the owner answering, which overstates "left to the owner".
   */
  broadcastMessageIds: ReadonlySet<string>;
};

type PageKind = "bot" | "notice" | "automation" | "owner" | "broadcast";
type Kinds = ReadonlyMap<string, PageKind>;

/** The app's own pure functions, handed in so this file imports nothing until main() has made the process safe. */
export type ReplayFns = {
  classifyPageRows(
    rows: readonly ReplayMessage[],
    opts: { participantName?: string | null; botMessageIds?: ReadonlySet<string>; broadcastMessageIds?: ReadonlySet<string> },
  ): Map<string, PageKind>;
  pageRowAnswers(row: ReplayMessage, kind: PageKind | undefined): boolean;
  pageStampMs(row: { createdTime: Date }): number;
  latestOwnerAnswer<T extends ReplayMessage>(rows: readonly T[], kinds: Kinds): T | null;
  /** pageRows.ts: whether an owner reply stamped `ownerStampMs` (epoch ms, as stored) answers this customer message. */
  ownerAnswersCustomer(ownerStampMs: number, customer: { createdTime: Date }): boolean;
  selectBurst(rows: ReplayMessage[], claimed: Set<string>, now: Date, lastClaimAt: number, opts: { kinds: Kinds; ownerRules: boolean }): ReplayMessage[];
  /** replyQueue.ts constants, so the replay reads the same slab the live claim does. */
  RECENT_WINDOW_MS: number;
  RESCUE_WINDOW_MS: number;
  CLAIM_SLAB_ROWS: number;
};

export type BurstOutcome =
  | "still_answered"
  /** Part of it is the owner's now (the owner wrote between its messages); the rest is still answered. */
  | "still_answered_smaller"
  | "left_to_owner_at_claim"
  | "left_to_owner_before_send"
  /** The owner wrote while the model was writing, but an order of this chat changed during the turn: it still sends. */
  | "still_sent_order_changed"
  | "no_answer";

export type BurstReport = {
  conversationId: string;
  outcome: BurstOutcome;
  messages: number;
  lastMessageAt: Date;
  claimedAt: Date;
  sentAt: Date;
  /**
   * For the owner outcomes: when the owner's row is stamped, and how long after the burst's last
   * message that is — the plain difference of the two stamps.
   */
  ownerAt?: Date;
  ownerDelayMs?: number;
};

export type LostMessage = {
  conversationId: string;
  messageAt: Date;
  claimedAt: Date;
  sentAt: Date;
  reason: string;
};

export type ConversationReport = {
  /** Page-side rows stamped inside the window, by kind. */
  pageRows: Record<PageKind, number>;
  bursts: BurstReport[];
  /** Customer messages the bot answered then, and neither the bot nor the owner would answer now. */
  lost: LostMessage[];
  /** Customer messages with text and no attempt row at all then. */
  neverAttempted: { total: number; ownerWroteWithin10Min: number; pageNeverWrote: number };
};

const ANSWERED = new Set(["sent", "sent_fallback"]);
const isBlank = (text: string | null) => !text || text.trim().length === 0;
/** How far back the pre-send check reads (lib/bot/threadRefresh.ts findOwnerAnswer). */
const PRE_SEND_LOOKBACK_MS = 15 * 60_000;
const PRE_SEND_ROWS = 60;

export function replayConversation(conversation: ReplayConversation, window: { from: Date; to: Date }, fns: ReplayFns): ConversationReport {
  const { participantName, broadcastMessageIds } = conversation;
  const rows = [...conversation.messages].sort(
    (a, b) => a.createdTime.getTime() - b.createdTime.getTime() || (a.messageId < b.messageId ? -1 : 1),
  );
  const byId = new Map(rows.map((row) => [row.messageId, row]));
  const botMessageIds = new Set(conversation.attempts.flatMap((attempt) => (attempt.sentMessageId ? [attempt.sentMessageId] : [])));
  // The same three inputs the live claim, the history and the pre-send check give classifyPageRows.
  const classify = (slab: readonly ReplayMessage[]) => fns.classifyPageRows(slab, { participantName, botMessageIds, broadcastMessageIds });
  const inWindow = (at: Date) => at.getTime() >= window.from.getTime() && at.getTime() < window.to.getTime();
  /** When a row would have been in the database had Page messages arrived as they were sent. */
  const seenAt = (row: ReplayMessage) => (row.senderType === "page_human" ? fns.pageStampMs(row) : row.createdTime.getTime());
  const newestFirst = (slab: ReplayMessage[]) => [...slab].reverse();

  const report: ConversationReport = {
    pageRows: { bot: 0, notice: 0, automation: 0, owner: 0, broadcast: 0 },
    bursts: [],
    lost: [],
    neverAttempted: { total: 0, ownerWroteWithin10Min: 0, pageNeverWrote: 0 },
  };

  const allKinds = classify(rows);
  for (const row of rows) {
    if (row.senderType === "customer" || !inWindow(row.createdTime)) continue;
    report.pageRows[allKinds.get(row.messageId) ?? "owner"] += 1;
  }

  // The bursts the bot answered then: attempt rows that share one sent message.
  const bursts = new Map<string, ReplayAttempt[]>();
  for (const attempt of conversation.attempts) {
    if (!ANSWERED.has(attempt.status) || !attempt.sentMessageId) continue;
    const group = bursts.get(attempt.sentMessageId) ?? [];
    group.push(attempt);
    bursts.set(attempt.sentMessageId, group);
  }

  for (const [sentMessageId, group] of bursts) {
    const burstRows = group.flatMap((attempt) => {
      const row = byId.get(attempt.replyingToMessageId);
      return row && row.senderType === "customer" && !isBlank(row.messageText) ? [row] : [];
    });
    if (burstRows.length === 0) continue;
    const burstIds = new Set(burstRows.map((row) => row.messageId));
    const lastAt = Math.max(...burstRows.map((row) => row.createdTime.getTime()));
    const firstAt = Math.min(...burstRows.map((row) => row.createdTime.getTime()));
    if (!inWindow(new Date(lastAt))) continue;
    const claimAt = Math.min(...group.map((attempt) => attempt.createdAt.getTime()));
    const sendAt = byId.get(sentMessageId)?.createdTime.getTime() ?? claimAt + 10_000;
    const base = {
      conversationId: conversation.conversationId,
      messages: burstRows.length,
      lastMessageAt: new Date(lastAt),
      claimedAt: new Date(claimAt),
      sentAt: new Date(sendAt),
    };

    // ── the claim, replayed at the moment it happened ──
    const atClaim = rows.filter((row) => seenAt(row) <= claimAt && row.createdTime.getTime() >= claimAt - fns.RECENT_WINDOW_MS);
    const slab = newestFirst(atClaim).slice(0, fns.CLAIM_SLAB_ROWS);
    const slabIds = new Set(slab.map((row) => row.messageId));
    const earlier = conversation.attempts.filter(
      (attempt) => attempt.createdAt.getTime() < claimAt && !burstIds.has(attempt.replyingToMessageId) && slabIds.has(attempt.replyingToMessageId),
    );
    const claimed = new Set(earlier.map((attempt) => attempt.replyingToMessageId));
    const lastClaimAt = Math.max(0, ...earlier.map((attempt) => attempt.createdAt.getTime()));
    const kinds = classify(slab);
    const selected = new Set(fns.selectBurst(slab, claimed, new Date(claimAt), lastClaimAt, { kinds, ownerRules: true }).map((row) => row.messageId));
    const ownerAtClaim = fns.latestOwnerAnswer(slab, kinds);
    // The live predicate, not a reading of this script's own: the owner's raw stamp against the message's latest possible instant.
    const answeredByOwner = (row: ReplayMessage) => ownerAtClaim !== null && fns.ownerAnswersCustomer(ownerAtClaim.createdTime.getTime(), row);

    const stillClaimed = burstRows.filter((row) => selected.has(row.messageId));
    const ownerCovered = burstRows.filter((row) => !selected.has(row.messageId) && answeredByOwner(row));
    const dropped = burstRows.filter((row) => !selected.has(row.messageId) && !answeredByOwner(row));

    for (const row of dropped) {
      const at = row.createdTime.getTime();
      const pageRowAfter = slab.some((other) => other.senderType === "page_human" && other.createdTime.getTime() >= at);
      const reason = !slabIds.has(row.messageId)
        ? `outside the ${fns.CLAIM_SLAB_ROWS} newest rows the claim reads`
        : pageRowAfter && claimAt - at > fns.RESCUE_WINDOW_MS
          ? `claimed ${Math.round((claimAt - at) / 60_000)} min after it was sent, with a Page row after it: older than 10 min behind a Page row is not revived`
          : "not selected by the new walk for another reason (a claimed neighbour, the size bounds, the bot-reply rescue rule)";
      report.lost.push({ conversationId: conversation.conversationId, messageAt: row.createdTime, claimedAt: new Date(claimAt), sentAt: new Date(sendAt), reason });
    }

    if (stillClaimed.length === 0) {
      if (ownerCovered.length > 0 && ownerAtClaim) {
        report.bursts.push({
          ...base,
          outcome: "left_to_owner_at_claim",
          ownerAt: ownerAtClaim.createdTime,
          ownerDelayMs: ownerAtClaim.createdTime.getTime() - lastAt,
        });
      } else {
        report.bursts.push({ ...base, outcome: "no_answer" });
      }
      continue;
    }

    // ── the check before the send, replayed at the moment the reply was stamped ──
    const atSend = rows.filter(
      (row) => row.messageId !== sentMessageId && seenAt(row) <= sendAt && row.createdTime.getTime() >= firstAt - PRE_SEND_LOOKBACK_MS,
    );
    const sendSlab = newestFirst(atSend).slice(0, PRE_SEND_ROWS);
    const ownerAtSend = fns.latestOwnerAnswer(sendSlab, classify(sendSlab));
    const lastClaimedAt = Math.max(...stillClaimed.map((row) => row.createdTime.getTime()));
    // threadRefresh.ts findOwnerAnswer: the owner's newest row against the burst's last message.
    if (ownerAtSend && fns.ownerAnswersCustomer(ownerAtSend.createdTime.getTime(), { createdTime: new Date(lastClaimedAt) })) {
      const orderChanged = conversation.orderTimes.some((at) => at.getTime() >= claimAt && at.getTime() <= sendAt + 2_000);
      report.bursts.push({
        ...base,
        outcome: orderChanged ? "still_sent_order_changed" : "left_to_owner_before_send",
        ownerAt: ownerAtSend.createdTime,
        ownerDelayMs: ownerAtSend.createdTime.getTime() - lastClaimedAt,
      });
      continue;
    }
    report.bursts.push({ ...base, outcome: ownerCovered.length > 0 ? "still_answered_smaller" : "still_answered" });
  }

  // Customer messages with no attempt row at all then: counts only.
  const attempted = new Set(conversation.attempts.map((attempt) => attempt.replyingToMessageId));
  for (const row of rows) {
    if (row.senderType !== "customer" || isBlank(row.messageText) || !inWindow(row.createdTime) || attempted.has(row.messageId)) continue;
    report.neverAttempted.total += 1;
    const at = row.createdTime.getTime();
    const after = rows.filter((other) => other.senderType !== "customer" && fns.pageStampMs(other) >= at);
    if (after.length === 0) report.neverAttempted.pageNeverWrote += 1;
    // "Would be recorded as owner_answered" is the live predicate too: a row in the message's own second does not answer it.
    if (
      after.some(
        (other) =>
          fns.pageRowAnswers(other, allKinds.get(other.messageId)) &&
          fns.ownerAnswersCustomer(other.createdTime.getTime(), row) &&
          other.createdTime.getTime() - at <= fns.RESCUE_WINDOW_MS,
      )
    ) {
      report.neverAttempted.ownerWroteWithin10Min += 1;
    }
  }
  return report;
}

// ─── printing ───────────────────────────────────────────────────────────────────────────────

const stamp = (at: Date) => at.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, "Z");
const seconds = (ms: number) => `${(ms / 1000).toFixed(ms % 1000 === 0 ? 0 : 1)} s`;

function quantile(sorted: number[], share: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))];
}

export function printReport(reports: ConversationReport[], maxList: number, out: (line: string) => void = console.log): void {
  const pageRows: Record<PageKind, number> = { bot: 0, notice: 0, automation: 0, owner: 0, broadcast: 0 };
  const bursts = reports.flatMap((report) => report.bursts);
  const lost = reports.flatMap((report) => report.lost);
  const never = { total: 0, ownerWroteWithin10Min: 0, pageNeverWrote: 0 };
  for (const report of reports) {
    // `?? 0`: a report built before the broadcast kind existed has no count for it.
    for (const kind of Object.keys(pageRows) as PageKind[]) pageRows[kind] += report.pageRows[kind] ?? 0;
    never.total += report.neverAttempted.total;
    never.ownerWroteWithin10Min += report.neverAttempted.ownerWroteWithin10Min;
    never.pageNeverWrote += report.neverAttempted.pageNeverWrote;
  }
  const count = (outcome: BurstOutcome) => bursts.filter((burst) => burst.outcome === outcome).length;

  out("\nPage rows in the window, by kind");
  for (const kind of ["bot", "owner", "automation", "notice", "broadcast"] as PageKind[]) out(`  ${kind.padEnd(11)} ${pageRows[kind]}`);

  out(`\nBursts the bot answered in the window: ${bursts.length}`);
  out(`  would still be answered                              ${count("still_answered")}`);
  out(`  still answered, with the owner's part left out       ${count("still_answered_smaller")}`);
  out(`  still sent: an order of the chat changed in the turn ${count("still_sent_order_changed")}`);
  out(`  would now be left to the owner, at the claim         ${count("left_to_owner_at_claim")}`);
  out(`  would now be left to the owner, before the send      ${count("left_to_owner_before_send")}`);
  out(`  would get no answer from anyone                      ${count("no_answer")}`);

  const toOwner = bursts.filter((burst) => burst.outcome === "left_to_owner_at_claim" || burst.outcome === "left_to_owner_before_send");
  const delays = toOwner.map((burst) => burst.ownerDelayMs ?? 0).sort((a, b) => a - b);
  if (delays.length > 0) {
    out(
      `\nLeft to the owner: how long after the customer's last message the owner's row is stamped — ` +
        `p10 ${seconds(quantile(delays, 0.1))}, p50 ${seconds(quantile(delays, 0.5))}, p90 ${seconds(quantile(delays, 0.9))}, max ${seconds(delays[delays.length - 1])}`,
    );
    out("  conversation | customer's last message | owner's row | delay | the bot's reply then | where");
    for (const burst of toOwner.slice(0, maxList)) {
      out(
        `  ${burst.conversationId} | ${stamp(burst.lastMessageAt)} | ${burst.ownerAt ? stamp(burst.ownerAt) : "?"} | ${seconds(burst.ownerDelayMs ?? 0)} | ` +
          `${stamp(burst.sentAt)} | ${burst.outcome === "left_to_owner_at_claim" ? "at the claim" : "before the send"}`,
      );
    }
    if (toOwner.length > maxList) out(`  … and ${toOwner.length - maxList} more (raise --max-list)`);
  }

  const orderTurns = bursts.filter((burst) => burst.outcome === "still_sent_order_changed");
  if (orderTurns.length > 0) {
    out("\nOwner wrote during the turn, but the turn changed an order (still sends):");
    for (const burst of orderTurns.slice(0, maxList)) {
      out(`  ${burst.conversationId} | ${stamp(burst.lastMessageAt)} | owner ${burst.ownerAt ? stamp(burst.ownerAt) : "?"} | bot ${stamp(burst.sentAt)}`);
    }
  }

  out(`\nCustomer messages the bot answered then that NOBODY would answer now: ${lost.length}`);
  if (lost.length > 0) {
    out("  Each one has to be explained before the release.");
    out("  conversation | message | claimed then | answered then | why the new rules pass it over");
    for (const message of lost) {
      out(`  ${message.conversationId} | ${stamp(message.messageAt)} | ${stamp(message.claimedAt)} | ${stamp(message.sentAt)} | ${message.reason}`);
    }
  }

  out(`\nCustomer messages with text and no attempt row then: ${never.total}`);
  out(`  the owner typed a reply within 10 minutes (would be recorded as owner_answered) ${never.ownerWroteWithin10Min}`);
  out(`  the Page never wrote anything after them                                        ${never.pageNeverWrote}`);
}

// ─── the database side ──────────────────────────────────────────────────────────────────────

function flag(name: string): string | null {
  const args = process.argv.slice(2);
  const inline = args.find((arg) => arg.startsWith(`--${name}=`));
  if (inline) return inline.slice(name.length + 3);
  const at = args.indexOf(`--${name}`);
  return at >= 0 && args[at + 1] && !args[at + 1].startsWith("--") ? args[at + 1] : null;
}

function utcDay(value: string | null, name: string): Date {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error(`--${name} must be a UTC day, YYYY-MM-DD`);
  const day = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(day.getTime())) throw new Error(`--${name} is not a real day: ${value}`);
  return day;
}

/** "YYYY-MM-DD HH:MM:SS" in UTC: the columns are timestamps without time zone holding UTC. */
const naiveUtc = (at: Date) => at.toISOString().slice(0, 19).replace("T", " ");
const DAY_MS = 86_400_000;

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is not set (this script loads no .env on purpose)");
  const from = utcDay(flag("from"), "from");
  const to = utcDay(flag("to"), "to");
  if (to.getTime() <= from.getTime()) throw new Error("--to must be after --from");
  const maxList = Number(flag("max-list") ?? 200);
  if (!Number.isInteger(maxList) || maxList < 0) throw new Error("--max-list must be a whole number");

  // No network from here on, whatever gets imported below.
  globalThis.fetch = (() => {
    throw new Error("this script makes no network calls");
  }) as typeof fetch;

  const target = new URL(databaseUrl);
  console.log(`database: ${target.host}${target.pathname} (read-only session)   window: ${naiveUtc(from)} → ${naiveUtc(to)} UTC`);

  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query("SET default_transaction_read_only = on");
    const shown = await client.query<{ default_transaction_read_only: string }>("SHOW default_transaction_read_only");
    if (shown.rows[0]?.default_transaction_read_only !== "on") {
      throw new Error("the session did not go read-only (SHOW default_transaction_read_only is not 'on'); nothing was read");
    }
    await client.query("SET statement_timeout = '120s'");
    await client.query("BEGIN TRANSACTION READ ONLY");

    // A day either side: a burst's context (the rows before it, the reply after it) may sit outside the window.
    const lower = naiveUtc(new Date(from.getTime() - DAY_MS));
    const upper = naiveUtc(new Date(to.getTime() + DAY_MS));

    // Epoch milliseconds computed in SQL: the columns hold UTC without a zone, and the driver
    // would otherwise read them in this machine's zone (four hours off in Tbilisi).
    const messages = await client.query<{ messageId: string; conversationId: string; senderType: string; messageText: string | null; ms: string }>(
      `SELECT m."messageId", m."conversationId", m."senderType", m."messageText",
              (extract(epoch FROM m."createdTime") * 1000)::bigint AS ms
       FROM message m
       JOIN conversation c ON c."conversationId" = m."conversationId"
       WHERE c.platform <> 'website' AND m."createdTime" >= $1::timestamp AND m."createdTime" < $2::timestamp`,
      [lower, upper],
    );
    const attempts = await client.query<{ replyingToMessageId: string; conversationId: string | null; status: string; sentMessageId: string | null; ms: string }>(
      `SELECT a."replyingToMessageId", a."conversationId", a.status, a."sentMessageId",
              (extract(epoch FROM a."createdAt") * 1000)::bigint AS ms
       FROM bot_reply_attempt a
       WHERE a.channel = 'messenger' AND a."createdAt" >= $1::timestamp AND a."createdAt" < $2::timestamp`,
      [lower, upper],
    );
    const conversations = await client.query<{ conversationId: string; participantName: string | null }>(
      `SELECT c."conversationId", c."participantName" FROM conversation c WHERE c.platform <> 'website'`,
    );
    const orders = await client.query<{ conversationId: string | null; created: string; updated: string }>(
      `SELECT o."conversationId", (extract(epoch FROM o."createdAt") * 1000)::bigint AS created,
              (extract(epoch FROM o."updatedAt") * 1000)::bigint AS updated
       FROM customer_order o
       WHERE o."conversationId" IS NOT NULL AND o."updatedAt" >= $1::timestamp AND o."createdAt" < $2::timestamp`,
      [lower, upper],
    );
    await client.query("ROLLBACK");

    const { classifyPageRows, pageRowAnswers, pageStampMs, latestOwnerAnswer, ownerAnswersCustomer } = await import("../src/lib/bot/pageRows");
    const { selectBurst, RECENT_WINDOW_MS, RESCUE_WINDOW_MS, MAX_BURST_MESSAGES } = await import("../src/lib/bot/replyQueue");
    const { BROADCAST_ACTION_TYPE, BROADCAST_LOG_SKEW_MS, broadcastIdsFrom } = await import("../src/lib/bot/broadcasts");
    const fns: ReplayFns = {
      classifyPageRows,
      pageRowAnswers,
      pageStampMs,
      latestOwnerAnswer,
      ownerAnswersCustomer,
      selectBurst,
      RECENT_WINDOW_MS,
      RESCUE_WINDOW_MS,
      CLAIM_SLAB_ROWS: MAX_BURST_MESSAGES + 10,
    };

    // The messages Claude's send_message sent, from the audit row each delivered one leaves. The same
    // session, read-only like everything above; and only the fields lib/bot/broadcasts.ts reads, since
    // the payload also holds the text that was sent, which this script never needs. The window is the
    // rows' own, widened by the loader's margin: a row is stamped after the send, Meta's stamp can run ahead.
    await client.query("BEGIN TRANSACTION READ ONLY");
    const broadcastLog = await client.query<{ targetId: string; conversationId: unknown; messageId: unknown }>(
      `SELECT l."targetId",
              l."requestedPayload" -> 'conversationId' AS "conversationId",
              l."metaResponse" -> 'messageId' AS "messageId"
       FROM write_action_log l
       WHERE l."actionType" = $1 AND l.status = 'success'
         AND l."performedAt" >= $2::timestamp AND l."performedAt" < $3::timestamp`,
      [
        BROADCAST_ACTION_TYPE,
        naiveUtc(new Date(from.getTime() - DAY_MS - BROADCAST_LOG_SKEW_MS)),
        naiveUtc(new Date(to.getTime() + DAY_MS + BROADCAST_LOG_SKEW_MS)),
      ],
    );
    await client.query("ROLLBACK");
    // Per chat, as the live lookup does: the row's targetId ends in ":<conversationId>" and its payload names the same chat.
    const logByConversation = new Map<string, BroadcastLogRow[]>();
    for (const row of broadcastLog.rows) {
      const { conversationId } = row;
      if (typeof conversationId !== "string" || !row.targetId.endsWith(`:${conversationId}`)) continue;
      const group = logByConversation.get(conversationId) ?? [];
      group.push({ requestedPayload: { conversationId }, metaResponse: { messageId: row.messageId } });
      logByConversation.set(conversationId, group);
    }

    const byConversation = new Map<string, ReplayConversation>();
    for (const row of conversations.rows) {
      byConversation.set(row.conversationId, {
        conversationId: row.conversationId,
        participantName: row.participantName,
        messages: [],
        attempts: [],
        orderTimes: [],
        // The app's own extraction: the same ids the claim reads for this chat, whatever else the log holds.
        broadcastMessageIds: broadcastIdsFrom(logByConversation.get(row.conversationId) ?? [], row.conversationId),
      });
    }
    for (const row of messages.rows) {
      byConversation.get(row.conversationId)?.messages.push({
        messageId: row.messageId,
        senderType: row.senderType,
        messageText: row.messageText,
        createdTime: new Date(Number(row.ms)),
      });
    }
    // An attempt row's own conversationId can be missing on old rows: the message it answers says where it belongs.
    const conversationOfMessage = new Map(messages.rows.map((row) => [row.messageId, row.conversationId]));
    for (const row of attempts.rows) {
      const conversationId = row.conversationId ?? conversationOfMessage.get(row.replyingToMessageId);
      if (!conversationId) continue;
      byConversation.get(conversationId)?.attempts.push({
        replyingToMessageId: row.replyingToMessageId,
        status: row.status,
        sentMessageId: row.sentMessageId,
        createdAt: new Date(Number(row.ms)),
      });
    }
    for (const row of orders.rows) {
      if (!row.conversationId) continue;
      byConversation.get(row.conversationId)?.orderTimes.push(new Date(Number(row.created)), new Date(Number(row.updated)));
    }

    const active = [...byConversation.values()].filter((conversation) => conversation.messages.length > 0);
    console.log(
      `read: ${messages.rows.length} messages in ${active.length} chats, ${attempts.rows.length} messenger attempts, ${orders.rows.length} orders, ` +
        `${broadcastLog.rows.length} audit rows of messages Claude sent`,
    );
    printReport(active.map((conversation) => replayConversation(conversation, { from, to }, fns)), maxList);
  } finally {
    await client.end();
  }
}

// REPLAY_OWNER_RULES_IMPORT_ONLY=1 lets a test harness import replayConversation without a run.
if (process.env.REPLAY_OWNER_RULES_IMPORT_ONLY !== "1") {
  main().then(
    // The app modules imported for their pure functions leave nothing running, but say so explicitly.
    () => process.exit(0),
    (err) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    },
  );
}
