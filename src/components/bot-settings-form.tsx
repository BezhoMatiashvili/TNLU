"use client";

import { useEffect, useId, useState } from "react";
import { cn } from "@/lib/utils";
import { BTN_SECONDARY, INPUT, LABEL } from "@/components/ui/styles";

type Faq = { q: string; a: string };

const MAX_GREETINGS = 5;

// A 40px target in an always-visible red on phones (hover never fires on touch) — the negative
// margins reach into the row's padding so the row keeps its height; the quiet text link from sm up.
export const REMOVE_BUTTON =
  "-my-2 -mr-2 inline-flex min-h-10 shrink-0 items-center px-2 text-xs font-medium text-critical sm:my-0 sm:mr-0 sm:min-h-0 sm:px-0 sm:font-normal sm:text-foreground-muted sm:hover:text-critical";

export function BotSettingsForm() {
  const formId = useId();
  const [enabled, setEnabled] = useState(false);
  const [systemPrompt, setSystemPrompt] = useState("");
  const [faqs, setFaqs] = useState<Faq[]>([]);
  const [commentAckReply, setCommentAckReply] = useState("");
  const [greetings, setGreetings] = useState<string[]>([]);
  const [newQ, setNewQ] = useState("");
  const [newA, setNewA] = useState("");
  const [newGreeting, setNewGreeting] = useState("");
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
        setGreetings(data.greetings);
      })
      .finally(() => setLoading(false));
  }, []);

  async function save(next: {
    enabled?: boolean;
    systemPrompt?: string;
    faqs?: Faq[];
    commentAckReply?: string;
    greetings?: string[];
  }) {
    setStatus(null);
    const payload = {
      enabled: next.enabled ?? enabled,
      systemPrompt: next.systemPrompt ?? systemPrompt,
      faqs: next.faqs ?? faqs,
      commentAckReply: next.commentAckReply ?? commentAckReply,
      greetings: next.greetings ?? greetings,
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
      setGreetings(payload.greetings);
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

  function addGreeting() {
    if (!newGreeting.trim() || greetings.length >= MAX_GREETINGS) return;
    const next = [...greetings, newGreeting.trim()];
    setNewGreeting("");
    save({ greetings: next });
  }

  function removeGreeting(index: number) {
    const next = greetings.filter((_, i) => i !== index);
    save({ greetings: next });
  }

  if (loading) {
    return <p className="text-sm text-foreground-muted">Loading…</p>;
  }

  return (
    <div className="flex flex-col gap-4">
      <label className="flex items-start gap-2 text-sm font-medium">
        <input
          type="checkbox"
          className="mt-0.5 size-4 shrink-0"
          checked={enabled}
          onChange={(e) => save({ enabled: e.target.checked })}
        />
        Bot enabled (auto-replies to Messenger, comments, and the website widget)
      </label>

      <div>
        <label htmlFor={`${formId}-prompt`} className={LABEL}>
          System prompt — the bot&apos;s persona and instructions
        </label>
        {/* Four rows (~96px) is too little to edit a whole persona on a phone; from md, rows sets the height. */}
        <textarea
          id={`${formId}-prompt`}
          className={cn(INPUT, "min-h-[40dvh] md:min-h-0")}
          rows={4}
          value={systemPrompt}
          onChange={(e) => setSystemPrompt(e.target.value)}
          onBlur={() => save({})}
        />
      </div>

      <div>
        <label className={LABEL}>
          FAQs — given to the bot as context for every reply
        </label>
        <ul className="mb-2 flex flex-col gap-2">
          {faqs.map((f, i) => (
            <li key={i} className="rounded-md border border-border p-2 text-sm">
              <div className="flex items-start justify-between gap-2">
                {/* An answer can hold a pasted link, which must wrap instead of widening the page. */}
                <div className="min-w-0 wrap-anywhere">
                  <p className="font-medium">{f.q}</p>
                  <p className="text-foreground-muted">{f.a}</p>
                </div>
                <button type="button" onClick={() => removeFaq(i)} className={REMOVE_BUTTON}>
                  Remove
                </button>
              </div>
            </li>
          ))}
        </ul>
        <div className="flex flex-col gap-2 sm:flex-row">
          <input
            className={cn(INPUT, "flex-1")}
            aria-label="Question"
            placeholder="Question"
            value={newQ}
            onChange={(e) => setNewQ(e.target.value)}
          />
          <input
            className={cn(INPUT, "flex-1")}
            aria-label="Answer"
            placeholder="Answer"
            value={newA}
            onChange={(e) => setNewA(e.target.value)}
          />
          <button type="button" onClick={addFaq} className={cn(BTN_SECONDARY, "w-fit")}>
            Add
          </button>
        </div>
      </div>

      <div>
        <label className={LABEL}>
          Greetings ({greetings.length}/{MAX_GREETINGS}) — when a customer message is just a greeting (&quot;გამარჯობა&quot;,
          &quot;hi&quot;…), the bot sends a random one of these verbatim instead of writing its own reply
        </label>
        <ul className="mb-2 flex flex-col gap-2">
          {greetings.map((g, i) => (
            <li key={i} className="flex items-start justify-between gap-2 rounded-md border border-border p-2 text-sm">
              <p className="min-w-0 wrap-anywhere">{g}</p>
              <button type="button" onClick={() => removeGreeting(i)} className={REMOVE_BUTTON}>
                Remove
              </button>
            </li>
          ))}
        </ul>
        {greetings.length < MAX_GREETINGS && (
          <div className="flex flex-col gap-2 sm:flex-row">
            <input
              className={cn(INPUT, "flex-1")}
              aria-label="Greeting text"
              placeholder="Greeting text"
              value={newGreeting}
              onChange={(e) => setNewGreeting(e.target.value)}
            />
            <button type="button" onClick={addGreeting} className={cn(BTN_SECONDARY, "w-fit")}>
              Add
            </button>
          </div>
        )}
      </div>

      {status && <span className="text-xs text-foreground-muted">{status}</span>}
    </div>
  );
}
