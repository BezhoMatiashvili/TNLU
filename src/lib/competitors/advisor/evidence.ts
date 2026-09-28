import type { Playbook } from "@/lib/competitors/taxonomy";

/**
 * The numbers side of the advisor and the pre-flight checker, as pure functions: evidence grades,
 * the caps that stop a model from calling 2-vs-3 ads "strong", and the A/B-test arithmetic
 * (taxonomy §5.3.4 and §8). Models write words; these decide every number that reaches the owner.
 */

export type Grade = "strong" | "moderate" | "weak" | "anecdotal";
export const GRADE_RANK: Record<Grade, number> = { anecdotal: 0, weak: 1, moderate: 2, strong: 3 };

/**
 * One STATS feature compared between winners and the rest, as the insights module computed it
 * (after family dedup and advertiser clustering). Adapted from D's InsightStats rows in stats.ts.
 */
export type StatRow = {
  key: string;
  label: string;
  winnersK: number;
  winnersN: number;
  othersK: number;
  othersN: number;
  /** Winners' share minus the others' share, in percentage points. */
  diffPts: number;
  /** Distinct advertisers (competitors) or creative families (own) among the feature-holding winners. */
  distinct: number | null;
  grade: Grade;
};

export const minGrade = (a: Grade, b: Grade): Grade => (GRADE_RANK[a] <= GRADE_RANK[b] ? a : b);

type Evidence = Playbook["evidence"][number];

/**
 * Overwrites every number a model put in the playbook's evidence rows with the counted ones, looked
 * up by statKey, and caps each row's strength at its computed grade. A statKey the stats do not know
 * (or evidence without one) keeps no numbers and is at most "weak" (customer objections) or
 * "anecdotal" (one teardown is one ad).
 */
export function applyEvidence(rows: Evidence[], stats: { competitors: StatRow[]; own: StatRow[] }): Evidence[] {
  const comp = new Map(stats.competitors.map((r) => [r.key, r]));
  const own = new Map(stats.own.map((r) => [r.key, r]));
  return rows.map((row) => {
    const pick = row.statKey
      ? row.source === "own_ads"
        ? own.get(row.statKey)
        : row.source === "competitors"
          ? comp.get(row.statKey)
          : row.source === "both"
            ? bestOf(comp.get(row.statKey), own.get(row.statKey))
            : undefined
      : undefined;
    if (!pick) {
      const cap: Grade = row.source === "customer_objections" ? "weak" : "anecdotal";
      return { ...row, winnersK: null, winnersN: null, othersK: null, othersN: null, distinctSources: null, strength: minGrade(row.strength, cap) };
    }
    let grade = pick.grade;
    // "both" is only as strong as the agreement: if the two sources point opposite ways, it is anecdotal.
    if (row.source === "both") {
      const c = comp.get(row.statKey!);
      const o = own.get(row.statKey!);
      if (c && o && Math.sign(c.diffPts) !== Math.sign(o.diffPts)) grade = "anecdotal";
    }
    return {
      ...row,
      winnersK: pick.winnersK,
      winnersN: pick.winnersN,
      othersK: pick.othersK,
      othersN: pick.othersN,
      distinctSources: pick.distinct,
      strength: minGrade(row.strength, grade),
    };
  });
}

/** The better-graded of two rows; a tie goes to our own ads (real money beats inferred behaviour). */
export function bestOf(comp: StatRow | undefined, own: StatRow | undefined): StatRow | undefined {
  if (!comp) return own;
  if (!own) return comp;
  return GRADE_RANK[own.grade] >= GRADE_RANK[comp.grade] ? own : comp;
}

/** Overall confidence can never exceed what the best evidence row supports. */
export function capConfidence(confidence: Playbook["confidence"], rows: Evidence[]): Playbook["confidence"] {
  const best = Math.max(-1, ...rows.map((r) => GRADE_RANK[r.strength]));
  const cap: Playbook["confidence"] = best >= GRADE_RANK.strong ? "high" : best >= GRADE_RANK.moderate ? "medium" : "low";
  const rank = { low: 0, medium: 1, high: 2 } as const;
  return rank[confidence] <= rank[cap] ? confidence : cap;
}

