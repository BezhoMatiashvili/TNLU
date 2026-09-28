import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { AdLibraryError, LibrarySession, searchAdLibrary, type LibraryQuery, type LibraryResult, type SessionOptions } from "@/lib/competitors/adLibrary";
import type { GraphqlGate } from "@/lib/competitors/adLibraryGraphql";
import {
  discoverFromAdvertiserList,
  firstWalkBacklog,
  firstWalkQueue,
  refreshAdvertiserDetails,
  refreshLandingDomains,
} from "@/lib/competitors/advertisers";
import { RELEVANT_AT, classifyPages, gateAds } from "@/lib/competitors/analyze";
import { isExact, walkQuery, type WalkBase, type WalkResult } from "@/lib/competitors/collect";
import { AUTO_OFF_SOURCE } from "@/lib/competitors/coverage";
import { VISION_MODEL, generateStructured } from "@/lib/competitors/models";
import { runPostCollection, type ScanStats } from "@/lib/competitors/pipeline";
import { KeywordSuggestions } from "@/lib/competitors/schemas";
import { applyStops, backfillAdFields, recordPageCoverage, recordPageDay, unseenLiveAds, upsertLibraryAds } from "@/lib/competitors/store";

/**
 * One competitor scan, end to end. Every facebook.com request is budgeted
 * (COMPETITOR_SCAN_MAX_REQUESTS, default 60) and split over two visitor sessions a pause apart:
 *
 *   session 1  every competitor page read completely, stalest first (collect.ts walk; exact walks
 *              detect stopped ads) → the Ad Library's advertiser lists for the broad keywords →
 *              one page load for each unknown advertiser, so Jev can judge it → weekly typeahead
 *              details → huge pages (gadget shops, retailers) in full only with requests to spare
 *   Jev        text gate on new ads, advertiser classification
 *   session 2  the newest 30 of every enabled keyword daily (new ads surface first); one full walk
 *              per keyword at most weekly, stalest first; huge noisy terms only in Georgian
 *   Jev        again → stops (once, from exact walks only) → page-day rows → keyword yields →
 *              adaptive switch-off / expansion of keywords → runPostCollection (analysis, scoring).
 *
 * Coverage is verifiable: each walk records the library's count vs the ads read and whether
 * has_next_page ended it (competitor_page.coverage, competitor_keyword.lastReadCount/lastComplete),
 * and the log says so per page and term. The same droplet IP serves the bot's Graph API calls,
 * so requests stay spaced 5-9 s (LibrarySession) and a refusal stops the run's facebook.com work.
 */

export const SEED_KEYWORDS = [
  "სათვალთვალო კამერა",
  "ვიდეოსათვალთვალო",
  "უსადენო კამერა",
  "მზის პანელიანი კამერა",
  "სოლარული კამერა",
  "4G კამერა",
  "სიმ ბარათიანი კამერა",
  "wifi კამერა",
  "გარე კამერა",
  "მბრუნავი კამერა",
  "სმარტ კამერა",
  "ვიდეოკამერა",
  "კამერა",
  "ვიდეორეგისტრატორი",
  "камера видеонаблюдения",
  "security camera",
  "CCTV",
  "V380",
];

const MAX_LIBRARY_REQUESTS = Number(process.env.COMPETITOR_SCAN_MAX_REQUESTS) || 60;
/** Pages with more live ads than this are mostly not cameras: read in full only with requests to spare. */
const HUGE_PAGE = 120;
/** Keywords matching more than this are mostly foreign noise: no full walk (their advertiser list covers them). */
const HUGE_TERM = 300;
const FULL_WALK_EVERY_MS = 7 * 86_400_000;
/** Advertiser lists per scan — only terms whose newest 30 are not all there is gain from one. */
const ADVERTISER_LISTS_PER_SCAN = 8;
const FIRST_WALKS_PER_SCAN = 20;
const DETAIL_POSTS_PER_SCAN = 4;
const EXPANSION_EVERY_MS = 3 * 86_400_000;
/** Below this share of terms that surface competitors, Gemini proposes new ones every scan. */
const PRODUCTIVE_SHARE_LOW = 0.35;
/** A seed/Gemini term switched off after this many complete runs without a single competitor. */
const AUTO_OFF_AFTER_RUNS = 5;
/** A "running" row older than this is a scan that died with its process. */
const STALE_RUN_MS = 3 * 60 * 60 * 1000;
const SESSION_PAUSE_MS: [number, number] = [60_000, 120_000];

