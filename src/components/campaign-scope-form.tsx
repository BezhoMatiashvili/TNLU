"use client";

import { useEffect, useId, useState } from "react";
import { BTN_PRIMARY, INPUT, LABEL } from "@/components/ui/styles";

export function CampaignScopeForm() {
  const formId = useId();
  const [keywordsText, setKeywordsText] = useState("");
  const [prefix, setPrefix] = useState("");
  const [status, setStatus] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch("/api/settings/campaign-scope")
      .then((res) => res.json())
      .then((data) => {
        setKeywordsText((data.keywords as string[]).join(", "));
        setPrefix(data.prefix);
      })
      .finally(() => setLoading(false));
  }, []);

  async function handleSave() {
    setStatus(null);
    const keywords = keywordsText
      .split(",")
      .map((k) => k.trim())
      .filter(Boolean);
    const res = await fetch("/api/settings/campaign-scope", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ keywords, prefix }),
    });
    const body = await res.json();
    setStatus(res.ok ? "Saved." : (body.error ?? "Failed to save."));
  }

  if (loading) {
    return <p className="text-sm text-foreground-muted">Loading…</p>;
  }

  return (
    <div className="flex flex-col gap-3">
      <div>
        <label htmlFor={`${formId}-keywords`} className={LABEL}>
          Name keywords (comma-separated) — a campaign in the shared ad account is auto-matched
          as TNLU if its name contains any of these, case-insensitive
        </label>
        {/* Autocorrect off on both: phone keyboards "fix" brand tokens like TNLU as they're typed. */}
        <input
          id={`${formId}-keywords`}
          className={INPUT}
          autoCorrect="off"
          spellCheck={false}
          value={keywordsText}
          onChange={(e) => setKeywordsText(e.target.value)}
        />
      </div>
      <div>
        <label htmlFor={`${formId}-prefix`} className={LABEL}>
          Required prefix for new campaigns created in the shared account
        </label>
        <input
          id={`${formId}-prefix`}
          className={INPUT}
          autoCorrect="off"
          spellCheck={false}
          value={prefix}
          onChange={(e) => setPrefix(e.target.value)}
        />
      </div>
      <div className="flex items-center gap-3">
        <button type="button" onClick={handleSave} className={BTN_PRIMARY}>
          Save
        </button>
        {status && <span className="text-xs text-foreground-muted">{status}</span>}
      </div>
    </div>
  );
}
