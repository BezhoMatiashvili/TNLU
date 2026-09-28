import { STATS_FEATURES, type PreflightReport, type StatsFeatureKey } from "@/lib/competitors/taxonomy";
import { GRADE_RANK, bestOf, type Grade, type StatRow } from "@/lib/competitors/advisor/evidence";

/**
 * The pre-flight scorecard's arithmetic (taxonomy §7), pure so every rule is unit-tested: statuses
 * from the draft's STATS vector against the winning profile, rules R1–R9, the weighted score, the
 * verdict, and feature-vector similarity for "nearest winners". A model only words the result.
 */

export type Features = Partial<Record<StatsFeatureKey, boolean>>;
type Check = PreflightReport["checks"][number];
export type CheckRow = Omit<Check, "fix"> & { fix: string | null; blocker: boolean; rule: string | null };

const CATEGORY: Record<StatsFeatureKey, Check["category"]> = {
  hook_caught_on_camera: "hook",
  hook_problem_or_question: "hook",
  hook_seller_or_unboxing: "hook",
  thumb_stop_high: "hook",
  product_by_3s: "hook",
  face_first_2s: "hook",
  shows_app_live_view: "demo",
  shows_real_footage: "demo",
  autonomy_message: "message",
  fear_driver: "message",
  price_shown: "offer",
  price_on_request: "offer",
  discount_anchor: "offer",
  gift_or_bundle: "offer",
  cod_or_inspect: "trust",
  messenger_channel: "offer",
  human_voice: "format",
  repurposed_foreign: "format",
  vertical: "format",
  long_video_gt_30s: "format",
  sound_off_ok: "format",
  fast_pacing: "format",
};

/** A difference smaller than this is not a direction worth steering a draft by (taxonomy §7.4). */
export const NEUTRAL_BELOW_PTS = 15;

const share = (k: number, n: number) => (n ? Math.round((k / n) * 100) : 0);
const describeRow = (r: StatRow, source: string) =>
  `${source}: winners ${r.winnersK}/${r.winnersN} (${share(r.winnersK, r.winnersN)}%) vs others ${r.othersK}/${r.othersN} (${share(r.othersK, r.othersN)}%), ${r.grade}${r.distinct !== null ? `, ${r.distinct} distinct ${source === "own ads" ? "families" : "advertisers"}` : ""}`;

/**
 * One row per STATS feature that the stats know. The better-graded source decides the direction
 * (a tie goes to our own ads); anecdotal evidence, a gap under 15 points, or two sources pointing
 * opposite ways leave the row neutral — shown, but not scored.
 */
export function featureChecks(draft: Features, comp: StatRow[], own: StatRow[]): CheckRow[] {
  const byComp = new Map(comp.map((r) => [r.key, r]));
  const byOwn = new Map(own.map((r) => [r.key, r]));
  const rows: CheckRow[] = [];
  for (const key of Object.keys(STATS_FEATURES) as StatsFeatureKey[]) {
    const c = byComp.get(key);
    const o = byOwn.get(key);
    if (!c && !o) continue;
    const value = draft[key];
    const deciding = bestOf(c, o)!;
    const base: CheckRow = {
      statKey: key,
      category: CATEGORY[key],
      status: "neutral",
      ours: value === undefined ? "not measurable on this draft" : value ? `yes — ${STATS_FEATURES[key].label}` : `no — ${STATS_FEATURES[key].label}`,
      winnersK: c?.winnersK ?? null,
      winnersN: c?.winnersN ?? null,
      othersK: c?.othersK ?? null,
      othersN: c?.othersN ?? null,
      ownEvidence: o ? describeRow(o, "own ads") : null,
      evidenceGrade: deciding.grade,
      fix: null,
      priority: "p3",
      blocker: false,
      rule: null,
    };
    if (value === undefined) {
      rows.push({ ...base, status: "not_applicable" });
      continue;
    }
    const disagree = c && o && c.grade !== "anecdotal" && o.grade !== "anecdotal" && Math.sign(c.diffPts) !== Math.sign(o.diffPts);
    if (deciding.grade === "anecdotal" || Math.abs(deciding.diffPts) < NEUTRAL_BELOW_PTS || disagree) {
      rows.push(base);
      continue;
    }
    const favoured = deciding.diffPts > 0;
    const match = value === favoured;
    rows.push({
      ...base,
      status: match ? "match" : "miss",
      priority: match ? "p3" : GRADE_RANK[deciding.grade] >= GRADE_RANK.moderate ? "p1" : "p2",
    });
  }
  return rows;
}

