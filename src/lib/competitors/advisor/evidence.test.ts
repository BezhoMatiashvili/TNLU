import { test } from "node:test";
import assert from "node:assert/strict";
import type { Playbook } from "@/lib/competitors/taxonomy";
import { abDecision, applyEvidence, capConfidence, conversationsPerArm, fillAbTest, recentCostPerConversation, type StatRow } from "./evidence";

test("conversations per arm ≈ 15.7 / (ln R)² (taxonomy §8 table)", () => {
  assert.equal(conversationsPerArm(2), 33);
  assert.equal(conversationsPerArm(1.5), 96);
  assert.equal(conversationsPerArm(1.4), 139);
  assert.equal(conversationsPerArm(1.3), 229);
  assert.throws(() => conversationsPerArm(1));
});

test("the 90% interval must exclude 1 before a winner is called", () => {
  // Same spend, 60 vs 30 conversations: clearly different.
  const clear = abDecision({ conversations: 60, spend: 40 }, { conversations: 30, spend: 40 });
  assert.equal(clear.winner, "a");
  assert.ok(clear.low > 1);
  // 12 vs 10 on equal spend is noise.
  assert.equal(abDecision({ conversations: 12, spend: 10 }, { conversations: 10, spend: 10 }).winner, null);
  // Cheaper conversations on B.
  assert.equal(abDecision({ conversations: 40, spend: 60 }, { conversations: 90, spend: 60 }).winner, "b");
  assert.equal(abDecision({ conversations: 0, spend: 10 }, { conversations: 5, spend: 10 }).winner, null);
});

test("recent own cost is a ratio of sums and falls back to all time", () => {
  const now = new Date("2026-09-28T00:00:00Z");
  const ads = [
    { spend: 86, conversations: 458, lastDay: "2025-01-20" },
    { spend: 55, conversations: 105, lastDay: "2026-08-01" },
    { spend: 50, conversations: 88, lastDay: "2026-07-15" },
    { spend: 42, conversations: 44, lastDay: "2026-09-10" },
    { spend: 2, conversations: 0, lastDay: "2026-09-20" },
  ];
  const recent = recentCostPerConversation(ads, now);
  assert.equal(recent.window, "recent");
  assert.equal(recent.ads, 3);
  assert.equal(recent.costPerConversation, Math.round((147 / 237) * 100) / 100);
  const fallback = recentCostPerConversation(ads.slice(0, 2), now);
  assert.equal(fallback.window, "all_time");
});

test("A/B numbers come from arithmetic and our costs, not from the model", () => {
  const ab: Playbook["abTest"] = {
    hypothesis: "h",
    variable: "hook",
    variants: [],
    metric: "cost_per_messenger_conversation",
    guardrail: "orders per 10 conversations",
    minConversationsPerVariant: 20,
    budgetPerVariant: 5,
    maxDays: 90,
    decisionRule: "r",
  };
  const filled = fillAbTest(ab, { costPerConversation: 0.62 });
  assert.equal(filled.minConversationsPerVariant, 96);
  assert.equal(filled.budgetPerVariant, Math.ceil(96 * 0.62));
  assert.equal(filled.maxDays, 28);
  assert.equal(fillAbTest(ab, { costPerConversation: null }).budgetPerVariant, null);
});

const row = (key: string, p: Partial<StatRow>): StatRow => ({ key, label: key, winnersK: 3, winnersN: 5, othersK: 2, othersN: 9, diffPts: 38, distinct: 1, grade: "anecdotal", ...p });

test("evidence numbers are overwritten by statKey and strength is capped by the grade", () => {
  const rows: Playbook["evidence"] = [
    { statKey: "discount_anchor", finding: "Winners show -50%", source: "competitors", winnersK: 99, winnersN: 100, othersK: 1, othersN: 100, distinctSources: 9, strength: "strong", exampleAdIds: [] },
    { statKey: "hook_problem_or_question", finding: "Problem hooks win", source: "own_ads", winnersK: 9, winnersN: 9, othersK: 0, othersN: 9, distinctSources: 5, strength: "strong", exampleAdIds: [] },
    { statKey: "made_up_key", finding: "x", source: "competitors", winnersK: 5, winnersN: 5, othersK: 0, othersN: 5, distinctSources: 3, strength: "moderate", exampleAdIds: [] },
    { statKey: null, finding: "Prepayment is the top objection", source: "customer_objections", winnersK: 1, winnersN: 2, othersK: null, othersN: null, distinctSources: null, strength: "strong", exampleAdIds: [] },
    { statKey: "vertical", finding: "both", source: "both", winnersK: 1, winnersN: 1, othersK: 1, othersN: 1, distinctSources: 1, strength: "strong", exampleAdIds: [] },
  ];
  const out = applyEvidence(rows, {
    competitors: [row("discount_anchor", { winnersK: 4, winnersN: 5, grade: "anecdotal" }), row("vertical", { grade: "moderate", diffPts: 30 })],
    own: [row("hook_problem_or_question", { winnersK: 4, winnersN: 6, othersK: 1, othersN: 8, grade: "weak", distinct: 4 }), row("vertical", { grade: "moderate", diffPts: -25 })],
  });
  assert.deepEqual([out[0]!.winnersK, out[0]!.winnersN, out[0]!.distinctSources, out[0]!.strength], [4, 5, 1, "anecdotal"]);
  assert.deepEqual([out[1]!.winnersK, out[1]!.othersN, out[1]!.strength], [4, 8, "weak"]);
  assert.deepEqual([out[2]!.winnersK, out[2]!.strength], [null, "anecdotal"]);
  assert.deepEqual([out[3]!.winnersK, out[3]!.strength], [null, "weak"]);
  assert.equal(out[4]!.strength, "anecdotal", "sources that disagree are anecdotal");
  assert.equal(capConfidence("high", out), "low");
  assert.equal(capConfidence("high", [{ ...out[0]!, strength: "moderate" }]), "medium");
});
