"use client";

import { useEffect, useState } from "react";

type Faq = { q: string; a: string };

export function BotSettingsForm() {
  const [enabled, setEnabled] = useState(false);
  const [systemPrompt, setSystemPrompt] = useState("");
  const [faqs, setFaqs] = useState<Faq[]>([]);
  const [commentAckReply, setCommentAckReply] = useState("");
  const [newQ, setNewQ] = useState("");
  const [newA, setNewA] = useState("");
  const [status, setStatus] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch("/api/settings/bot")
      .then((res) => res.json())
      .then((data) => {
        setEnabled(data.enabled);
        setSystemPrompt(data.systemPrompt);
        setFaqs(data.faqs);
        setCommentAckReply(data.commentAckReply);
      })
      .finally(() => setLoading(false));
  }, []);

  async function save(next: { enabled?: boolean; systemPrompt?: string; faqs?: Faq[]; commentAckReply?: string }) {
    setStatus(null);
    const payload = {
      enabled: next.enabled ?? enabled,
      systemPrompt: next.systemPrompt ?? systemPrompt,
      faqs: next.faqs ?? faqs,
      commentAckReply: next.commentAckReply ?? commentAckReply,
    };
    const res = await fetch("/api/settings/bot", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body = await res.json();
    setStatus(res.ok ? "Saved." : (body.error ?? "Failed to save."));
    if (res.ok) {
      setEnabled(payload.enabled);
      setSystemPrompt(payload.systemPrompt);
      setFaqs(payload.faqs);
      setCommentAckReply(payload.commentAckReply);
    }
  }

  function addFaq() {
    if (!newQ.trim() || !newA.trim()) return;
    const next = [...faqs, { q: newQ.trim(), a: newA.trim() }];
    setNewQ("");
    setNewA("");
    save({ faqs: next });
  }

  function removeFaq(index: number) {
    const next = faqs.filter((_, i) => i !== index);
    save({ faqs: next });
  }

  if (loading) {
    return <p className="text-sm text-foreground-muted">Loading…</p>;
  }

  return (
    <div className="flex flex-col gap-4">
      <label className="flex items-center gap-2 text-sm font-medium">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => save({ enabled: e.target.checked })}
        />
        Bot enabled (auto-replies to Messenger, comments, and the website widget)
      </label>

      <div>
        <label className="mb-1 block text-xs font-medium text-foreground-muted">
          System prompt — the bot&apos;s persona and instructions
        </label>
        <textarea
          className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm outline-none focus:border-accent"
          rows={4}
          value={systemPrompt}
          onChange={(e) => setSystemPrompt(e.target.value)}
          onBlur={() => save({})}
        />
      </div>

      <div>
        <label className="mb-1 block text-xs font-medium text-foreground-muted">
          FAQs — given to the bot as context for every reply
        </label>
        <ul className="mb-2 flex flex-col gap-2">
          {faqs.map((f, i) => (
            <li key={i} className="rounded-md border border-border p-2 text-sm">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <p className="font-medium">{f.q}</p>
                  <p className="text-foreground-muted">{f.a}</p>
                </div>
                <button
                  onClick={() => removeFaq(i)}
                  className="shrink-0 text-xs text-foreground-muted hover:text-accent"
                >
                  Remove
                </button>
              </div>
            </li>
          ))}
        </ul>
        <div className="flex flex-col gap-2 sm:flex-row">
          <input
            className="flex-1 rounded-md border border-border bg-background px-3 py-2 text-sm outline-none focus:border-accent"
            placeholder="Question"
            value={newQ}
            onChange={(e) => setNewQ(e.target.value)}
          />
          <input
            className="flex-1 rounded-md border border-border bg-background px-3 py-2 text-sm outline-none focus:border-accent"
            placeholder="Answer"
            value={newA}
            onChange={(e) => setNewA(e.target.value)}
          />
          <button
            onClick={addFaq}
            className="w-fit rounded-md border border-border bg-background px-3 py-1.5 text-sm font-medium"
          >
            Add
          </button>
        </div>
      </div>

      {status && <span className="text-xs text-foreground-muted">{status}</span>}
    </div>
  );
}
