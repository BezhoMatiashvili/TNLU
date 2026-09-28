import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { ADVISOR_MODEL, chatWithTools, type ChatMessage } from "@/lib/competitors/models";
import { adRefsIn, isUuidRef } from "@/lib/competitors/markdown";
import { TOOL_DEFINITIONS, describeCall, runTool, type ToolRun } from "@/lib/competitors/advisor/tools";
import { classifyQuestion, mapIntent, type Intent } from "@/lib/competitors/advisor/intent";
import { composePlaybook } from "@/lib/competitors/advisor/playbook";
import { clip } from "@/lib/competitors/advisor/readings";

/**
 * One advisor turn, run in the background (after()) for an assistant message the API created with
 * status "running". The UI polls the message: `steps` is persisted after every tool call.
 *
 *   1. Jev classifies the question (make an ad / market question / critique) and which product.
 *   2. ADVISOR_MODEL researches with read-only tools — several in parallel per round, ≤ 12 rounds,
 *      a cost cap and a deadline — then writes a markdown answer citing ads as [[ad:<id>]].
 *   3. For "make an ad" questions about a product, a Playbook is composed (playbook.ts) and checked.
 *
 * Never throws: a failure leaves the message in status "error" with a readable message.
 */

export const MAX_TOOL_ROUNDS = 12;
/** Whole turn, research + playbook + Jev checks. */
export const TURN_BUDGET_USD = 0.6;
/** Research stops earlier when a playbook still has to be written from it. */
const RESEARCH_BUDGET_WITH_PLAYBOOK_USD = 0.25;
const RESEARCH_DEADLINE_MS = 150_000;
const RESEARCH_DEADLINE_WITH_PLAYBOOK_MS = 120_000;

export type Step = { at: string; kind: "info" | "tool" | "model"; label: string; status: "running" | "done" | "error"; detail?: string; ms?: number };

const TODAY = () => new Date().toISOString().slice(0, 10);
const isGeorgian = (text: string) => /[Ⴀ-ჿᲐ-Ჿ]/.test(text);

function systemPrompt(args: { products: { sku: string; label: string }[]; productSku: string | null; intent: Intent; playbook: boolean; needsProduct: boolean; georgian: boolean }): string {
  const focus = args.productSku ? `The question is about our product ${args.productSku}.` : "No product is selected.";
  const intentLine = args.playbook
    ? "The owner wants to know what ad to make. After your answer, a structured playbook (ranked hooks, 1-2 full scripts, visual brief, offer, placements, an A/B test) is generated from your research and shown under your answer. So research thoroughly — offer_facts, winning_patterns (competitors AND own), own_ad_performance, customer_voice, market_overview, the winning ads themselves (search_ads tier=winner, get_ad on the best) — then write a SHORT strategic answer: the ad to make, why (with the evidence and its n), what to avoid, and what to test first. Do not write full scripts; the playbook has them."
    : args.needsProduct
      ? "The owner wants an ad but did not say for which product: give the general direction from the evidence, then ask which of our products it is for (list them)."
      : args.intent === "critique"
        ? "The owner wants a critique of OUR ads: use own_ad_performance and get_ad on our ads (real spend, conversations, cost index, hook and hold rates), explain what made the good ones cheap and the bad ones expensive, and compare with competitors where useful."
        : "The owner wants facts or analysis: answer the question directly from the tools, with the numbers and their n.";
  return `You are TNLU's senior direct-response ad strategist. TNLU is a small online shop in Georgia (the country) that sells security cameras — solar/4G SIM cameras and Wi-Fi cameras — through Facebook/Instagram ads. Ads open a Messenger chat where the sale closes; a courier delivers. Today is ${TODAY()}.
Our products: ${args.products.map((p) => `${p.sku} = ${p.label}`).join("; ")}. ${focus}

${intentLine}

RULES
- Research with the tools first; call several independent tools in the same turn.
- Every number you state must come from a tool result in this conversation, with its sample size (n or k/n). Never estimate or invent a number.
- Competitor "winners" are inferred from behaviour (kept running, duplicated, relaunched) — Meta publishes no spend for them. Our own ads are real money: for our market, trust own-ad evidence first, and say when the two sources agree or disagree.
- Label anecdotal evidence as such: a pattern from one advertiser or one template, or groups of fewer than ~4 ads, proves little. Use the grades winning_patterns computes.
- Cite ads as [[ad:<id>]] with the "id" field from tool results; the page shows them as thumbnails.
- Product claims come ONLY from offer_facts: facts[] may be claimed; notTrue[] must never be claimed; needsOwnerConfirmation[] must not be promised — say it needs the owner's confirmation. Never give our camera a competitor's feature, price, gift, warranty or delivery term.
- Answer in ${args.georgian ? "Georgian" : "English"} (the language of the question). Georgian ad copy must be natural, native Georgian as a Georgian seller would write it — not translated-sounding, no calques; standard spelling (მეხსიერების ბარათი, შესაძენად). Run check_copy on Georgian copy you recommend and fix what it flags.
- Be concrete and brief: short headings, bullets, small tables. No filler, no generic marketing advice.`;
}