/** Loads a walk of `total` ads costs: the first page plus ~16 new ads per step (boundary-day overlap). */
const estimateLoads = (total: number) => (total <= 30 ? 1 : 1 + Math.ceil((total - 30) / 16));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

const globalScan = globalThis as unknown as { __tnluCompetitorScan?: string | null };

export class ScanBusyError extends Error {
  constructor(public readonly runId: string) {
    super("A competitor scan is already running.");
    this.name = "ScanBusyError";
  }
}

/** Creates the run row (so the caller can return its id at once) — executeScan does the work. */
export async function startScan(trigger: "manual" | "scheduled"): Promise<string> {
  await prisma.competitorScanRun.updateMany({
    where: { status: "running", startedAt: { lt: new Date(Date.now() - STALE_RUN_MS) } },
    data: { status: "error", finishedAt: new Date(), error: "Interrupted (server restarted mid-scan)." },
  });
  const running = await prisma.competitorScanRun.findFirst({ where: { status: "running" }, select: { id: true } });
  if (running || globalScan.__tnluCompetitorScan) throw new ScanBusyError(running?.id ?? globalScan.__tnluCompetitorScan!);
  const run = await prisma.competitorScanRun.create({ data: { trigger, status: "running", log: [] } });
  globalScan.__tnluCompetitorScan = run.id;
  return run.id;
}

// ─── scan context ────────────────────────────────────────────────────────────────────────

/** facebook.com requests of every session in a run, against one cap. */
export class RequestBudget {
  private readonly sessions: LibrarySession[] = [];
  constructor(readonly max: number) {}
  session(options?: SessionOptions): LibrarySession {
    const session = new LibrarySession(options);
    this.sessions.push(session);
    return session;
  }
  get spent(): number {
    return this.sessions.reduce((n, s) => n + s.requests, 0);
  }
  /** Requests still available once `keep` is held back for later steps. */
  left(keep = 0): number {
    return Math.max(0, this.max - this.spent - keep);
  }
}

export class RunLog {
  private readonly lines: { at: string; msg: string }[] = [];
  constructor(
    private readonly runId: string | null,
    private readonly requests: () => number,
  ) {}
  async say(msg: string) {
    this.lines.push({ at: new Date().toISOString(), msg });
    console.info(`[competitors] ${msg}`);
    if (!this.runId) return;
    await prisma.competitorScanRun
      .update({ where: { id: this.runId }, data: { log: this.lines as Prisma.InputJsonValue, requests: this.requests() } })
      .catch(() => {});
  }
}

export type ScanContext = {
  log: RunLog;
  stats: ScanStats;
  /** Every sighting of the run is stamped with this, so stops can be decided once at the end. */
  scanStart: Date;
  budget: RequestBudget;
  gate: GraphqlGate;
  stopCandidates: Set<string>;
  /** Exact page walks, for the page-day rows written after the gate and the stops. */
  exactPages: Map<string, WalkResult>;
  newPages: Set<string>;
  /** A refusal, captcha or layout change: no more facebook.com requests this run. */
  libraryError: AdLibraryError | null;
};

export function createScanContext(runId: string | null, maxRequests = MAX_LIBRARY_REQUESTS): ScanContext {
  const budget = new RequestBudget(maxRequests);
  return {
    log: new RunLog(runId, () => budget.spent),
    stats: {},
    scanStart: new Date(),
    budget,
    gate: { disabled: null },
    stopCandidates: new Set(),
    exactPages: new Map(),
    newPages: new Set(),
    libraryError: null,
  };
}

function noteLibraryError(ctx: ScanContext, err: unknown) {
  // Timeouts and odd statuses are per request; a refusal that survives the challenge, a captcha or a
  // layout change would only get worse with more requests.
  if (err instanceof AdLibraryError && err.kind !== "timeout" && err.kind !== "http") ctx.libraryError ??= err;
}

const loader = (session: LibrarySession) => (query: LibraryQuery) => searchAdLibrary(query, session);

const bump = (ctx: ScanContext, key: string, by = 1) => {
  ctx.stats[key] = (Number(ctx.stats[key]) || 0) + by;
};

/** "56/56 live ads read (complete, 3 loads)". */
function describeWalk(walk: WalkResult, loads: number, partialNote?: string): string {
  const state = walk.complete
    ? walk.shortfall
      ? `complete; ${walk.shortfall} counted by the library but never listed`
      : "complete"
    : `partial: ${partialNote ?? walk.problems[0] ?? "not finished"}`;
  return `${walk.ads.length}/${walk.total ?? "?"} live ads read (${state}, ${loads} load${loads === 1 ? "" : "s"})`;
}

