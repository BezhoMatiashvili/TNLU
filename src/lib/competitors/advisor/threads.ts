import { prisma } from "@/lib/db";
import { adRefsIn, isUuidRef } from "@/lib/competitors/markdown";
import type { Playbook } from "@/lib/competitors/taxonomy";
import type { PlaybookChecks } from "@/lib/competitors/advisor/playbook";

/** Threads and messages of the advisor, as the API and the pages read and write them. */

/** A "running" message older than this was cut off by a restart (after() jobs do not survive one). */
export const STALE_AFTER_MS = 12 * 60_000;

export class ThreadBusyError extends Error {
  constructor() {
    super("The advisor is still answering the previous question in this conversation.");
    this.name = "ThreadBusyError";
  }
}
export class ThreadNotFoundError extends Error {
  constructor() {
    super("Conversation not found.");
    this.name = "ThreadNotFoundError";
  }
}

/** Creates the user message and a running assistant message; the caller starts runAdvisorTurn(messageId). */
export async function createTurn(args: { question: string; threadId?: string | null; productSku?: string | null }): Promise<{ threadId: string; messageId: string }> {
  await markStale();
  let threadId = args.threadId ?? null;
  if (threadId) {
    const thread = await prisma.advisorThread.findUnique({ where: { id: threadId }, select: { id: true, messages: { where: { status: "running" }, select: { id: true }, take: 1 } } });
    if (!thread) throw new ThreadNotFoundError();
    if (thread.messages.length) throw new ThreadBusyError();
    if (args.productSku) await prisma.advisorThread.update({ where: { id: threadId }, data: { productSku: args.productSku } });
  } else {
    const title = args.question.replace(/\s+/g, " ").trim();
    const thread = await prisma.advisorThread.create({ data: { title: title.length > 90 ? `${title.slice(0, 89)}…` : title, productSku: args.productSku ?? null } });
    threadId = thread.id;
  }
  await prisma.advisorMessage.create({ data: { threadId, role: "user", content: args.question, status: "done" } });
  // One millisecond later than the question, so ordering by createdAt is unambiguous.
  const assistant = await prisma.advisorMessage.create({ data: { threadId, role: "assistant", status: "running", steps: [], createdAt: new Date(Date.now() + 1) } });
  await prisma.advisorThread.update({ where: { id: threadId }, data: { updatedAt: new Date() } });
  return { threadId, messageId: assistant.id };
}

/** after() jobs die with the server process: a message still "running" long after is marked failed. */
export async function markStale(): Promise<void> {
  await prisma.advisorMessage.updateMany({
    where: { status: "running", createdAt: { lt: new Date(Date.now() - STALE_AFTER_MS) } },
    data: { status: "error", error: "Interrupted (the server restarted while answering). Ask again.", finishedAt: new Date() },
  });
}

export async function listThreads(take = 30) {
  await markStale();
  const threads = await prisma.advisorThread.findMany({
    orderBy: { updatedAt: "desc" },
    take,
    select: { id: true, title: true, productSku: true, updatedAt: true, messages: { orderBy: { createdAt: "desc" }, take: 1, select: { status: true } } },
  });
  return threads.map((t) => ({ id: t.id, title: t.title, productSku: t.productSku, updatedAt: t.updatedAt.toISOString(), status: t.messages[0]?.status ?? "done" }));
}
export type ThreadSummary = Awaited<ReturnType<typeof listThreads>>[number];

export type AdRef = { id: string; adArchiveId: string; advertiser: string; tier: string | null; source: string };

/** Everything ad chips need, keyed by uuid AND by archive id (playbook rows cite archive ids). */
export async function lookupAdRefs(refs: string[]): Promise<Record<string, AdRef>> {
  const unique = [...new Set(refs)].slice(0, 200);
  if (!unique.length) return {};
  const rows = await prisma.competitorAd.findMany({
    where: { OR: [{ id: { in: unique.filter(isUuidRef) } }, { adArchiveId: { in: unique.filter((r) => !isUuidRef(r)) } }] },
    select: { id: true, adArchiveId: true, tier: true, source: true, page: { select: { name: true } } },
  });
  const out: Record<string, AdRef> = {};
  for (const r of rows) {
    const ref = { id: r.id, adArchiveId: r.adArchiveId, advertiser: r.page.name, tier: r.tier, source: r.source };
    out[r.id] = ref;
    out[r.adArchiveId] = ref;
  }
  return out;
}

export type MessageView = {
  id: string;
  role: "user" | "assistant";
  content: string;
  status: string;
  steps: unknown[];
  playbook: Playbook | null;
  checks: (PlaybookChecks & { model?: string; costUsd?: number }) | null;
  model: string | null;
  costUsd: number | null;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
};

export async function getThread(id: string) {
  await markStale();
  const thread = await prisma.advisorThread.findUnique({
    where: { id },
    include: { messages: { orderBy: { createdAt: "asc" } } },
  });
  if (!thread) return null;
  const messages: MessageView[] = thread.messages.map((m) => ({
    id: m.id,
    role: m.role === "user" ? "user" : "assistant",
    content: m.content,
    status: m.status,
    steps: Array.isArray(m.steps) ? m.steps : [],
    playbook: (m.playbook as Playbook | null) ?? null,
    checks: (m.checks as MessageView["checks"]) ?? null,
    model: m.model,
    costUsd: m.costUsd,
    error: m.error,
    createdAt: m.createdAt.toISOString(),
    finishedAt: m.finishedAt?.toISOString() ?? null,
  }));
  const refs = messages.flatMap((m) => [
    ...adRefsIn(m.content),
    ...(m.playbook?.evidence.flatMap((e) => e.exampleAdIds) ?? []),
    ...(m.playbook?.hooks.flatMap((h) => h.basedOnAdIds) ?? []),
  ]);
  return {
    thread: { id: thread.id, title: thread.title, productSku: thread.productSku, updatedAt: thread.updatedAt.toISOString() },
    messages,
    adRefs: await lookupAdRefs(refs),
  };
}
export type ThreadView = NonNullable<Awaited<ReturnType<typeof getThread>>>;

export async function deleteThread(id: string): Promise<boolean> {
  const res = await prisma.advisorThread.deleteMany({ where: { id } });
  return res.count > 0;
}