export type RuleInput = {
  /** JEV_TRUTH on the draft with OfferFacts; null if the check could not run. */
  truth: { unsupportedClaim: number; borrowsOtherProduct: number; unconfirmedTerm: number } | null;
  hasMedia: boolean;
  isVideo: boolean;
  productInFirst3s: number | null;
  /** Measured aspect 9:16 / 4:5 (ffmpeg or the thumbnail); null when unmeasured. */
  vertical: boolean | null;
  soundOffClear: number | null;
  ctaClarity: number | null;
  nativeGeorgianQuality: number | null;
  languageIssues: number;
  messenger: boolean;
  otherBrands: string[];
  unverifiableRatings: string[];
  sensationalBeforeAfter: boolean;
};

const rule = (rule: string, category: Check["category"], pass: boolean | null, p: { ours: string; fix: string; priority: Check["priority"]; blocker?: boolean }): CheckRow => ({
  statKey: rule,
  category,
  status: pass === null ? "not_applicable" : pass ? "match" : p.blocker ? "risk" : "miss",
  ours: p.ours,
  winnersK: null,
  winnersN: null,
  othersK: null,
  othersN: null,
  ownEvidence: null,
  evidenceGrade: "rule",
  fix: pass === false ? p.fix : null,
  priority: pass === false ? p.priority : "p3",
  blocker: pass === false && Boolean(p.blocker),
  rule,
});

/** Hard rules and best practice, R1–R9. R1, R2 and R9 block the ad outright. */
export function ruleChecks(x: RuleInput): CheckRow[] {
  const t = x.truth;
  const rows = [
    rule("R1_truth", "truth", t ? t.unsupportedClaim < 0.5 && t.borrowsOtherProduct < 0.5 : null, {
      ours: t ? `unsupported claim ${pct(t.unsupportedClaim)}, borrowed feature ${pct(t.borrowsOtherProduct)}` : "truth check did not run",
      fix: "Remove or rewrite every claim our product facts do not back.",
      priority: "p1",
      blocker: true,
    }),
    rule("R2_unconfirmed_term", "truth", t ? t.unconfirmedTerm < 0.5 : null, {
      ours: t ? `relies on an unconfirmed term ${pct(t.unconfirmedTerm)}` : "truth check did not run",
      fix: "Drop terms the owner has not confirmed (e.g. pay on delivery outside Tbilisi) until they are confirmed.",
      priority: "p1",
      blocker: true,
    }),
    rule("R3_product_by_3s", "hook", x.hasMedia && x.productInFirst3s !== null ? x.productInFirst3s >= 0.5 : null, {
      ours: x.productInFirst3s === null ? "no creative to judge" : `product visible by 3s: ${pct(x.productInFirst3s)}`,
      fix: "Show the camera itself within the first 3 seconds.",
      priority: "p1",
    }),
    rule("R4_vertical", "format", x.hasMedia ? x.vertical : null, {
      ours: x.vertical === null ? "aspect not measured" : x.vertical ? "vertical (9:16 or 4:5)" : "not vertical",
      fix: "Export a 9:16 (Reels/Stories) or 4:5 (feed) version.",
      priority: "p2",
    }),
    rule("R5_sound_off", "format", x.isVideo && x.soundOffClear !== null ? x.soundOffClear >= 0.5 : null, {
      ours: x.soundOffClear === null ? "not a video" : `clear with sound off: ${pct(x.soundOffClear)}`,
      fix: "Add captions or on-screen text that carry the product, the benefit and the next step.",
      priority: "p2",
    }),
    rule("R6_cta_clarity", "offer", x.ctaClarity !== null ? x.ctaClarity >= 2 : null, {
      ours: x.ctaClarity === null ? "not judged" : `CTA clarity ${x.ctaClarity.toFixed(1)} / 3`,
      fix: "One action on one channel: tell people exactly what to write in Messenger.",
      priority: "p1",
    }),
    rule("R7_native_georgian", "language", x.nativeGeorgianQuality !== null ? x.nativeGeorgianQuality >= 2 && x.languageIssues === 0 : null, {
      ours: x.nativeGeorgianQuality === null ? "not judged" : `native Georgian ${x.nativeGeorgianQuality.toFixed(1)} / 3, ${x.languageIssues} language issue(s)`,
      fix: "Fix the spelling and calques listed under language fixes.",
      priority: "p2",
    }),
    rule("R8_messenger", "offer", x.messenger, {
      ours: x.messenger ? "sends people to Messenger" : "does not send people to Messenger",
      fix: "Use the Send Message button and say what to write — our sales close in Messenger.",
      priority: "p1",
    }),
    rule("R9_policy", "policy", x.otherBrands.length === 0 && x.unverifiableRatings.length === 0 && !x.sensationalBeforeAfter, {
      ours:
        [
          x.otherBrands.length ? `another brand visible: ${x.otherBrands.join(", ")}` : null,
          x.unverifiableRatings.length ? `unverifiable rating/review: ${x.unverifiableRatings.join(", ")}` : null,
          x.sensationalBeforeAfter ? "sensational before/after" : null,
        ]
          .filter(Boolean)
          .join("; ") || "no other brand, no unverifiable ratings",
      fix: "Remove other brands' logos or app screens and any rating we cannot prove.",
      priority: "p1",
      blocker: true,
    }),
  ];
  return rows;
}