// ─── advertiser pages ────────────────────────────────────────────────────────────────────

export type PageRef = { pageId: string; name: string };

async function storePageWalk(ctx: ScanContext, page: PageRef, walk: WalkResult, loads: number, opts: { label?: string; competitor: boolean }) {
  const stored = await upsertLibraryAds(walk.ads, { seenAt: ctx.scanStart });
  stored.newPageIds.forEach((id) => ctx.newPages.add(id));
  await recordPageCoverage(page.pageId, walk, ctx.scanStart, loads);
  if (isExact(walk)) {
    for (const id of await unseenLiveAds({ pageId: page.pageId }, walk.ads.map((a) => a.adArchiveId))) ctx.stopCandidates.add(id);
    ctx.exactPages.set(page.pageId, walk);
  }
  if (opts.competitor) bump(ctx, walk.complete ? "pagesComplete" : "pagesPartial");
  bump(ctx, "newAds", stored.newAds);
  await ctx.log.say(`${opts.label ?? page.name}: ${describeWalk(walk, loads)}${stored.newAds ? `, ${stored.newAds} new` : ""}`);
}

/**
 * Reads one advertiser page newest-first back in time within `maxLoads`, and stores it — unless its
 * first page shows more than `deferAbove` live ads, when the caller decides later (huge pages).
 */
export async function readPage(
  ctx: ScanContext,
  session: LibrarySession,
  page: PageRef,
  opts: { maxLoads: number; deferAbove?: number; label?: string; competitor?: boolean },
): Promise<{ walk: WalkResult; first: LibraryResult; deferred: boolean } | null> {
  if (ctx.libraryError || opts.maxLoads <= 0) return null;
  const base: WalkBase = { kind: "page", pageId: page.pageId };
  let first: LibraryResult;
  try {
    first = await searchAdLibrary({ ...base, sort: "recent" }, session);
  } catch (err) {
    noteLibraryError(ctx, err);
    await ctx.log.say(`${opts.label ?? page.name}: could not be read — ${errorText(err)}`);
    return null;
  }
  const deferred = opts.deferAbove !== undefined && (first.total ?? 0) > opts.deferAbove;
  const walk = await walkQuery(base, { load: loader(session), maxLoads: deferred ? 0 : opts.maxLoads - 1, first });
  if (walk.error) noteLibraryError(ctx, walk.error);
  if (!deferred) await storePageWalk(ctx, page, walk, 1 + walk.loads, { label: opts.label, competitor: opts.competitor ?? true });
  return { walk, first, deferred };
}

/** Every competitor page, stalest first; huge ones in full only when requests remain at the end. */
async function readCompetitorPages(ctx: ScanContext, session: LibrarySession, keep: number) {
  const competitors = await prisma.competitorPage.findMany({
    where: { status: "competitor" },
    orderBy: [{ lastPageScanAt: { sort: "asc", nulls: "first" } }],
    select: { pageId: true, name: true },
  });
  const deferred: { page: PageRef; first: LibraryResult; walk: WalkResult }[] = [];
  let waiting = 0;
  for (const page of competitors) {
    if (ctx.libraryError) break;
    const left = ctx.budget.left(keep);
    if (left <= 0) {
      waiting++;
      continue;
    }
    const res = await readPage(ctx, session, page, { maxLoads: left, deferAbove: HUGE_PAGE });
    if (res?.deferred) deferred.push({ page, first: res.first, walk: res.walk });
  }
  if (waiting) await ctx.log.say(`${waiting} competitor pages wait for the next scan (request budget).`);
  return deferred;
}

async function finishHugePages(ctx: ScanContext, session: LibrarySession, deferred: { page: PageRef; first: LibraryResult; walk: WalkResult }[], keep: number) {
  for (const d of deferred) {
    const left = ctx.budget.left(keep);
    if (!ctx.libraryError && left >= estimateLoads(d.first.total ?? 0) - 1) {
      const walk = await walkQuery({ kind: "page", pageId: d.page.pageId }, { load: loader(session), maxLoads: left, first: d.first });
      if (walk.error) noteLibraryError(ctx, walk.error);
      await storePageWalk(ctx, d.page, walk, 1 + walk.loads, { competitor: true });
    } else {
      // Their newest ads (where launches surface) are still stored; never stop-marked from a partial read.
      await storePageWalk(ctx, d.page, d.walk, 1, { label: `${d.page.name} (too many live ads to read in full today)`, competitor: true });
    }
  }
}

// ─── advertiser discovery and details ────────────────────────────────────────────────────

