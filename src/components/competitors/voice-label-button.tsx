"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { BTN_XS } from "@/components/ui/styles";

/** Labels up to 200 newly analysed chats now (each scan also does this). */
export function VoiceLabelButton({ pending }: { pending: number }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  async function run() {
    setBusy(true);
    setNote(null);
    try {
      const res = await fetch("/api/competitors/voice", { method: "POST" });
      const body = (await res.json()) as { labeled?: number; remaining?: number; error?: string };
      if (!res.ok) throw new Error(body.error ?? "Could not label the chats.");
      setNote(`${body.labeled} labelled${body.remaining ? `, ${body.remaining} left` : ""}.`);
      router.refresh();
    } catch (err) {
      setNote(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  if (pending === 0 && !note) return null;
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <button type="button" onClick={run} disabled={busy} className={BTN_XS}>
        {busy ? "Labelling…" : `Label ${Math.min(pending, 200)} new chats`}
      </button>
      {note && <span className="text-xs text-foreground-muted">{note}</span>}
    </span>
  );
}