function pct(p: number): string {
  return `${Math.round(p * 100)}%`;
}

export const WEIGHT: Record<Grade | "rule", number> = { strong: 3, moderate: 2, weak: 1, rule: 2, anecdotal: 0.5 };

/**
 * score = Σ w·match / Σ w over the scored rows (match, miss, risk). Verdict: blocked on a failed
 * R1/R2/R9 or any truth issue; fix_first on any p1 miss; else ready.
 */
export function scoreChecks(rows: CheckRow[], truthIssues = 0): { scorePct: number; verdict: PreflightReport["verdict"] } {
  let total = 0;
  let matched = 0;
  for (const r of rows) {
    if (r.status !== "match" && r.status !== "miss" && r.status !== "risk") continue;
    const w = WEIGHT[r.evidenceGrade];
    total += w;
    if (r.status === "match") matched += w;
  }
  const scorePct = total ? Math.round((matched / total) * 100) : 0;
  const blocked = truthIssues > 0 || rows.some((r) => r.blocker && r.status !== "match" && r.status !== "not_applicable");
  const fixFirst = rows.some((r) => (r.status === "miss" || r.status === "risk") && r.priority === "p1");
  return { scorePct, verdict: blocked ? "blocked" : fixFirst ? "fix_first" : "ready" };
}

/**
 * Jaccard similarity over the boolean features BOTH vectors measured: |both yes| / |either yes|.
 * `differs` lists the features the two measured differently.
 */
export function similarity(a: Features, b: Features): { score: number; shared: StatsFeatureKey[]; differs: StatsFeatureKey[] } {
  const keys = (Object.keys(a) as StatsFeatureKey[]).filter((k) => b[k] !== undefined);
  const either = keys.filter((k) => a[k] || b[k]);
  const shared = keys.filter((k) => a[k] && b[k]);
  return { score: either.length ? shared.length / either.length : 0, shared, differs: keys.filter((k) => a[k] !== b[k]) };
}

export type Candidate = { id: string; adArchiveId: string; features: Features; family: string | null };

/** The top `n` by similarity, with a 0.2 bonus for the same product family (taxonomy §7.6). */
export function nearest<T extends Candidate>(draft: Features, draftFamily: string | null, candidates: T[], n = 3): (T & { similarityPct: number; shared: StatsFeatureKey[]; differs: StatsFeatureKey[] })[] {
  const scored = candidates.map((c) => {
    const s = similarity(draft, c.features);
    const rank = s.score + (draftFamily && c.family === draftFamily ? 0.2 : 0);
    return { rank, row: { ...c, similarityPct: Math.round(Math.min(1, rank) * 100), shared: s.shared, differs: s.differs } };
  });
  return scored
    .sort((x, y) => y.rank - x.rank)
    .slice(0, n)
    .map((s) => s.row);
}