export type KeywordRef = { id: string; term: string; lastFullWalkAt: Date | null; lastResultCount: number | null; lastAdvertiserCount: number | null };

/**
 * Terms whose advertiser list can show something new: those whose newest 30 ads are not all there
 * is (a term that fits one page already lists every advertiser), biggest first, rotating daily when
 * there are more than a scan's share. A new term gets its size from its first daily read. While
 * listed advertisers still wait for their first read, the huge noisy terms (hundreds of mostly
 * foreign advertisers) are not listed, so they cannot bury the focused terms' finds.
 */
function pickListTerms(keywords: KeywordRef[], now: Date, backlogged: boolean): KeywordRef[] {
  const broad = keywords
    .filter((k) => k.lastResultCount !== null && k.lastResultCount > 30 && !(backlogged && k.lastResultCount > HUGE_TERM))
    .sort((a, b) => b.lastResultCount! - a.lastResultCount! || a.term.localeCompare(b.term));
  if (broad.length <= ADVERTISER_LISTS_PER_SCAN) return broad;
  const offset = (Math.floor(now.getTime() / 86_400_000) * ADVERTISER_LISTS_PER_SCAN) % broad.length;
  return [...broad.slice(offset), ...broad.slice(0, offset)].slice(0, ADVERTISER_LISTS_PER_SCAN);
}

export async function discoverAdvertisers(ctx: ScanContext, session: LibrarySession, terms: KeywordRef[], keep: number): Promise<void> {
  for (const k of terms) {
    if (ctx.gate.disabled || ctx.libraryError || ctx.budget.left(keep) <= 0) break;
    const res = await discoverFromAdvertiserList(session, ctx.gate, k, ctx.scanStart);
    if (!res.ok) {
      await ctx.log.say(`Advertiser list "${k.term}": ${res.reason}`);
      continue;
    }
    const { listed, truncated, newPages } = res.value;
    newPages.forEach((p) => ctx.newPages.add(p.pageId));
    bump(ctx, "advertiserLists");
    const preview = newPages.slice(0, 6).map((p) => p.name).join(", ");
    await ctx.log.say(
      `Advertiser list "${k.term}": ${listed} advertisers${truncated ? " (the list may be cut short)" : ""}, ${newPages.length} not seen before${preview ? ` — ${preview}${newPages.length > 6 ? "…" : ""}` : ""}`,
    );
  }
}

/**
 * One page load for each advertiser the lists found that has no ads yet, oldest discovery first.
 * `discoveredBefore` (the scan start, in a scan) leaves today's finds to today's keyword walks.
 */
export async function readNewAdvertisers(
  ctx: ScanContext,
  session: LibrarySession,
  maxWalks: number,
  keep: number,
  discoveredBefore?: Date,
): Promise<void> {
  let walked = 0;
  for (const page of await firstWalkQueue(maxWalks, discoveredBefore)) {
    if (ctx.libraryError || ctx.budget.left(keep) <= 0) break;
    // The newest 30 ads are enough for Jev to judge an advertiser; competitors get full walks after.
    const res = await readPage(ctx, session, page, { maxLoads: 1, label: `New advertiser ${page.name}`, competitor: false });
    if (res) walked++;
  }
  bump(ctx, "firstWalks", walked);
  const backlog = await firstWalkBacklog();
  if (backlog) await ctx.log.say(`${backlog} newly found advertisers wait for their first read (next scans).`);
}

export async function refreshDetails(ctx: ScanContext, session: LibrarySession, maxPosts: number, pageIds?: string[]): Promise<void> {
  if (ctx.gate.disabled || ctx.libraryError || maxPosts <= 0) return;
  const res = await refreshAdvertiserDetails({ session, gate: ctx.gate, maxPosts, now: ctx.scanStart, pageIds });
  for (const line of res.lines) await ctx.log.say(`Details — ${line}`);
  if (res.missing.length) await ctx.log.say(`Details — the Ad Library search box does not suggest: ${res.missing.join(", ")}`);
  bump(ctx, "detailsFound", res.found);
}

// ─── keywords ────────────────────────────────────────────────────────────────────────────

