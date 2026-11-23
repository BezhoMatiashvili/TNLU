import { cache } from "react";
import type { ShareSegment } from "@/components/charts/share-bar";
import { formatCount } from "./format";
import { BOT_COVERAGE_KEYS, HOME_LABELS, type BotCoverageKey } from "./labels";
import { loadExclusions } from "./orders";
import type { PeriodKey, ResolvedPeriod } from "./period";

/**
 * How the bot did with customers' Messenger messages, from bot_reply_attempt — one row per
 * customer message (a coalesced burst writes N rows with one status), joined on the message id.
 *
 * Messenger only: the website widget writes no attempt rows, so including it would read as
 * "no reply" for every website message. Test chats are excluded. "Stuck" is a pending attempt
 * older than the reply lease (120 s, lib/bot/replyQueue.ts) — in flight would be younger.
 *
 * First-response time is deliberately absent: Meta's automatic greeting and "replied to an ad"
 * messages arrive as page messages within seconds and would drag the median to ~0 (critique S13).
 */

export const STUCK_AFTER_MS = 120_000;
const DAY_MS = 86_400_000;

/** Counts per coverage key, plus statuses a newer writer added that this page doesn't know yet. */
export type BotCoverage = Record<BotCoverageKey, number> & { other: number };

export function emptyCoverage(): BotCoverage {
  const coverage = { other: 0 } as BotCoverage;
  for (const key of BOT_COVERAGE_KEYS) coverage[key] = 0;
  return coverage;
}

/** Folds SQL status rows into the coverage record. Pure. */
export function coverageFromRows(rows: readonly { status: string | null; n: number }[]): BotCoverage {
  const coverage = emptyCoverage();
  for (const row of rows) {
    const key = row.status ?? "none";
    if ((BOT_COVERAGE_KEYS as readonly string[]).includes(key)) coverage[key as BotCoverageKey] += row.n;
    else coverage.other += row.n;
  }
  return coverage;
}

export function coverageTotal(coverage: BotCoverage): number {
  return BOT_COVERAGE_KEYS.reduce((sum, key) => sum + coverage[key], coverage.other);
}

/**
 * The share bar: answered (main hue), apology (lesser hue), failures (failed + abandoned + stuck,
 * the negative hue), and the rest muted — Meta's block is not the bot's failure, and "pending"
 * plus "no attempt recorded" plus unknown statuses read as one quiet "other" (share-bar.tsx asks
 * for extra categories to be folded). Every count stays in the legend.
 *
 * "Answered by the owner" has a segment of its own, muted like Meta's block: the customer did get
 * an answer, it just was not the bot's doing. Folded into "no reply recorded" — where an unknown
 * status lands — every chat the owner handled would read as one the bot ignored.
 */
export function coverageSegments(coverage: BotCoverage): ShareSegment[] {
  const s = HOME_LABELS.bot.statuses;
  const failed = coverage.failed + coverage.abandoned + coverage.stuck;
  const quiet = coverage.pending + coverage.none + coverage.other;
  return [
    { key: "sent", label: s.sent, value: coverage.sent, valueText: formatCount(coverage.sent), tone: "primary" },
    { key: "sent_fallback", label: s.sent_fallback, value: coverage.sent_fallback, valueText: formatCount(coverage.sent_fallback), tone: "secondary" },
    { key: "failed", label: s.failed, value: failed, valueText: formatCount(failed), tone: "negative" },
    { key: "owner_answered", label: s.owner_answered, value: coverage.owner_answered, valueText: formatCount(coverage.owner_answered), tone: "muted" },
    { key: "blocked_by_meta", label: s.blocked_by_meta, value: coverage.blocked_by_meta, valueText: formatCount(coverage.blocked_by_meta), tone: "muted" },
    { key: "none", label: s.none, value: quiet, valueText: formatCount(quiet), tone: "muted" },
  ];
}

/**
 * Customer Messenger messages in [gteIso, ltIso) by what the bot did with them. `stuckBeforeIso`
 * is the request's now − 120 s (passed in so the cache key stays a string and one request agrees).
 */
export const loadBotCoverage = cache(async (gteIso: string, ltIso: string, stuckBeforeIso: string): Promise<BotCoverage> => {
  const [{ prisma }, { ident, inWindowSql, notTestConversationSql, utcTs }, exclusions] = await Promise.all([
    import("@/lib/db"),
    import("./sql"),
    loadExclusions(),
  ]);
  const window = { gte: new Date(gteIso), lt: new Date(ltIso) };
  const rows = await prisma.$queryRaw<{ status: string | null; n: number }[]>`
    SELECT CASE WHEN b.status IS NULL THEN 'none'
                WHEN b.status = 'pending' AND b."createdAt" < ${utcTs(new Date(stuckBeforeIso))} THEN 'stuck'
                ELSE b.status END AS status,
           count(*)::int AS n
    FROM message m
    JOIN conversation cv ON cv."conversationId" = m."conversationId" AND cv.platform = 'facebook'
    LEFT JOIN bot_reply_attempt b ON b.channel = 'messenger' AND b."replyingToMessageId" = m."messageId"
    WHERE m."senderType" = 'customer'
      AND ${inWindowSql(ident("m", "createdTime"), window)}
      AND ${notTestConversationSql(ident("m", "conversationId"), exclusions.conversationIds)}
    GROUP BY 1`;
  return coverageFromRows(rows);
});

