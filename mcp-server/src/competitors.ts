import { runAdvisorTurn } from "../../src/lib/competitors/advisor/agent";
import { createTurn, getThread } from "../../src/lib/competitors/advisor/threads";
import { runTool } from "../../src/lib/competitors/advisor/tools";
import { getCoverageSummary } from "../../src/lib/competitors/coverage";

/**
 * Competitor ad intelligence for the MCP server: the SAME read tools the in-app advisor uses
 * (/competitors/advisor), plus one whole advisor turn and the coverage summary. Everything here is
 * read-only except that ask_ad_advisor stores its thread like the dashboard does, so the owner can
 * reopen it at /competitors/advisor.
 */

/** Runs one of the advisor's tools; its output is already compact JSON meant for a model. */
export async function competitorTool(name: string, args: Record<string, unknown>) {
  const run = await runTool(name, JSON.stringify(args));
  if (!run.ok) throw new Error(run.output);
  try {
    return JSON.parse(run.output) as unknown;
  } catch {
    return run.output;
  }
}

/**
 * A full advisor turn (tool-using strategist + playbook writer + Jev truth checks), awaited. Takes
 * 30–120 s. The answer is markdown with [[ad:<uuid>]] references; the playbook, when the question
 * asked for an ad, is returned in full.
 */
export async function askAdvisorTool(opts: { question: string; productSku?: string; threadId?: string }) {
  const { threadId, messageId } = await createTurn({ question: opts.question, threadId: opts.threadId ?? null, productSku: opts.productSku ?? null });
  await runAdvisorTurn(messageId);
  const view = await getThread(threadId);
  const answer = view?.messages.find((m) => m.id === messageId);
  if (!answer) throw new Error("The advisor turn disappeared.");
  if (answer.status !== "done") throw new Error(answer.error ?? `The advisor turn ended as "${answer.status}".`);
  return {
    threadId,
    openInDashboard: `/competitors/advisor?thread=${threadId}`,
    answer: answer.content,
    playbook: answer.playbook,
    truthChecks: answer.checks,
    model: answer.model,
    costUsd: answer.costUsd,
  };
}

export async function coverageTool() {
  const summary = await getCoverageSummary();
  const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
  return {
    totals: summary.totals,
    pages: summary.pages.map((p) => ({ ...p, lastCompleteAt: day(p.lastCompleteAt) })),
    keywords: summary.keywords.map((k) => ({ ...k, lastRunAt: day(k.lastRunAt) })),
  };
}
