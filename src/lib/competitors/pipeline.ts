import { analyzeAd, pendingAnalysisIds, pendingReanalysisIds, rejudgeV1, rescoreAll, v1AnalysisIds } from "@/lib/competitors/analyze";
import { refreshConcepts } from "@/lib/competitors/concepts";
import { labelCustomerVoice } from "@/lib/competitors/customerVoice";
import { refreshOwnAdMetrics, syncOwnAds } from "@/lib/competitors/ownAds";
import { rescoreOwnAds } from "@/lib/competitors/ownScoring";
import { refreshProfiles } from "@/lib/competitors/profiles";
import { runTeardowns } from "@/lib/competitors/teardown";
import { MIN_CREDIT_USD, remainingCredit } from "@/lib/competitors/models";
import { syncCreativeStats } from "@/lib/meta/creativeStats";
import { runCapabilityProbe } from "@/lib/meta/sources";

/**
 * Everything a scan does after it has collected ads from the Ad Library. Nothing here loads a
 * facebook.com page, so the Ad Library request budget is spent entirely in scan.ts. Each stage is
 * isolated: a failure is logged and the next stage still runs.
 *
 *   own ads + their creative stats (Marketing API) → own-ad tiers (period-relative cost index)
 *   → Gemini + Jev analysis of new ads, Jev v2 over old readings, v2 re-watch of old ones
 *   → creative concepts → competitor tiers → customer voice → competitor profiles → Meta probe
 */

export type Say = (msg: string) => Promise<void>;
export type ScanStats = Record<string, number | string | boolean>;

const MAX_ANALYSES_PER_SCAN = Number(process.env.COMPETITOR_SCAN_MAX_ANALYSES) || 40;
/** Our own ads get their own allowance so they never crowd out competitor ads (or vice versa). */
const MAX_OWN_ANALYSES_PER_SCAN = Number(process.env.COMPETITOR_SCAN_MAX_OWN_ANALYSES) || 20;
/** Old (v1) ads re-watched with the v2 reader per scan — the backlog drains over a few days. */
const MAX_REANALYSES_PER_SCAN = Number(process.env.COMPETITOR_SCAN_MAX_REANALYSES) || 15;
/** Chats labelled per scan (≈ $0.0002 each; only new or re-analysed chats are due). */
const MAX_VOICE_LABELS_PER_SCAN = 500;
/** Competitor profiles rewritten per scan (≈ $0.03–0.05 each; only stale ones are due). */
const MAX_PROFILES_PER_SCAN = 3;
/** Winner teardowns per scan (≈ $0.10–0.30 each; only new or re-tiered winners are due). */
const MAX_TEARDOWNS_PER_SCAN = 2;

const usd = (n: number) => Math.round(n * 10_000) / 10_000;
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

async function stage(say: Say, name: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (err) {
    console.error(`[competitors] ${name} failed:`, err);
    await say(`${name} skipped: ${message(err)}`);
  }
}

async function analyseAll(ids: string[], run: (id: string) => Promise<{ ok: true; cost: number } | { ok: false; error: string }>) {
  let done = 0;
  let failed = 0;
  let cost = 0;
  // One at a time: a video is held in memory base64-encoded while Gemini watches it, and the
  // droplet has 2 GB and one CPU.
  for (const id of ids) {
    const res = await run(id);
    if (res.ok) {
      done++;
      cost += res.cost;
    } else failed++;
  }
  return { done, failed, cost };
}