async function storeKeywordWalk(ctx: ScanContext, k: KeywordRef, walk: WalkResult, opts: { loads: number; full: boolean }) {
  const stored = await upsertLibraryAds(walk.ads, { keyword: k.term, seenAt: ctx.scanStart });
  stored.newPageIds.forEach((id) => ctx.newPages.add(id));
  if (isExact(walk)) {
    for (const id of await unseenLiveAds({ keyword: k.term }, walk.ads.map((a) => a.adArchiveId))) ctx.stopCandidates.add(id);
  }
  await prisma.competitorKeyword.update({
    where: { id: k.id },
    data: {
      lastRunAt: ctx.scanStart,
      lastResultCount: walk.total ?? walk.ads.length,
      lastReadCount: walk.ads.length,
      lastComplete: walk.complete,
      // `runs` counts COMPLETE runs (every match listed): the unit the auto switch-off rule is written in.
      ...(walk.complete ? { runs: { increment: 1 } } : {}),
      ...(walk.complete || opts.full ? { lastFullWalkAt: ctx.scanStart } : {}),
    },
  });
  if (walk.complete) bump(ctx, "keywordsComplete");
  bump(ctx, "newAds", stored.newAds);
  const read =
    walk.complete || opts.full
      ? describeWalk(walk, opts.loads)
      : `newest ${walk.ads.length} of ${walk.total ?? "?"} live ads read${walk.problems.some((p) => p.includes("filter")) ? ` (${walk.problems[0]})` : ""}`;
  await ctx.log.say(`"${k.term}": ${read}${stored.newAds ? `, ${stored.newAds} new` : ""}`);
}

/** A keyword's newest 30 ads ("Most recent"): where launches surface first. Complete when that is all. */
export async function readKeywordNewest(ctx: ScanContext, session: LibrarySession, k: KeywordRef): Promise<{ first: LibraryResult; walk: WalkResult } | null> {
  if (ctx.libraryError) return null;
  let first: LibraryResult;
  try {
    first = await searchAdLibrary({ kind: "keyword", term: k.term, sort: "recent" }, session);
  } catch (err) {
    noteLibraryError(ctx, err);
    await ctx.log.say(`"${k.term}" failed: ${errorText(err)}`);
    return null;
  }
  const walk = await walkQuery({ kind: "keyword", term: k.term }, { load: loader(session), maxLoads: 0, first });
  await storeKeywordWalk(ctx, k, walk, { loads: 1, full: false });
  return { first, walk };
}

/** Continues a keyword from its newest page to the end. */
export async function walkKeyword(ctx: ScanContext, session: LibrarySession, k: KeywordRef, first: LibraryResult, maxLoads: number): Promise<WalkResult> {
  const walk = await walkQuery({ kind: "keyword", term: k.term }, { load: loader(session), maxLoads, first });
  if (walk.error) noteLibraryError(ctx, walk.error);
  await storeKeywordWalk(ctx, k, walk, { loads: 1 + walk.loads, full: true });
  bump(ctx, "keywordWalks");
  return walk;
}

/**
 * A huge noisy term ("security camera": ~1,400 mostly foreign ads) read only in Georgian. Its ads
 * are stored as matches, but a language slice is not the whole term, so it never marks stops.
 */
async function walkKeywordInGeorgian(ctx: ScanContext, session: LibrarySession, k: KeywordRef, maxLoads: number): Promise<void> {
  const base: WalkBase = { kind: "keyword", term: k.term, language: "ka" };
  let first: LibraryResult;
  try {
    first = await searchAdLibrary({ ...base, sort: "recent" }, session);
  } catch (err) {
    noteLibraryError(ctx, err);
    await ctx.log.say(`"${k.term}" in Georgian failed: ${errorText(err)}`);
    return;
  }
  const small = first.total !== null && first.total <= HUGE_TERM && estimateLoads(first.total) - 1 <= maxLoads - 1;
  const walk = await walkQuery(base, { load: loader(session), maxLoads: small ? maxLoads - 1 : 0, first });
  if (walk.error) noteLibraryError(ctx, walk.error);
  const stored = await upsertLibraryAds(walk.ads, { keyword: k.term, seenAt: ctx.scanStart });
  stored.newPageIds.forEach((id) => ctx.newPages.add(id));
  bump(ctx, "newAds", stored.newAds);
  await prisma.competitorKeyword.update({ where: { id: k.id }, data: { lastFullWalkAt: ctx.scanStart } });
  await ctx.log.say(`"${k.term}" in Georgian: ${describeWalk(walk, 1 + walk.loads, small ? undefined : "too many even in Georgian — the advertiser list covers it")}${stored.newAds ? `, ${stored.newAds} new` : ""}`);
}

const fullWalkDue = (k: KeywordRef, now: Date) => !k.lastFullWalkAt || now.getTime() - k.lastFullWalkAt.getTime() >= FULL_WALK_EVERY_MS;
const stalestWalkFirst = (a: KeywordRef, b: KeywordRef) => (a.lastFullWalkAt?.getTime() ?? 0) - (b.lastFullWalkAt?.getTime() ?? 0);