// ─── A/B test arithmetic (taxonomy §8) ───────────────────────────────────────────────────

const Z_ALPHA = 1.959964; // two-sided α = 0.05
const Z_POWER = 0.841621; // 80 % power
const Z_90 = 1.644854; // the decision rule's 90 % interval

/**
 * Conversations each arm needs to detect a `ratio`× difference in conversations per unit of spend.
 * At equal spend the counts are Poisson, so Var(ln ratio) ≈ 1/c₁ + 1/c₂ = 2/c, giving
 * c = 2(z_α/2 + z_β)² / (ln R)² ≈ 15.7 / (ln R)²: 2× → 33, 1.5× → 96, 1.4× → 139, 1.3× → 229.
 */
export function conversationsPerArm(ratio: number): number {
  if (!(ratio > 1)) throw new RangeError("The effect to detect must be a ratio above 1.");
  return Math.ceil((2 * (Z_ALPHA + Z_POWER) ** 2) / Math.log(ratio) ** 2);
}

/** The effect the playbook plans for by default: 1.5× — big enough to matter, small enough to afford. */
export const DEFAULT_DETECTABLE_RATIO = 1.5;

export type ArmResult = { conversations: number; spend: number };

/**
 * Decision rule: the 90 % interval of ln((c₁/s₁)/(c₂/s₂)) = ±1.645·√(1/c₁ + 1/c₂) must exclude 0.
 * Otherwise there is no detectable difference and the cheaper-to-make variant should be kept.
 */
export function abDecision(a: ArmResult, b: ArmResult): { ratio: number; low: number; high: number; winner: "a" | "b" | null } {
  if (a.conversations <= 0 || b.conversations <= 0 || a.spend <= 0 || b.spend <= 0) {
    return { ratio: Number.NaN, low: Number.NaN, high: Number.NaN, winner: null };
  }
  const ln = Math.log(a.conversations / a.spend / (b.conversations / b.spend));
  const half = Z_90 * Math.sqrt(1 / a.conversations + 1 / b.conversations);
  const low = Math.exp(ln - half);
  const high = Math.exp(ln + half);
  return { ratio: Math.exp(ln), low, high, winner: low > 1 ? "a" : high < 1 ? "b" : null };
}

/**
 * What our own recent conversations cost: total spend ÷ total conversations of own ads that ran in
 * the last `recentDays` (all-time when fewer than `minAds` did). A ratio of sums, not a mean of
 * ratios, so a $2 ad with 1 conversation cannot swing it.
 */
export function recentCostPerConversation(
  ads: { spend: number; conversations: number; lastDay: string | null }[],
  now = new Date(),
  recentDays = 180,
  minAds = 3,
): { costPerConversation: number | null; ads: number; conversations: number; window: "recent" | "all_time" } {
  const cutoff = now.getTime() - recentDays * 86_400_000;
  const withConv = ads.filter((a) => a.spend > 0 && a.conversations > 0);
  const recent = withConv.filter((a) => a.lastDay && new Date(a.lastDay).getTime() >= cutoff);
  const pool = recent.length >= minAds ? recent : withConv;
  const spend = pool.reduce((s, a) => s + a.spend, 0);
  const conversations = pool.reduce((s, a) => s + a.conversations, 0);
  return {
    costPerConversation: conversations ? Math.round((spend / conversations) * 100) / 100 : null,
    ads: pool.length,
    conversations,
    window: pool === recent ? "recent" : "all_time",
  };
}

/** Fills the playbook's A/B numbers from arithmetic and our own cost, never from the model. */
export function fillAbTest(
  ab: Playbook["abTest"],
  cost: { costPerConversation: number | null },
  ratio = DEFAULT_DETECTABLE_RATIO,
): Playbook["abTest"] {
  const min = conversationsPerArm(ratio);
  return {
    ...ab,
    metric: "cost_per_messenger_conversation",
    minConversationsPerVariant: min,
    budgetPerVariant: cost.costPerConversation !== null ? Math.ceil(min * cost.costPerConversation) : null,
    maxDays: Math.min(Math.max(Math.round(ab.maxDays) || 14, 5), 28),
  };
}
