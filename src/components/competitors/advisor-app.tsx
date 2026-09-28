"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { BTN_PRIMARY, BTN_SECONDARY, BTN_XS, INPUT, LABEL } from "@/components/ui/styles";
import { AdvisorMarkdown } from "@/components/competitors/advisor-markdown";
import { PlaybookView } from "@/components/competitors/playbook-view";
import type { MessageView, ThreadSummary, ThreadView } from "@/lib/competitors/advisor/threads";
import type { Step } from "@/lib/competitors/advisor/agent";

/**
 * The advisor: conversations on the left (a collapsible list on phones), the selected conversation
 * with live research steps while an answer runs (polled every 3 s — no streaming), markdown answers
 * with ad chips, and the playbook cards under "what ad should I make" answers.
 */

export type ProductOption = { sku: string; label: string };

const SUGGESTIONS: { q: string; product?: string }[] = [
  { q: "რა რეკლამა გავაკეთო მზის პანელიან 4G კამერაზე, რომ კონკურენტებს ვაჯობო?", product: "solar-4g" },
  { q: "Which competitor is scaling fastest and what are they doing?" },
  { q: "რატომ იყო ჩვენი საუკეთესო რეკლამა იაფი?" },
  { q: "What hooks work best for our Wi-Fi camera?", product: "wifi-indoor" },
  { q: "რას კითხულობენ და რაზე ყოყმანობენ მყიდველები ყველაზე ხშირად?" },
  { q: "Which competitor ads have run the longest, and what do they have in common?" },
];

const since = (iso: string, until: string | null) => {
  const s = Math.round(((until ? new Date(until).getTime() : Date.now()) - new Date(iso).getTime()) / 1000);
  return s < 90 ? `${s}s` : `${Math.round(s / 60)} min`;
};

function Steps({ steps, running }: { steps: Step[]; running: boolean }) {
  if (!steps.length) return running ? <p className="text-xs text-foreground-muted">Starting…</p> : null;
  const list = (
    <ul className="flex flex-col gap-1 font-mono text-xs text-foreground-muted">
      {steps.map((s, i) => (
        <li key={i} className="flex gap-2 [overflow-wrap:anywhere]">
          <span className={cn("shrink-0", s.status === "running" && "animate-pulse text-accent", s.status === "error" && "text-critical", s.status === "done" && "text-success")}>
            {s.status === "running" ? "●" : s.status === "error" ? "✕" : "✓"}
          </span>
          <span>
            {s.label}
            {s.detail ? ` → ${s.detail}` : ""}
            {s.ms !== undefined && s.kind === "tool" ? ` (${(s.ms / 1000).toFixed(1)}s)` : ""}
          </span>
        </li>
      ))}
    </ul>
  );
  if (running) return <div className="rounded-md border border-border bg-background p-2">{list}</div>;
  return (
    <details className="text-xs">
      <summary className="cursor-pointer text-foreground-muted">Research steps ({steps.filter((s) => s.kind === "tool").length} tool calls)</summary>
      <div className="mt-1 rounded-md border border-border bg-background p-2">{list}</div>
    </details>
  );
}

function Message({ m, adRefs }: { m: MessageView; adRefs: ThreadView["adRefs"] }) {
  if (m.role === "user") {
    return (
      <div className="flex justify-end">
        <p className="max-w-[90%] rounded-2xl rounded-br-sm bg-accent/10 px-3 py-2 text-sm whitespace-pre-line [overflow-wrap:anywhere]">{m.content}</p>
      </div>
    );
  }
  const running = m.status === "running";
  return (
    <div className="flex flex-col gap-2">
      <Steps steps={m.steps as Step[]} running={running} />
      {m.content && <AdvisorMarkdown text={m.content} adRefs={adRefs} />}
      {m.status === "error" && <p className="rounded-md bg-critical/10 px-3 py-2 text-sm text-critical [overflow-wrap:anywhere]">{m.error ?? "The advisor could not answer."}</p>}
      {m.playbook && <PlaybookView playbook={m.playbook} checks={m.checks} adRefs={adRefs} />}
      {running && <p className="text-xs text-foreground-muted">Researching… {since(m.createdAt, null)} so far (usually 1–3 minutes; a playbook adds about a minute).</p>}
      {!running && (m.model || m.costUsd !== null) && (
        <p className="text-xs text-foreground-muted">
          {m.model ?? ""}
          {m.costUsd !== null ? ` · $${m.costUsd.toFixed(3)}` : ""}
          {m.finishedAt ? ` · ${since(m.createdAt, m.finishedAt)}` : ""}
          {m.checks?.model ? ` · playbook by ${m.checks.model}` : ""}
        </p>
      )}
    </div>
  );
}