async function readKeywords(ctx: ScanContext, session: LibrarySession, keywords: KeywordRef[]) {
  const newest: { k: KeywordRef; first: LibraryResult; walk: WalkResult }[] = [];
  let waiting = 0;
  for (const k of keywords) {
    if (ctx.libraryError) break;
    if (ctx.budget.left() <= 0) {
      waiting++;
      continue;
    }
    const res = await readKeywordNewest(ctx, session, k);
    if (res) newest.push({ k, ...res });
  }
  if (waiting) await ctx.log.say(`${waiting} search terms wait for the next scan (request budget).`);

  const due = newest
    .filter(({ k, first, walk }) => !walk.complete && !first.echoMismatch && first.total !== null && fullWalkDue(k, ctx.scanStart))
    .sort((a, b) => stalestWalkFirst(a.k, b.k));
  const postponed: string[] = [];
  for (const d of due.filter((d) => d.first.total! <= HUGE_TERM)) {
    const left = ctx.budget.left();
    if (ctx.libraryError || left < estimateLoads(d.first.total!) - 1) {
      postponed.push(d.k.term);
      continue;
    }
    await walkKeyword(ctx, session, d.k, d.first, left);
  }
  for (const d of due.filter((d) => d.first.total! > HUGE_TERM)) {
    const left = ctx.budget.left();
    if (ctx.libraryError || left < 2) {
      postponed.push(d.k.term);
      continue;
    }
    await walkKeywordInGeorgian(ctx, session, d.k, left);
  }
  if (postponed.length) await ctx.log.say(`Full walks of ${postponed.map((t) => `"${t}"`).join(", ")} wait for a scan with requests to spare.`);
}

// ─── judging, stops, keyword upkeep ──────────────────────────────────────────────────────

export async function judgeNewAds(ctx: ScanContext, from: string): Promise<void> {
  try {
    const gate = await gateAds();
    if (gate.gated) await ctx.log.say(`Jev checked ${gate.gated} new ads ${from}: ${gate.relevant} sell cameras${gate.failed ? `, ${gate.failed} failed` : ""}.`);
    const classes = await classifyPages();
    if (classes.classified) await ctx.log.say(`Jev classified ${classes.classified} advertisers: ${classes.competitors} are competitors.`);
    ctx.stats.jevCostUsd = Math.round(((Number(ctx.stats.jevCostUsd) || 0) + gate.cost + classes.cost) * 10_000) / 10_000;
  } catch (err) {
    await ctx.log.say(`Jev skipped ${from}: ${errorText(err)}`);
  }
}

async function updateKeywordYields() {
  const keywords = await prisma.competitorKeyword.findMany({ select: { id: true, term: true } });
  for (const k of keywords) {
    const pages = await prisma.competitorAd.findMany({
      where: { matchedKeywords: { has: k.term }, relevance: { gte: RELEVANT_AT }, page: { status: "competitor" } },
      distinct: ["pageId"],
      select: { pageId: true },
    });
    await prisma.competitorKeyword.update({ where: { id: k.id }, data: { competitorHits: pages.length } });
  }
}

/** Stops (from exact walks only, unseen anywhere this scan), page-day rows, domains, keyword yields. */
export async function finishCollection(ctx: ScanContext): Promise<void> {
  const stops = await applyStops([...ctx.stopCandidates], ctx.scanStart);
  const stopped = [...stops.values()].reduce((a, b) => a + b, 0);
  ctx.stats.stoppedDetected = stopped;
  if (stopped) await ctx.log.say(`${stopped} ads were switched off since the last scan (missing from complete reads, seen nowhere else).`);
  // The time series is the competitors' (share of voice, launch velocity): candidates read once to
  // be judged would only add empty rows.
  const competitors = await prisma.competitorPage.findMany({
    where: { pageId: { in: [...ctx.exactPages.keys()] }, status: "competitor" },
    select: { pageId: true },
  });
  for (const { pageId } of competitors) {
    const walk = ctx.exactPages.get(pageId)!;
    await recordPageDay(pageId, {
      at: ctx.scanStart,
      walk,
      stoppedAds: stops.get(pageId) ?? 0,
      likeCount: walk.ads.find((a) => a.likeCount !== null)?.likeCount ?? null,
    });
  }
  ctx.stats.pageDays = competitors.length;
  await refreshLandingDomains();
  await updateKeywordYields();
}

