"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { BTN_DANGER, BTN_PRIMARY } from "@/components/ui/styles";

/**
 * The owner's two switches for learning from his replies (lib/botLearning/toggle.ts), on the
 * lessons page. Off is one tap, because it only stops something; on takes two: learning on starts
 * a paid read of the last two weeks of replies, and automatic lessons let the bot tell customers
 * something the owner has not looked at.
 *
 * What a switch shows always comes from the server (the page's props, refreshed after a save),
 * never from this component's own guess: it must not read "on" for a state the server did not take.
 */

type SwitchName = "enabled" | "autoApply";

/**
 * Two taps for a write: the first arms, the second acts. Disarms after 4 s as well as on blur:
 * iPhone browsers never focus a tapped button, so a blur handler alone would leave it armed.
 */
function useTwoTap(ms = 4000) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(false), ms);
    return () => clearTimeout(timer);
  }, [armed, ms]);
  return { armed, arm: () => setArmed(true), disarm: () => setArmed(false) };
}

function SwitchRow({ name, title, help, on, hint }: { name: SwitchName; title: string; help: string; on: boolean; hint?: string }) {
  const router = useRouter();
  const tap = useTwoTap();
  const [refreshing, startTransition] = useTransition();
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busy = saving || refreshing;

  async function flip() {
    if (busy) return;
    const next = !on;
    if (next && !tap.armed) {
      tap.arm();
      return;
    }
    tap.disarm();
    setSaving(true);
    setSaved(false);
    setError(null);
    try {
      const res = await fetch("/api/settings/bot/learning", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ [name]: next }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        setError(body.error ?? "Couldn't save — try again.");
        return;
      }
      setSaved(true);
      startTransition(() => router.refresh());
    } catch {
      setError("Network error — try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border p-3 sm:flex-row sm:items-start sm:justify-between">
      <div className="min-w-0 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{title}</span>
          <Badge variant={on ? "success" : "neutral"}>{on ? "On" : "Off"}</Badge>
        </div>
        <p className="mt-1 text-xs text-foreground-muted">{help}</p>
        {hint && <p className="mt-1 text-xs text-warning">{hint}</p>}
        {error && (
          <p role="alert" className="mt-1 text-xs text-critical wrap-anywhere">
            {error}
          </p>
        )}
        {saved && !busy && !error && (
          <p role="status" className="mt-1 text-xs text-success-text">
            Saved.
          </p>
        )}
      </div>
      <button
        type="button"
        onClick={flip}
        onBlur={tap.disarm}
        disabled={busy}
        className={cn(on ? BTN_DANGER : BTN_PRIMARY, "w-full shrink-0 sm:w-auto", tap.armed && "ring-2 ring-accent/50")}
      >
        {busy ? "Saving…" : on ? "Switch off" : tap.armed ? "Tap again to switch on" : "Switch on"}
      </button>
    </div>
  );
}

export function LearningSwitch({ enabled, autoApply, changedText }: { enabled: boolean; autoApply: boolean; changedText: string | null }) {
  return (
    <div className="flex flex-col gap-3">
      <SwitchRow
        name="enabled"
        title="Learn from my replies"
        on={enabled}
        help="Every 15 minutes the replies you typed by hand in Messenger are read, and what they teach becomes a card on this page. A card reaches customers only once it is approved. The first time this is switched on, your replies of the last two weeks are read; what the model may cost per day is capped."
      />
      <SwitchRow
        name="autoApply"
        title="Safe lessons go live by themselves"
        on={autoApply}
        help="A card in which nothing risky was found is checked a second time and, if it passes, the bot starts using it without waiting for you. Cards that touch prices, payment, delivery, stock, the warranty or a number wait for your OK. That is matched by words, so look at this page after switching it on. Only a reply you gave in the last 3 days is applied this way: an older one (the first run reads two weeks back) waits for your OK, with a note."
        hint={autoApply && !enabled ? "Has no effect while learning is off." : undefined}
      />
      {changedText && <p className="text-xs text-foreground-muted">{changedText}.</p>}
    </div>
  );
}