export async function runPostCollection(say: Say, stats: ScanStats): Promise<void> {
  await stage(say, "Our own ads", async () => {
    const own = await syncOwnAds();
    await say(`Our own ads: ${own.synced} synced with spend and conversations${own.removed ? `, ${own.removed} other businesses' ads removed` : ""}${own.failed ? `, ${own.failed} failed` : ""}.`);
    const creative = await syncCreativeStats();
    // `skipped` is the reason when nothing was read, and a note (deferred extras) otherwise.
    await say(
      creative.ads === 0 && creative.skipped
        ? `Creative stats skipped: ${creative.skipped}`
        : `Creative stats (hook rate, hold rate, retention) read for ${creative.ads} of our ads${creative.skipped ? ` — ${creative.skipped}` : ""}.`,
    );
    await refreshOwnAdMetrics();
    const tiers = await rescoreOwnAds();
    stats.ownJudged = tiers.judged;
  });

  // Model stages spend the OpenRouter account the customer bot also runs on: below the reserve they
  // are skipped as a whole (one log line) rather than failing ad by ad. DB-only scoring still runs.
  const credit = await remainingCredit({ fresh: true });
  const modelsAllowed = credit === null || credit >= MIN_CREDIT_USD();
  if (credit !== null) stats.openRouterCreditUsd = credit;
  if (!modelsAllowed) {
    await say(
      `OpenRouter credit is $${credit!.toFixed(2)} — below the $${MIN_CREDIT_USD()} kept for the customer bot, so analysis, customer voice and profiles are skipped until the account is topped up.`,
    );
  }

  if (modelsAllowed) await stage(say, "Analysis", async () => {
    const fresh = [...(await pendingAnalysisIds(MAX_ANALYSES_PER_SCAN, "ad_library")), ...(await pendingAnalysisIds(MAX_OWN_ANALYSES_PER_SCAN, "own"))];
    if (fresh.length) await say(`Analysing ${fresh.length} new camera ads (Gemini watches, Jev judges)…`);
    const a = await analyseAll(fresh, analyzeAd);

    // Old readings get Jev's v2 judgements first (text only, a fraction of a cent), so every ad
    // shares one judge for the statistics; then some are re-watched with the v2 reader.
    const v1 = await v1AnalysisIds();
    const j = await analyseAll(v1, rejudgeV1);
    const redo = await pendingReanalysisIds(MAX_REANALYSES_PER_SCAN);
    if (redo.length) await say(`Re-watching ${redo.length} older ads with the v2 reader…`);
    const r = await analyseAll(redo, analyzeAd);

    stats.analysed = a.done;
    stats.rejudged = j.done;
    stats.reanalysed = r.done;
    stats.analysisFailed = a.failed + j.failed + r.failed;
    stats.analysisCostUsd = usd(a.cost + j.cost + r.cost);
    await say(
      `Analysed ${a.done} new ads, re-judged ${j.done} old readings, re-watched ${r.done}${stats.analysisFailed ? ` (${stats.analysisFailed} failed, retried tomorrow)` : ""} — $${stats.analysisCostUsd}.`,
    );
  });

  await stage(say, "Scoring", async () => {
    const concepts = await refreshConcepts();
    stats.concepts = concepts.concepts;
    stats.multiLaunchConcepts = concepts.multiLaunch;
    const scored = await rescoreAll();
    // Own-ad families can merge through concepts, so their tiers are recomputed after them.
    await rescoreOwnAds();
    stats.judgeAfterDays = scored.judgeAfterDays;
    await say(
      `Scored ${Object.values(scored.counts).reduce((x, y) => x + y, 0)} camera ads in ${concepts.concepts} creative concepts (${concepts.multiLaunch} relaunched): ${scored.counts.winner ?? 0} winners, ${scored.counts.loser ?? 0} losers, ${scored.counts.new ?? 0} too new` +
        (scored.learned ? ` (judge-after ${scored.judgeAfterDays} days, learned from ${scored.stops} stops).` : ` (judge-after ${scored.judgeAfterDays} days until more stops are observed).`),
    );
  });

  if (modelsAllowed) await stage(say, "Teardowns", async () => {
    const t = await runTeardowns(MAX_TEARDOWNS_PER_SCAN);
    stats.teardowns = t.done;
    if (t.done) await say(`Wrote ${t.done} "why it wins" teardowns of winning ads ($${usd(t.costUsd)}).`);
  });

  if (modelsAllowed) await stage(say, "Customer voice", async () => {
    const voice = await labelCustomerVoice(MAX_VOICE_LABELS_PER_SCAN);
    stats.voiceLabeled = voice.labeled;
    if (voice.labeled) await say(`Jev labelled ${voice.labeled} customer chats with their objections and use cases ($${usd(voice.costUsd)}).`);
  });

  if (modelsAllowed) await stage(say, "Competitor profiles", async () => {
    const profiles = await refreshProfiles(MAX_PROFILES_PER_SCAN);
    stats.profiled = profiles.profiled;
    if (profiles.profiled) await say(`Rewrote ${profiles.profiled} competitor profiles ($${usd(profiles.costUsd)}).`);
  });

  await stage(say, "Meta data sources", async () => {
    const probe = await runCapabilityProbe();
    stats.sourcesBlocked = probe.blocked;
    await say(`Checked ${probe.checked} Meta data sources: ${probe.checked - probe.blocked} usable, ${probe.blocked} need setup or are unavailable.`);
  });
}
