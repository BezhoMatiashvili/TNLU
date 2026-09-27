import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { AdLibraryError, LibrarySession, searchAdLibrary, type LibraryAd, type MediaType } from "@/lib/competitors/adLibrary";
import { RELEVANT_AT, analyzeAd, classifyPages, gateAds, pendingAnalysisIds, rescoreAll } from "@/lib/competitors/analyze";
import { VISION_MODEL, generateStructured } from "@/lib/competitors/models";
import { KeywordSuggestions } from "@/lib/competitors/schemas";
import { markUnseenAdsStopped, upsertLibraryAds } from "@/lib/competitors/store";
import { rescoreOwnAds, syncOwnAds } from "@/lib/competitors/ownAds";

/**
 * One competitor scan, end to end:
 *
 *   keywords → Ad Library searches → store → Jev text gate → Jev advertiser classification
 *   → one search per camera-specialist competitor (complete → stopped ads detected)
 *   → Gemini proposes new search terms from real competitor ads → Gemini + Jev analysis of new
 *   camera ads → rescoring.
 *
 * Discovery is not "one keyword": the seed list only has to find a few competitors; their own ads
 * then supply the product names and phrasings (Gemini's KeywordSuggestions) that find the rest, and
 * every keyword keeps a yield count so the owner can see which terms actually surface competitors.
 *
 * Facebook.com requests are the scarce resource: the same droplet IP also serves the bot's Graph API
 * calls, so a scan makes at most MAX_LIBRARY_REQUESTS page loads, spaced 4-9s apart, once a day.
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

const MAX_LIBRARY_REQUESTS = Number(process.env.COMPETITOR_SCAN_MAX_REQUESTS) || 45;
const MAX_KEYWORDS_PER_SCAN = 18;
const MAX_ANALYSES_PER_SCAN = Number(process.env.COMPETITOR_SCAN_MAX_ANALYSES) || 40;
/** Our own ads get their own allowance so they never crowd out competitor ads (or vice versa). */
const MAX_OWN_ANALYSES_PER_SCAN = Number(process.env.COMPETITOR_SCAN_MAX_OWN_ANALYSES) || 20;
/** A "running" row older than this is a scan that died with its process. */
const STALE_RUN_MS = 3 * 60 * 60 * 1000;
const EXPANSION_EVERY_MS = 3 * 86_400_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const politePause = () => sleep(4_000 + Math.random() * 5_000);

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

class RunLog {
  private readonly lines: { at: string; msg: string }[] = [];
  requests = 0;
  constructor(private readonly runId: string) {}
  async say(msg: string) {
    this.lines.push({ at: new Date().toISOString(), msg });
    console.info(`[competitors] ${msg}`);
    await prisma.competitorScanRun
      .update({ where: { id: this.runId }, data: { log: this.lines as Prisma.InputJsonValue, requests: this.requests } })
      .catch(() => {});
  }
}

async function ensureSeedKeywords() {
  await prisma.competitorKeyword.createMany({
    data: SEED_KEYWORDS.map((term) => ({ term, source: "seed" })),
    skipDuplicates: true,
  });
}

/** Page-scoped fetch; splits by media type when the page has more than one page of results. */
async function fetchWholePage(pageId: string, session: LibrarySession, log: RunLog, budget: () => number): Promise<{ ads: LibraryAd[]; complete: boolean; total: number | null }> {
  log.requests++;
  const all = await searchAdLibrary({ kind: "page", pageId }, session);
  if (!all.hasMore) return { ads: all.ads, complete: true, total: all.total };
  const byId = new Map(all.ads.map((a) => [a.adArchiveId, a]));
  let complete = true;
  for (const mediaType of ["video", "image"] as MediaType[]) {
    if (budget() <= 0) {
      complete = false;
      break;
    }
    await politePause();
    log.requests++;
    const part = await searchAdLibrary({ kind: "page", pageId, mediaType }, session);
    for (const ad of part.ads) byId.set(ad.adArchiveId, ad);
    if (part.hasMore) complete = false;
  }
  // Formats other than image/video (carousels, dynamic ads) are only covered by the "all" fetch.
  if (all.total !== null && byId.size < all.total) complete = false;
  return { ads: [...byId.values()], complete, total: all.total };
}

