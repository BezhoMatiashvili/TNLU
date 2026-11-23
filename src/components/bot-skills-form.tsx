"use client";

import { useEffect, useId, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { BTN_PRIMARY, BTN_SECONDARY, INPUT, LABEL } from "@/components/ui/styles";
import { REMOVE_BUTTON } from "@/components/bot-settings-form";

type Skill = {
  id: string;
  name: string;
  description: string;
  body: string;
  enabled: boolean;
  chars: number;
};

type SkillsResponse = {
  skills: Skill[];
  enabledChars: number;
  limits: { skillChars: number; enabledChars: number };
  replaced?: boolean;
  notes?: string[];
  error?: string;
};

const ACCEPT = ".md,.markdown,.txt,.zip,.skill,text/markdown,text/plain,application/zip";

export function BotSkillsForm() {
  const formId = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const [data, setData] = useState<SkillsResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [messages, setMessages] = useState<string[]>([]);
  const [newName, setNewName] = useState("");
  const [newDescription, setNewDescription] = useState("");
  const [newBody, setNewBody] = useState("");

  useEffect(() => {
    fetch("/api/settings/bot/skills")
      .then((res) => res.json())
      .then(setData);
  }, []);

  /** Every mutation returns the full list, so the screen always shows what the bot now has. */
  async function send(request: Promise<Response>, success?: (body: SkillsResponse) => string[]): Promise<boolean> {
    setBusy(true);
    setMessages([]);
    try {
      const res = await request;
      const body: SkillsResponse = await res.json();
      if (!res.ok) {
        setMessages([body.error ?? "Failed to save."]);
        return false;
      }
      setData(body);
      setMessages(success ? success(body) : []);
      return true;
    } catch {
      setMessages(["Failed to save."]);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function upload(file: File) {
    const form = new FormData();
    form.append("file", file);
    await send(fetch("/api/settings/bot/skills", { method: "POST", body: form }), (body) => [
      body.replaced ? "Skill updated." : "Skill added.",
      ...(body.notes ?? []),
    ]);
    if (fileInput.current) fileInput.current.value = "";
  }

  async function addWritten() {
    if (!newName.trim() || !newBody.trim()) {
      setMessages(["A skill needs a name and instructions."]);
      return;
    }
    const ok = await send(
      fetch("/api/settings/bot/skills", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: newName, description: newDescription, body: newBody }),
      }),
      (body) => [body.replaced ? "Skill updated." : "Skill added."],
    );
    if (ok) {
      setNewName("");
      setNewDescription("");
      setNewBody("");
    }
  }

  function toggle(skill: Skill, enabled: boolean) {
    send(
      fetch("/api/settings/bot/skills", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: skill.id, enabled }),
      }),
    );
  }

  function remove(skill: Skill) {
    send(fetch(`/api/settings/bot/skills?id=${encodeURIComponent(skill.id)}`, { method: "DELETE" }), () => [
      `Removed "${skill.name}".`,
    ]);
  }

  if (!data) {
    return <p className="text-sm text-foreground-muted">Loading…</p>;
  }

  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-foreground-muted">
        Like skills in Claude: upload a playbook — a SKILL.md, .md or .txt file, or a skill .zip — and the bot
        follows it in every chat. Scripts and images inside a zip are ignored. A skill shapes how the bot talks
        and sells, not what it knows: the bot is told to take prices, stock, discounts, gifts and delivery terms
        only from the catalog and the FAQs, and to put the built-in reply rules (short messages, no repeated
        prices, no pushy closing) ahead of any skill — so put facts in the FAQs, not in a skill, and try a few
        chats after adding one.
      </p>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <input
          ref={fileInput}
          type="file"
          accept={ACCEPT}
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) upload(file);
          }}
        />
        <button type="button" className={BTN_PRIMARY} disabled={busy} onClick={() => fileInput.current?.click()}>
          Upload skill
        </button>
        <span className="text-xs text-foreground-muted">
          {data.enabledChars.toLocaleString("en-US")} / {data.limits.enabledChars.toLocaleString("en-US")} characters
          enabled — all of it is sent with every reply
        </span>
      </div>

      {messages.length > 0 && (
        <ul className="flex flex-col gap-1 text-xs text-foreground-muted" aria-live="polite">
          {messages.map((message) => (
            <li key={message}>{message}</li>
          ))}
        </ul>
      )}

      {data.skills.length === 0 ? (
        <p className="text-sm text-foreground-muted">No skills yet.</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {data.skills.map((skill) => (
            <li key={skill.id} className="rounded-md border border-border p-2 text-sm">
              <div className="flex items-start justify-between gap-2">
                <label className="flex min-w-0 items-start gap-2">
                  <input
                    type="checkbox"
                    className="mt-0.5 size-4 shrink-0"
                    checked={skill.enabled}
                    disabled={busy}
                    onChange={(e) => toggle(skill, e.target.checked)}
                  />
                  <span className="min-w-0 wrap-anywhere">
                    <span className="font-medium">{skill.name}</span>
                    {!skill.enabled && <span className="text-foreground-muted"> (off)</span>}
                    <span className="block text-foreground-muted">
                      {skill.description || "Applies to every reply."}
                    </span>
                  </span>
                </label>
                <button type="button" onClick={() => remove(skill)} disabled={busy} className={REMOVE_BUTTON}>
                  Remove
                </button>
              </div>
              <details className="mt-1 text-xs text-foreground-muted">
                {/* Same 40px phone target as the sync-history disclosure on this page. */}
                <summary className="-my-3 cursor-pointer select-none py-3 sm:my-0 sm:py-0">
                  Show instructions ({skill.chars.toLocaleString("en-US")} characters)
                </summary>
                <pre className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap wrap-anywhere rounded-md border border-border p-2 font-sans text-xs text-foreground">
                  {skill.body}
                </pre>
              </details>
            </li>
          ))}
        </ul>
      )}

      <details className="text-sm">
        <summary className="-my-3 cursor-pointer select-none py-3 text-xs font-medium text-foreground-muted sm:my-0 sm:py-0">
          Write a skill instead
        </summary>
        <div className="mt-3 flex flex-col gap-2">
          <div>
            <label htmlFor={`${formId}-name`} className={LABEL}>
              Name
            </label>
            <input
              id={`${formId}-name`}
              className={INPUT}
              placeholder="e.g. Sales"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
            />
          </div>
          <div>
            <label htmlFor={`${formId}-description`} className={LABEL}>
              Use when — leave empty to apply it to every reply
            </label>
            <input
              id={`${formId}-description`}
              className={INPUT}
              placeholder="e.g. the customer says it is too expensive"
              value={newDescription}
              onChange={(e) => setNewDescription(e.target.value)}
            />
          </div>
          <div>
            <label htmlFor={`${formId}-body`} className={LABEL}>
              Instructions (max {data.limits.skillChars.toLocaleString("en-US")} characters)
            </label>
            <textarea
              id={`${formId}-body`}
              className={cn(INPUT, "min-h-[40dvh] md:min-h-0")}
              rows={8}
              value={newBody}
              onChange={(e) => setNewBody(e.target.value)}
            />
          </div>
          <button type="button" onClick={addWritten} disabled={busy} className={cn(BTN_SECONDARY, "w-fit")}>
            Add skill
          </button>
        </div>
      </details>
    </div>
  );
}
