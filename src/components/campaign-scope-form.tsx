"use client";

import { useEffect, useState } from "react";

export function CampaignScopeForm() {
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
        <label className="mb-1 block text-xs font-medium text-foreground-muted">
          Name keywords (comma-separated) — a campaign in the shared ad account is auto-matched
          as TNLU if its name contains any of these, case-insensitive
        </label>
        <input
          className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm outline-none focus:border-accent"
          value={keywordsText}
          onChange={(e) => setKeywordsText(e.target.value)}
        />
      </div>
      <div>
        <label className="mb-1 block text-xs font-medium text-foreground-muted">
          Required prefix for new campaigns created in the shared account
        </label>
        <input
          className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm outline-none focus:border-accent"
          value={prefix}
          onChange={(e) => setPrefix(e.target.value)}
        />
      </div>
      <div className="flex items-center gap-3">
        <button
          onClick={handleSave}
          className="w-fit rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-accent-foreground"
        >
          Save
        </button>
        {status && <span className="text-xs text-foreground-muted">{status}</span>}
      </div>
    </div>
  );
}