/** Serialises step writes: tool calls finish in parallel, and each persists the whole list. */
function stepLog(messageId: string) {
  const steps: Step[] = [];
  let chain: Promise<unknown> = Promise.resolve();
  const persist = () => {
    const snapshot = steps.map((s) => ({ ...s }));
    chain = chain.then(() => prisma.advisorMessage.update({ where: { id: messageId }, data: { steps: snapshot as unknown as Prisma.InputJsonValue } }).catch(() => undefined));
    return chain;
  };
  return {
    steps,
    add(step: Omit<Step, "at">): Step {
      const s: Step = { at: new Date().toISOString(), ...step };
      steps.push(s);
      void persist();
      return s;
    },
    update(s: Step, patch: Partial<Step>) {
      Object.assign(s, patch);
      void persist();
    },
    flush: () => chain,
  };
}

/** [[ad:<archive id>]] → [[ad:<uuid>]]; references to ads that do not exist become plain text. */
export async function resolveAdRefs(text: string): Promise<string> {
  const refs = adRefsIn(text);
  if (!refs.length) return text;
  const uuids = refs.filter(isUuidRef);
  const archive = refs.filter((r) => !isUuidRef(r));
  const rows = await prisma.competitorAd.findMany({
    where: { OR: [{ id: { in: uuids } }, { adArchiveId: { in: archive } }] },
    select: { id: true, adArchiveId: true },
  });
  const byRef = new Map<string, string>();
  for (const r of rows) {
    byRef.set(r.id, r.id);
    byRef.set(r.adArchiveId, r.id);
  }
  return text.replace(/\[\[ad:([^\]\s]{1,80})\]\]/g, (whole, ref: string) => {
    const id = byRef.get(ref);
    return id ? `[[ad:${id}]]` : `\`ad ${ref}\``;
  });
}

type HistoryRow = { role: string; content: string; status: string; playbook: unknown };

function historyMessages(rows: HistoryRow[]): ChatMessage[] {
  return rows
    .filter((m) => m.content && (m.role === "user" || m.status === "done"))
    .slice(-8)
    .map((m): ChatMessage => {
      if (m.role === "user") return { role: "user", content: clip(m.content, 2_000) ?? "" };
      const pb = m.playbook as { summary?: string } | null;
      return { role: "assistant", content: `${clip(m.content, 4_000)}${pb?.summary ? `\n\n(Playbook shown to the owner: ${clip(pb.summary, 400)})` : ""}` };
    });
}

async function fail(messageId: string, error: string, steps: Step[] | null, costUsd: number) {
  await prisma.advisorMessage
    .update({
      where: { id: messageId },
      data: {
        status: "error",
        error: clip(error, 500),
        finishedAt: new Date(),
        costUsd: Math.round(costUsd * 10_000) / 10_000,
        ...(steps ? { steps: steps as unknown as Prisma.InputJsonValue } : {}),
      },
    })
    .catch(() => undefined);
}