/** Bot replies to Page comments in [gteIso, ltIso), by attempt status. */
export const loadCommentReplies = cache(async (gteIso: string, ltIso: string): Promise<Record<string, number>> => {
  const [{ prisma }, { ident, inWindowSql }] = await Promise.all([import("@/lib/db"), import("./sql")]);
  const rows = await prisma.$queryRaw<{ status: string; n: number }[]>`
    SELECT b.status AS status, count(*)::int AS n
    FROM bot_reply_attempt b
    WHERE b.channel = 'comment' AND ${inWindowSql(ident("b", "createdAt"), { gte: new Date(gteIso), lt: new Date(ltIso) })}
    GROUP BY 1`;
  return Object.fromEntries(rows.map((r) => [r.status, r.n]));
});

export type BotHealth = {
  /** failed + abandoned + stuck attempts in the last 24 hours (the bot's own failures). */
  failures24h: number;
  blocked24h: number;
  /** blocked_by_meta per day over the 7 days before that, for "is it rising?". */
  blockedDailyAvgPrior7d: number;
};

/** The bot's last day, for To-do. `nowIso` is the request's now. */
export const loadBotHealth = cache(async (nowIso: string): Promise<BotHealth> => {
  const [{ prisma }, { ident, inWindowSql, notTestConversationSql, utcTs }, exclusions] = await Promise.all([
    import("@/lib/db"),
    import("./sql"),
    loadExclusions(),
  ]);
  const now = new Date(nowIso);
  const dayAgo = new Date(now.getTime() - DAY_MS);
  const rows = await prisma.$queryRaw<{ status: string; recent: boolean; n: number }[]>`
    SELECT CASE WHEN b.status = 'pending' AND b."createdAt" < ${utcTs(new Date(now.getTime() - STUCK_AFTER_MS))} THEN 'stuck'
                ELSE b.status END AS status,
           (b."createdAt" >= ${utcTs(dayAgo)}) AS recent,
           count(*)::int AS n
    FROM bot_reply_attempt b
    WHERE ${inWindowSql(ident("b", "createdAt"), { gte: new Date(now.getTime() - 8 * DAY_MS), lt: now })}
      AND ${notTestConversationSql(ident("b", "conversationId"), exclusions.conversationIds)}
    GROUP BY 1, 2`;
  return botHealthFromRows(rows);
});

export function botHealthFromRows(rows: readonly { status: string; recent: boolean; n: number }[]): BotHealth {
  let failures24h = 0;
  let blocked24h = 0;
  let blockedPrior = 0;
  for (const row of rows) {
    if (row.status === "blocked_by_meta") {
      if (row.recent) blocked24h += row.n;
      else blockedPrior += row.n;
    } else if (row.recent && (row.status === "failed" || row.status === "abandoned" || row.status === "stuck")) {
      failures24h += row.n;
    }
  }
  return { failures24h, blocked24h, blockedDailyAvgPrior7d: Math.round((blockedPrior / 7) * 100) / 100 };
}

// --- The Bot section ------------------------------------------------------------------------

export type BotViewVM = {
  coverage: BotCoverage;
  total: number;
  segments: ShareSegment[];
  /** "{total}-დან ბოტმა {answered}-ს უპასუხა". */
  summary: string;
  caption: string;
  comments: { total: number; sent: number; text: string };
  empty: boolean;
};

export function buildBotView(coverage: BotCoverage, comments: Record<string, number>): BotViewVM {
  const t = HOME_LABELS.bot;
  const total = coverageTotal(coverage);
  const commentsTotal = Object.values(comments).reduce((s, n) => s + n, 0);
  const commentsSent = (comments.sent ?? 0) + (comments.sent_fallback ?? 0);
  return {
    coverage,
    total,
    segments: coverageSegments(coverage),
    summary: t.summary(coverage.sent, total),
    caption: t.caption,
    comments: { total: commentsTotal, sent: commentsSent, text: t.comments(commentsSent) },
    empty: total === 0,
  };
}

/** Bot section view model. Bot figures don't touch orders, so they use the UNCLIPPED window. */
export const loadBotView = cache(async (periodKey: PeriodKey): Promise<BotViewVM> => {
  const { getPeriod } = await import("./request");
  const period: ResolvedPeriod = await getPeriod(periodKey);
  const w = period.unclipped.event.current;
  const [coverage, comments] = await Promise.all([
    loadBotCoverage(w.gte.toISOString(), w.lt.toISOString(), new Date(period.now.getTime() - STUCK_AFTER_MS).toISOString()),
    loadCommentReplies(w.gte.toISOString(), w.lt.toISOString()),
  ]);
  return buildBotView(coverage, comments);
});