/**
 * Seed and Gemini terms that stay barren are switched off: `runs` counts complete runs and
 * competitorHits is cumulative, so this is "no competitor in any of its (5+) complete searches".
 * The owner's own terms never are, and re-enabling a switched-off term makes it the owner's.
 */
async function switchOffBarrenTerms(ctx: ScanContext): Promise<void> {
  const barren = await prisma.competitorKeyword.findMany({
    where: { enabled: true, source: { in: ["seed", "expanded"] }, runs: { gte: AUTO_OFF_AFTER_RUNS }, competitorHits: 0 },
    select: { id: true, term: true },
  });
  if (barren.length === 0) return;
  await prisma.competitorKeyword.updateMany({ where: { id: { in: barren.map((b) => b.id) } }, data: { enabled: false, source: AUTO_OFF_SOURCE } });
  ctx.stats.termsSwitchedOff = barren.length;
  await ctx.log.say(
    `Switched off ${barren.length} search terms that found no competitor in ${AUTO_OFF_AFTER_RUNS} complete searches: ${barren.map((b) => `"${b.term}"`).join(", ")} (turn them back on under Search terms if you disagree).`,
  );
}

/** Gemini proposes new terms from real competitor ads — every 3 days, or every scan while few terms pay off. */
async function expandKeywords(ctx: ScanContext): Promise<number> {
  const all = await prisma.competitorKeyword.findMany({ select: { term: true, source: true, enabled: true, competitorHits: true, lastRunAt: true, createdAt: true } });
  const active = all.filter((k) => k.enabled);
  const judged = active.filter((k) => k.lastRunAt);
  const productive = judged.filter((k) => k.competitorHits > 0);
  const share = judged.length ? productive.length / judged.length : 0;
  const lastExpansion = Math.max(0, ...all.filter((k) => k.source === "expanded").map((k) => k.createdAt.getTime()));
  const lowYield = judged.length >= 5 && share < PRODUCTIVE_SHARE_LOW;
  if (!lowYield && Date.now() - lastExpansion < EXPANSION_EVERY_MS) return 0;
  // Every active term costs a daily request: keep them to half the budget.
  const room = Math.floor(ctx.budget.max / 2) - active.length;
  if (room <= 0) {
    await ctx.log.say(`No new search terms: the ${active.length} active ones already use half of the daily request budget.`);
    return 0;
  }
  const ads = await prisma.competitorAd.findMany({
    where: { relevance: { gte: 0.7 }, page: { status: "competitor" } },
    orderBy: { lastSeenAt: "desc" },
    take: 25,
    select: { body: true, title: true },
  });
  if (ads.length < 5) return 0;
  const barren = judged.filter((k) => k.competitorHits === 0);
  const res = await generateStructured({
    schema: KeywordSuggestions,
    schemaName: "keyword_suggestions",
    model: VISION_MODEL(),
    system:
      "You help find every seller of security cameras advertising on Facebook/Instagram in Georgia via the Meta Ad Library keyword search. Propose short search phrases (mostly Georgian, some Russian/English, product model names) that competitors' ads would contain but that are NOT already searched. Prefer phrases like the ones that found competitors; avoid the kind that found none.",
    user: [
      `Search terms that found competitors: ${productive.map((k) => `${k.term} (${k.competitorHits})`).join(", ") || "none yet"}`,
      `Search terms that found none: ${barren.map((k) => k.term).join(", ") || "none"}`,
      `Already searched (never repeat):\n${all.map((k) => k.term).join("\n")}`,
      `Real competitor ads:\n${ads.map((a, i) => `#${i + 1} ${a.title ?? ""}\n${(a.body ?? "").slice(0, 350)}`).join("\n\n")}`,
    ].join("\n\n"),
  });
  const lower = new Set(all.map((k) => k.term.toLowerCase()));
  const fresh = [
    ...new Set(
      res.data.terms
        .map((t) => t.term.trim())
        .filter((t) => t.length >= 2 && t.length <= 40 && !lower.has(t.toLowerCase())),
    ),
  ].slice(0, Math.min(6, room));
  ctx.stats.expansionCostUsd = res.cost ?? 0;
  if (fresh.length) {
    await prisma.competitorKeyword.createMany({ data: fresh.map((term) => ({ term, source: "expanded" })), skipDuplicates: true });
    await ctx.log.say(
      `Gemini proposed ${fresh.length} new search terms (${lowYield ? `only ${Math.round(share * 100)}% of terms find competitors` : "3-day refresh"}): ${fresh.join(", ")}`,
    );
  }
  return fresh.length;
}