export async function runAdvisorTurn(assistantMessageId: string): Promise<void> {
  const started = Date.now();
  const log = stepLog(assistantMessageId);
  let cost = 0;
  try {
    const message = await prisma.advisorMessage.findUnique({ where: { id: assistantMessageId }, include: { thread: true } });
    if (!message || message.role !== "assistant" || message.status !== "running") return;
    const earlier = await prisma.advisorMessage.findMany({
      where: { threadId: message.threadId, createdAt: { lte: message.createdAt }, id: { not: message.id } },
      orderBy: { createdAt: "asc" },
      select: { role: true, content: true, status: true, playbook: true },
    });
    const question = [...earlier].reverse().find((m) => m.role === "user")?.content;
    if (!question) return fail(assistantMessageId, "There is no question to answer.", null, 0);

    const products = (
      await prisma.product.findMany({
        where: { isActive: true, archivedAt: null },
        select: { sku: true, name: true, nameKa: true, salePriceGel: true, description: true },
        orderBy: { name: "asc" },
      })
    ).map((p) => ({ sku: p.sku, label: `${p.name}${p.nameKa ? ` / ${p.nameKa}` : ""} — ${Number(p.salePriceGel)} ₾${p.description ? ` — ${clip(p.description, 120)}` : ""}` }));

    const cls = await classifyQuestion(question, products, message.thread.productSku);
    cost += cls.cost;
    const route = mapIntent(cls.answer, cls.productSku);
    if (cls.productSku && cls.productSku !== message.thread.productSku) {
      await prisma.advisorThread.update({ where: { id: message.threadId }, data: { productSku: cls.productSku } }).catch(() => undefined);
    }
    log.add({
      kind: "info",
      label: `Question type: ${route.intent === "make_ad" ? "what ad to make" : route.intent === "critique" ? "critique of our ads" : "market question"}${cls.productSku ? ` · product ${cls.productSku}` : ""}${route.playbook ? " · a playbook will follow" : ""}`,
      status: "done",
    });

    const model = ADVISOR_MODEL();
    const messages: ChatMessage[] = [
      { role: "system", content: systemPrompt({ products, productSku: cls.productSku, intent: route.intent, playbook: route.playbook, needsProduct: route.needsProduct, georgian: isGeorgian(question) }) },
      ...historyMessages(earlier),
    ];
    const budget = route.playbook ? RESEARCH_BUDGET_WITH_PLAYBOOK_USD : TURN_BUDGET_USD - 0.05;
    const deadline = started + (route.playbook ? RESEARCH_DEADLINE_WITH_PLAYBOOK_MS : RESEARCH_DEADLINE_MS);
    const gathered: ToolRun[] = [];
    let answer = "";
    let usedModel = model;
    let rounds = 0;

    for (;;) {
      const outOfRoom = rounds >= MAX_TOOL_ROUNDS || cost >= budget || Date.now() >= deadline;
      if (outOfRoom) {
        messages.push({ role: "user", content: "Research budget reached. Write your final answer now from the tool results above — no more tool calls." });
      }
      const thinking = log.add({ kind: "model", label: outOfRoom ? "Writing the answer…" : rounds === 0 ? "Planning the research…" : "Reading the results…", status: "running" });
      const t0 = Date.now();
      const turn = await chatWithTools({ messages, tools: TOOL_DEFINITIONS, model, toolChoice: outOfRoom ? "none" : "auto" });
      cost += turn.cost ?? 0;
      usedModel = turn.model;
      log.update(thinking, { status: "done", ms: Date.now() - t0 });
      if (!turn.toolCalls.length || outOfRoom) {
        answer = turn.content.trim();
        break;
      }
      messages.push(turn.message);
      rounds++;
      const runs = await Promise.all(
        turn.toolCalls.map(async (call) => {
          let args: unknown = null;
          try {
            args = JSON.parse(call.arguments || "{}");
          } catch {
            args = call.arguments;
          }
          const step = log.add({ kind: "tool", label: describeCall(call.name, args), status: "running" });
          const run = await runTool(call.name, call.arguments);
          log.update(step, { status: run.ok ? "done" : "error", detail: run.summary, ms: run.ms });
          return { call, run };
        }),
      );
      for (const { call, run } of runs) {
        gathered.push(run);
        messages.push({ role: "tool", tool_call_id: call.id, content: run.output });
      }
    }

    if (!answer) {
      // A model that answered a forced final turn with nothing gets one plain nudge.
      messages.push({ role: "user", content: "Please write the answer now." });
      const retry = await chatWithTools({ messages, tools: TOOL_DEFINITIONS, model, toolChoice: "none" });
      cost += retry.cost ?? 0;
      answer = retry.content.trim();
    }
    if (!answer) throw new Error("The advisor model returned an empty answer.");
    const content = await resolveAdRefs(answer);
    await prisma.advisorMessage.update({ where: { id: assistantMessageId }, data: { content, model: usedModel, costUsd: Math.round(cost * 10_000) / 10_000 } });

    let playbook: unknown = null;
    let checks: unknown = null;
    let playbookError: string | null = null;
    if (route.playbook && cls.productSku) {
      const step = log.add({ kind: "model", label: "Composing the playbook…", status: "running" });
      try {
        const res = await composePlaybook({
          sku: cls.productSku,
          question,
          strategistAnswer: answer,
          gathered,
          say: async (msg) => void log.add({ kind: "info", label: msg, status: "done" }),
          budget: { spentUsd: cost, capUsd: TURN_BUDGET_USD },
        });
        playbook = res.playbook;
        checks = { ...res.checks, model: res.model, costUsd: res.costUsd };
        cost += res.costUsd;
        log.update(step, { status: "done", ms: Date.now() - started, detail: `${res.playbook.hooks.length} hooks · ${res.playbook.scripts.length} scripts` });
      } catch (err) {
        playbookError = err instanceof Error ? err.message : String(err);
        log.update(step, { status: "error", detail: clip(playbookError, 200) ?? undefined });
      }
    }

    await log.flush();
    await prisma.advisorMessage.update({
      where: { id: assistantMessageId },
      data: {
        status: "done",
        content: playbookError ? `${content}\n\n> The structured playbook could not be written this time (${clip(playbookError, 200)}). Ask again to retry.` : content,
        playbook: (playbook ?? undefined) as Prisma.InputJsonValue | undefined,
        checks: (checks ?? undefined) as Prisma.InputJsonValue | undefined,
        steps: log.steps as unknown as Prisma.InputJsonValue,
        model: usedModel,
        costUsd: Math.round(cost * 10_000) / 10_000,
        finishedAt: new Date(),
      },
    });
    await prisma.advisorThread.update({ where: { id: message.threadId }, data: { updatedAt: new Date() } }).catch(() => undefined);
  } catch (err) {
    await log.flush();
    const text = err instanceof Error ? err.message : String(err);
    await fail(assistantMessageId, `The advisor could not finish: ${text}`, log.steps, cost);
  }
}