export function AdvisorApp({
  products,
  initialThreads,
  initialThread,
  prefill,
}: {
  products: ProductOption[];
  initialThreads: ThreadSummary[];
  initialThread: ThreadView | null;
  prefill: { q: string | null; product: string | null };
}) {
  const router = useRouter();
  const [threads, setThreads] = useState(initialThreads);
  const [view, setView] = useState<ThreadView | null>(initialThread);
  const [question, setQuestion] = useState(prefill.q ?? "");
  const [productSku, setProductSku] = useState(prefill.product ?? initialThread?.thread.productSku ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const threadId = view?.thread.id ?? null;
  const running = view?.messages.some((m) => m.status === "running") ?? false;
  const skus = new Set(products.map((p) => p.sku));

  const refreshThreads = useCallback(async () => {
    const res = await fetch("/api/competitors/advisor", { cache: "no-store" }).catch(() => null);
    if (res?.ok) setThreads(((await res.json()) as { threads: ThreadSummary[] }).threads);
  }, []);

  const loadThread = useCallback(async (id: string) => {
    const res = await fetch(`/api/competitors/advisor/${id}`, { cache: "no-store" }).catch(() => null);
    if (!res?.ok) return null;
    const body = (await res.json()) as ThreadView;
    setView((cur) => (cur === null || cur.thread.id === id ? body : cur));
    return body;
  }, []);

  useEffect(() => {
    if (!running || !threadId) return;
    const timer = setInterval(async () => {
      const body = await loadThread(threadId);
      if (body && !body.messages.some((m) => m.status === "running")) void refreshThreads();
    }, 3_000);
    return () => clearInterval(timer);
  }, [running, threadId, loadThread, refreshThreads]);

  async function open(id: string) {
    setError(null);
    setView(null);
    const body = await loadThread(id);
    if (!body) setError("Could not open that conversation.");
    else setProductSku(body.thread.productSku ?? "");
    router.replace(`/competitors/advisor?thread=${id}`, { scroll: false });
  }

  function startNew() {
    setView(null);
    setError(null);
    setQuestion("");
    router.replace("/competitors/advisor", { scroll: false });
  }

  async function remove(id: string) {
    if (!window.confirm("Delete this conversation?")) return;
    const res = await fetch(`/api/competitors/advisor/${id}`, { method: "DELETE" }).catch(() => null);
    if (!res?.ok) return setError("Could not delete it.");
    setThreads((list) => list.filter((t) => t.id !== id));
    if (threadId === id) startNew();
  }

  async function ask(e?: React.FormEvent) {
    e?.preventDefault();
    if (!question.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/competitors/advisor", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question: question.trim(), threadId, productSku: productSku || null }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? "Could not ask the advisor.");
      setQuestion("");
      await loadThread(body.threadId);
      router.replace(`/competitors/advisor?thread=${body.threadId}`, { scroll: false });
      void refreshThreads();
      setTimeout(() => endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" }), 200);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const threadList = (
    <ul className="flex flex-col gap-1">
      {threads.length === 0 && <li className="text-sm text-foreground-muted">No conversations yet.</li>}
      {threads.map((t) => (
        <li key={t.id} className={cn("group flex items-start gap-1 rounded-md", t.id === threadId && "bg-accent/10")}>
          <button type="button" onClick={() => open(t.id)} className="min-h-10 min-w-0 flex-1 px-2 py-1.5 text-left text-sm">
            <span className="line-clamp-2 [overflow-wrap:anywhere]">{t.title}</span>
            <span className="mt-0.5 flex items-center gap-1 text-xs text-foreground-muted">
              {t.status === "running" && <Badge variant="accent">answering</Badge>}
              {t.status === "error" && <Badge variant="critical">error</Badge>}
              {t.productSku && <span>{t.productSku} ·</span>}
              {new Date(t.updatedAt).toLocaleDateString()}
            </span>
          </button>
          <button type="button" onClick={() => remove(t.id)} className="min-h-10 px-2 text-xs text-foreground-muted hover:text-critical" aria-label="Delete conversation">
            ✕
          </button>
        </li>
      ))}
    </ul>
  );

  return (
    <div className="grid gap-4 md:grid-cols-[15rem_minmax(0,1fr)]">
      <aside className="flex flex-col gap-2">
        <button type="button" onClick={startNew} className={cn(BTN_SECONDARY, "w-full")}>New conversation</button>
        <details className="rounded-lg border border-border bg-surface p-2 md:hidden">
          <summary className="min-h-10 cursor-pointer py-2 text-sm font-medium">Conversations ({threads.length})</summary>
          {threadList}
        </details>
        <div className="hidden md:block">{threadList}</div>
      </aside>

      <div className="flex min-w-0 flex-col gap-4">
        {!view && (
          <div className="flex flex-col gap-2">
            <p className="text-sm text-foreground-muted">
              Ask about our cameras, the competition or our own ads. Answers are researched from the collected competitor ads, our real ad spend and results, and what customers write in Messenger — every number with its sample size.
            </p>
            <div className="flex flex-wrap gap-2">
              {SUGGESTIONS.filter((s) => !s.product || skus.has(s.product)).map((s) => (
                <button
                  key={s.q}
                  type="button"
                  className={cn(BTN_XS, "h-auto max-w-full py-1.5 text-left whitespace-normal")}
                  onClick={() => {
                    setQuestion(s.q);
                    if (s.product) setProductSku(s.product);
                  }}
                >
                  {s.q}
                </button>
              ))}
            </div>
          </div>
        )}

        {view && (
          <div className="flex flex-col gap-5">
            <p className="text-sm font-medium [overflow-wrap:anywhere]">{view.thread.title}</p>
            {view.messages.map((m) => (
              <Message key={m.id} m={m} adRefs={view.adRefs} />
            ))}
          </div>
        )}
        <div ref={endRef} />

        <form onSubmit={ask} className="flex flex-col gap-2 rounded-xl border border-border bg-surface p-3">
          <label>
            <span className={LABEL}>{view ? "Follow-up question" : "Your question (Georgian or English)"}</span>
            <textarea
              className={cn(INPUT, "min-h-20")}
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void ask();
              }}
              placeholder="რა რეკლამა გავაკეთო…"
              maxLength={2_000}
              disabled={running}
            />
          </label>
          <div className="flex flex-wrap items-end gap-2">
            <label className="min-w-0 flex-1 sm:max-w-72">
              <span className={LABEL}>Product (optional)</span>
              <select className={INPUT} value={productSku} onChange={(e) => setProductSku(e.target.value)}>
                <option value="">Not specific / let the advisor tell</option>
                {products.map((p) => <option key={p.sku} value={p.sku}>{p.label}</option>)}
              </select>
            </label>
            <button type="submit" disabled={busy || running || question.trim().length < 2} className={BTN_PRIMARY}>
              {running ? "Answering…" : busy ? "Sending…" : "Ask"}
            </button>
          </div>
          {error && <p className="text-sm text-critical">{error}</p>}
        </form>
      </div>
    </div>
  );
}