async function ensureSeedKeywords() {
  await prisma.competitorKeyword.createMany({
    data: SEED_KEYWORDS.map((term) => ({ term, source: "seed" })),
    skipDuplicates: true,
  });
}

// ─── the scan ────────────────────────────────────────────────────────────────────────────

export async function executeScan(runId: string): Promise<void> {
  const ctx = createScanContext(runId);
  const { log, stats, budget } = ctx;
  try {
    await ensureSeedKeywords();
    const filled = await backfillAdFields();
    if (filled) await log.say(`Filled landing domains, cards and flags for ${filled} ads stored earlier.`);
    const keywords: KeywordRef[] = await prisma.competitorKeyword.findMany({
      where: { enabled: true },
      orderBy: [{ lastRunAt: { sort: "asc", nulls: "first" } }],
      select: { id: true, term: true, lastFullWalkAt: true, lastResultCount: true, lastAdvertiserCount: true },
    });
    // Session 2 must keep one request per active term (its newest ads) plus this week's stalest full walk.
    const nextFull = keywords
      .filter((k) => fullWalkDue(k, ctx.scanStart) && (k.lastResultCount ?? 0) > 30 && (k.lastResultCount ?? 0) <= HUGE_TERM)
      .sort(stalestWalkFirst)[0];
    const keep = Math.min(keywords.length, Math.floor(budget.max / 2)) + (nextFull ? estimateLoads(nextFull.lastResultCount!) - 1 : 0);

    // ── session 1: competitor pages, advertiser discovery, details ──
    const pages = budget.session();
    const deferred = await readCompetitorPages(ctx, pages, keep);
    const backlogged = (await firstWalkBacklog()) > FIRST_WALKS_PER_SCAN;
    await discoverAdvertisers(ctx, pages, pickListTerms(keywords, ctx.scanStart, backlogged), keep);
    await readNewAdvertisers(ctx, pages, FIRST_WALKS_PER_SCAN, keep + DETAIL_POSTS_PER_SCAN, ctx.scanStart);
    await refreshDetails(ctx, pages, Math.min(DETAIL_POSTS_PER_SCAN, budget.left(keep)));
    await finishHugePages(ctx, pages, deferred, keep);
    await judgeNewAds(ctx, "from advertiser pages");

    // ── session 2: keywords — a new visitor a minute or two later, not one visitor doing everything ──
    if (!ctx.libraryError && keywords.length && budget.left() > 0) {
      await sleep(SESSION_PAUSE_MS[0] + Math.random() * (SESSION_PAUSE_MS[1] - SESSION_PAUSE_MS[0]));
      await readKeywords(ctx, budget.session(), keywords);
      await judgeNewAds(ctx, "from keyword searches");
    }

    await finishCollection(ctx);
    await switchOffBarrenTerms(ctx);
    try {
      stats.newKeywords = await expandKeywords(ctx);
    } catch (err) {
      await log.say(`Keyword expansion skipped: ${errorText(err)}`);
    }
    stats.loads = budget.spent;
    stats.newAdvertisers = ctx.newPages.size;
    if (ctx.gate.disabled) stats.graphql = ctx.gate.disabled;
    const complete = Number(stats.pagesComplete) || 0;
    const partial = Number(stats.pagesPartial) || 0;
    await log.say(
      `Coverage: ${complete}/${complete + partial} competitors read completely, ${Number(stats.keywordsComplete) || 0} search terms listed in full, ${ctx.newPages.size} new advertisers; ${budget.spent} facebook.com requests.`,
    );

    // ── own ads, analysis, scoring (no facebook.com page loads) ──
    await runPostCollection((msg) => log.say(msg), stats);

    await prisma.competitorScanRun.update({
      where: { id: runId },
      data: {
        status: ctx.libraryError ? "partial" : "success",
        finishedAt: new Date(),
        requests: budget.spent,
        stats: stats as Prisma.InputJsonValue,
        error: ctx.libraryError ? ctx.libraryError.message : null,
      },
    });
    await log.say(ctx.libraryError ? `Finished with a collector problem: ${ctx.libraryError.message}` : "Scan finished.");
  } catch (err) {
    const message = errorText(err);
    console.error("[competitors] scan failed:", err);
    await prisma.competitorScanRun
      .update({
        where: { id: runId },
        data: { status: "error", finishedAt: new Date(), requests: budget.spent, error: message.slice(0, 1000), stats: stats as Prisma.InputJsonValue },
      })
      .catch(() => {});
  } finally {
    globalScan.__tnluCompetitorScan = null;
  }
}
