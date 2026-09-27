"use client";

import { useState } from "react";
import { cn } from "@/lib/utils";

/**
 * Saves the moment it's flipped. Only the switch and its text take the tap — not the whole row —
 * so a stray tap while scrolling a long thread can't turn the bot off.
 */
export function ConversationBotToggle({
  conversationId,
  initialEnabled,
}: {
  conversationId: string;
  initialEnabled: boolean;
}) {
  const [enabled, setEnabled] = useState(initialEnabled);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Re-entry is refused here rather than with `disabled`, which would throw keyboard focus off
  // the switch mid-save.
  async function toggle() {
    if (saving) return;
    const previous = enabled;
    const next = !previous;
    setSaving(true);
    setError(null);
    setEnabled(next);
    try {
      const res = await fetch(`/api/conversations/${conversationId}/bot-toggle`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: next }),
      });
      // Revert on any failure: the switch must never show a state the server didn't take.
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        setEnabled(previous);
        setError(body.error ?? "Couldn't save — try again.");
      }
    } catch {
      setEnabled(previous);
      setError("Network error — try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex flex-col items-start gap-1">
      <label className="relative inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm">
        <input
          type="checkbox"
          role="switch"
          className="peer sr-only"
          checked={enabled}
          onChange={toggle}
        />
        <span
          aria-hidden="true"
          className={cn(
            // /75, no lighter: the off track (and the white knob on it) needs 3:1 contrast in both themes.
            "relative h-6 w-10 shrink-0 rounded-full bg-foreground-muted/75 transition-colors peer-checked:bg-accent",
            "peer-focus-visible:ring-2 peer-focus-visible:ring-accent peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-background",
            "after:absolute after:top-0.5 after:left-0.5 after:size-5 after:rounded-full after:bg-white after:shadow-sm after:transition-transform peer-checked:after:translate-x-4",
            "motion-reduce:transition-none motion-reduce:after:transition-none",
            saving && "opacity-60",
          )}
        />
        Bot auto-replies in this conversation
      </label>
      {error && <p className="text-xs text-critical">{error}</p>}
    </div>
  );
}