async function expandKeywords(log: RunLog): Promise<number> {
  const latest = await prisma.competitorKeyword.findFirst({ where: { source: "expanded" }, orderBy: { createdAt: "desc" } });
  if (latest && Date.now() - latest.createdAt.getTime() < EXPANSION_EVERY_MS) return 0;
  const ads = await prisma.competitorAd.findMany({
    where: { relevance: { gte: 0.7 }, page: { status: "competitor" } },
    orderBy: { lastSeenAt: "desc" },
    take: 25,
    select: { body: true, title: true },
  });
  if (ads.length < 5) return 0;
  const existing = (await prisma.competitorKeyword.findMany({ select: { term: true } })).map((k) => k.term);
  const res = await generateStructured({
    schema: KeywordSuggestions,
    schemaName: "keyword_suggestions",
    model: VISION_MODEL(),
    system:
      "You help find every seller of security cameras advertising on Facebook/Instagram in Georgia via the Meta Ad Library keyword search. Propose short search phrases (mostly Georgian, some Russian/English, product model names) that competitors' ads would contain but that are NOT already searched.",
    user: `Already searched:\n${existing.join("\n")}\n\nReal competitor ads:\n${ads
      .map((a, i) => `#${i + 1} ${a.title ?? ""}\n${(a.body ?? "").slice(0, 350)}`)
      .join("\n\n")}`,
  });
  const lower = new Set(existing.map((t) => t.toLowerCase()));
  const fresh = res.data.terms
    .map((t) => t.term.trim())
    .filter((t) => t.length >= 2 && t.length <= 40 && !lower.has(t.toLowerCase()))
    .slice(0, 6);
  if (fresh.length) {
    await prisma.competitorKeyword.createMany({ data: fresh.map((term) => ({ term, source: "expanded" })), skipDuplicates: true });
    await log.say(`Gemini proposed ${fresh.length} new search terms from competitor ads: ${fresh.join(", ")}`);
  }
  return fresh.length;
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

export async function executeScan(runId: string): Promise<void> {
  const log = new RunLog(runId);
  const stats: Record<string, number | string | boolean> = {};
  let libraryError: AdLibraryError | null = null;
  const budget = () => MAX_LIBRARY_REQUESTS - log.requests;
  const session = new LibrarySession();

  try {
    await ensureSeedKeywords();
    const now = new Date();

    // ── keyword searches ──
    const keywords = await prisma.competitorKeyword.findMany({
      where: { enabled: true },
      orderBy: [{ lastRunAt: { sort: "asc", nulls: "first" } }],
      take: MAX_KEYWORDS_PER_SCAN,
    });
    let newAds = 0;
    const newPages = new Set<string>();
    // A keyword search whose results fit on one page lists EVERY live ad matching it, so an ad that
    // matched it before and is missing now has been switched off — unless something else in this
    // scan saw it (checked via lastSeenAt at the end). This is what detects stops for advertisers
    // that are never scanned whole (gadget shops, retailers, and specialists with 30+ ads).
    const stopCandidates = new Set<string>();
    for (const [i, k] of keywords.entries()) {
      if (budget() <= 0 || libraryError) break;
      if (i > 0) await politePause();
      try {
        log.requests++;
        const res = await searchAdLibrary({ kind: "keyword", term: k.term }, session);
        const stored = await upsertLibraryAds(res.ads, { keyword: k.term, seenAt: now });
        if (res.total !== null && res.total <= res.ads.length) {
          const seen = res.ads.map((a) => a.adArchiveId);
          const previously = await prisma.competitorAd.findMany({
            where: { source: "ad_library", isActive: true, matchedKeywords: { has: k.term }, adArchiveId: { notIn: seen } },
            select: { adArchiveId: true },
          });
          previously.forEach((a) => stopCandidates.add(a.adArchiveId));
        }
        newAds += stored.newAds;
        stored.newPageIds.forEach((p) => newPages.add(p));
        await prisma.competitorKeyword.update({ where: { id: k.id }, data: { lastRunAt: now, lastResultCount: res.total ?? res.ads.length } });
        await log.say(`"${k.term}": ${res.total ?? res.ads.length} ads live, read ${res.ads.length} (${stored.newAds} new)`);
      } catch (err) {
        if (err instanceof AdLibraryError && err.kind !== "timeout" && err.kind !== "http") libraryError = err;
        await log.say(`"${k.term}" failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    stats.newAds = newAds;
    stats.newAdvertisers = newPages.size;

    // ── judge what was found ──
    const gate = await gateAds();
    await log.say(`Jev checked ${gate.gated} new ads: ${gate.relevant} sell cameras${gate.failed ? `, ${gate.failed} failed` : ""}.`);
    const classes = await classifyPages();
    await log.say(`Jev classified ${classes.classified} advertisers: ${classes.competitors} are competitors.`);
    stats.jevCostUsd = gate.cost + classes.cost;

    // ── one full search per specialist competitor ──
    // Gadget shops and big retailers are not scanned whole: most of their ads are not cameras, and
    // their camera ads already arrive through the keyword searches.
    const specialists = await prisma.competitorPage.findMany({
      where: { status: "competitor", relevanceReason: { in: ["camera_specialist", "installer_service"] } },
      orderBy: [{ lastPageScanAt: { sort: "asc", nulls: "first" } }],
      select: { pageId: true, name: true },
    });
    let stopped = 0;
    for (const page of specialists) {
      if (budget() <= 0 || libraryError) break;
      await politePause();
      try {
        const res = await fetchWholePage(page.pageId, session, log, budget);
        await upsertLibraryAds(res.ads, { seenAt: now });
        let gone = 0;
        if (res.complete) gone = await markUnseenAdsStopped(page.pageId, res.ads.map((a) => a.adArchiveId), now);
        stopped += gone;
        await prisma.competitorPage.update({ where: { pageId: page.pageId }, data: { lastPageScanAt: now, activeAdCount: res.total ?? res.ads.length } });
        await log.say(`${page.name}: ${res.total ?? res.ads.length} active ads${gone ? `, ${gone} switched off since last scan` : ""}${res.complete ? "" : " (partial list)"}`);
      } catch (err) {
        if (err instanceof AdLibraryError && err.kind !== "timeout" && err.kind !== "http") libraryError = err;
        await log.say(`${page.name} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (stopCandidates.size) {
      const gone = await prisma.competitorAd.updateMany({
        where: { adArchiveId: { in: [...stopCandidates] }, isActive: true, lastSeenAt: { lt: now } },
        data: { isActive: false, stoppedAt: now },
      });
      stopped += gone.count;
      if (gone.count) await log.say(`${gone.count} ads missing from complete keyword searches — switched off since last scan.`);
    }
    stats.stoppedDetected = stopped;
    const gate2 = await gateAds();
    if (gate2.gated) await log.say(`Jev checked ${gate2.gated} more ads from competitor pages: ${gate2.relevant} sell cameras.`);

    // ── widen the net for next time ──
    try {
      stats.newKeywords = await expandKeywords(log);
    } catch (err) {
      await log.say(`Keyword expansion skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
    await updateKeywordYields();

    // ── our own ads, with real spend and results (Marketing API — no facebook.com requests) ──
    try {
      const own = await syncOwnAds();
      await log.say(`Our own ads: ${own.synced} synced with spend, conversations and post engagement${own.failed ? `, ${own.failed} failed` : ""}.`);
    } catch (err) {
      await log.say(`Our own ads skipped: ${err instanceof Error ? err.message : String(err)}`);
    }

    // ── deep analysis of new camera ads ──
    const pending = [
      ...(await pendingAnalysisIds(MAX_ANALYSES_PER_SCAN, "ad_library")),
      ...(await pendingAnalysisIds(MAX_OWN_ANALYSES_PER_SCAN, "own")),
    ];
    if (pending.length) await log.say(`Analysing ${pending.length} camera ads with Gemini + Jev…`);
    let analysed = 0;
    let analysisCost = 0;
    // One at a time: a video is held in memory base64-encoded while Gemini watches it, and the
    // droplet has 2 GB and one CPU.
    for (const id of pending) {
      const res = await analyzeAd(id);
      if (res.ok) {
        analysed++;
        analysisCost += res.cost;
      }
      if (analysed % 10 === 0 && analysed > 0) await log.say(`…${analysed}/${pending.length} analysed`);
    }
    stats.analysed = analysed;
    stats.analysisCostUsd = Math.round(analysisCost * 10_000) / 10_000;

    const scored = await rescoreAll();
    await rescoreOwnAds();
    stats.judgeAfterDays = scored.judgeAfterDays;
    await log.say(
      `Scored ${Object.values(scored.counts).reduce((a, b) => a + b, 0)} camera ads: ${scored.counts.winner ?? 0} winners, ${scored.counts.loser ?? 0} losers, ${scored.counts.new ?? 0} too new` +
        (scored.learned ? ` (judge-after ${scored.judgeAfterDays} days, learned from ${scored.stops} stops)` : ` (judge-after ${scored.judgeAfterDays} days until more stops are observed)`),
    );

    await prisma.competitorScanRun.update({
      where: { id: runId },
      data: {
        status: libraryError ? "partial" : "success",
        finishedAt: new Date(),
        requests: log.requests,
        stats: stats as Prisma.InputJsonValue,
        error: libraryError ? libraryError.message : null,
      },
    });
    await log.say(libraryError ? `Finished with a collector problem: ${libraryError.message}` : "Scan finished.");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[competitors] scan failed:", err);
    await prisma.competitorScanRun
      .update({ where: { id: runId }, data: { status: "error", finishedAt: new Date(), error: message.slice(0, 1000), stats: stats as Prisma.InputJsonValue } })
      .catch(() => {});
  } finally {
    globalScan.__tnluCompetitorScan = null;
  }
}
