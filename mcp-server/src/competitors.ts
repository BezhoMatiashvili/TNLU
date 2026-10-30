import { runAdvisorTurn } from "../../src/lib/competitors/advisor/agent";
import { createTurn, getThread } from "../../src/lib/competitors/advisor/threads";
import { runTool } from "../../src/lib/competitors/advisor/tools";
import { getCoverageSummary } from "../../src/lib/competitors/coverage";
import { CreditFloorError, MIN_CREDIT_USD, remainingCredit } from "../../src/lib/competitors/models";
import { prisma } from "../../src/lib/db";

/**
 * Competitor ad intelligence for the MCP server: the SAME read tools the in-app advisor uses
 * (/competitors/advisor), plus one whole advisor turn and the coverage summary. Everything here is
 * read-only except that ask_ad_advisor stores its thread like the dashboard does, so the owner can
 * reopen it at /competitors/advisor.
 */

/**
 * The advisor's texts name its tools as the in-app model knows them (list_products, offer_facts…);
 * over MCP they are competitor_list_products and so on, and a model told to call a missing tool
 * just fails.
 */
const ADVISOR_TOOL_NAMES =
  /(?<!competitor_)\b(list_products|market_overview|search_ads|get_ad|winning_patterns|own_ad_performance|customer_voice|latest_report|offer_facts|check_copy)\b/g;

export function mcpToolNames(text: string): string {
  return text.replace(ADVISOR_TOOL_NAMES, "competitor_$1");
}

/** Runs one of the advisor's tools; its output is already compact JSON meant for a model. */
export async function competitorTool(name: string, args: Record<string, unknown>) {
  const run = await runTool(name, JSON.stringify(args));
  if (!run.ok) throw new Error(mcpToolNames(run.output));
  const output = mcpToolNames(run.output);
  try {
    return JSON.parse(output) as unknown;
  } catch {
    // runTool cuts its JSON at 16,000 characters for the in-app model; say so instead of passing
    // half a JSON document off as the answer.
    return {
      cut: true,
      note: "This answer was longer than 16,000 characters and was cut — ask for less (one ad, a smaller limit).",
      text: output,
    };
  }
}

/**
 * claude.ai gives up on a tool call after 240 s and an advisor turn can take longer, so the tool
 * answers by then: a turn still running is left to finish in this process (its answer is stored
 * on the thread) and fetched with ask_ad_advisor {threadId, messageId}.
 */
const ADVISOR_WAIT_MS = 200_000;

/**
 * A full advisor turn (tool-using strategist + playbook writer + Jev truth checks). Usually 30–120
 * s. The answer is markdown with [[ad:<uuid>]] references; the playbook, when the question asked
 * for an ad, is returned in full.
 */
export async function askAdvisorTool(opts: { question?: string; productSku?: string; threadId?: string; messageId?: string }) {
  if (opts.messageId) {
    if (!opts.threadId) throw new Error("Pass the threadId that came with this messageId.");
    return advisorAnswer(opts.threadId, opts.messageId);
  }
  const question = opts.question?.trim() ?? "";
  if (question.length < 3) throw new Error("Ask a question (at least 3 characters), or pass threadId + messageId to fetch an answer.");
  if (opts.productSku && !(await prisma.product.findUnique({ where: { sku: opts.productSku }, select: { id: true } }))) {
    throw new Error(`No product with sku "${opts.productSku}" — competitor_list_products lists them. Nothing was asked.`);
  }
  // Every model call stops under the floor anyway; checking first keeps an empty failed thread out of the dashboard.
  const remaining = await remainingCredit({ fresh: true });
  if (remaining !== null && remaining < MIN_CREDIT_USD()) throw new CreditFloorError(remaining);
  const { threadId, messageId } = await createTurn({ question, threadId: opts.threadId ?? null, productSku: opts.productSku ?? null });
  const turn = runAdvisorTurn(messageId);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finished = await Promise.race([
    turn.then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), ADVISOR_WAIT_MS);
    }),
  ]);
  clearTimeout(timer);
  if (!finished) {
    turn.catch(() => {}); // the turn records its own failure on the thread
    return {
      status: "running",
      threadId,
      messageId,
      openInDashboard: `/competitors/advisor?thread=${threadId}`,
      note: "Still researching. Call ask_ad_advisor again with this threadId and messageId (no question) in a minute to get the answer.",
    };
  }
  return advisorAnswer(threadId, messageId);
}

async function advisorAnswer(threadId: string, messageId: string) {
  const view = await getThread(threadId);
  const answer = view?.messages.find((m) => m.id === messageId);
  if (!answer) throw new Error("No such advisor answer in that thread.");
  if (answer.status === "running") {
    return { status: "running", threadId, messageId, note: "Still researching — ask again in a minute." };
  }
  if (answer.status !== "done") throw new Error(answer.error ?? `The advisor turn ended as "${answer.status}".`);
  return {
    status: "done",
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
