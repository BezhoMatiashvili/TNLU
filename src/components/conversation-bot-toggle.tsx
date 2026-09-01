"use client";

import { useState } from "react";

export function ConversationBotToggle({
  conversationId,
  initialEnabled,
}: {
  conversationId: string;
  initialEnabled: boolean;
}) {
  const [enabled, setEnabled] = useState(initialEnabled);
  const [saving, setSaving] = useState(false);

  async function toggle() {
    const next = !enabled;
    setSaving(true);
    setEnabled(next);
    try {
      await fetch(`/api/conversations/${conversationId}/bot-toggle`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: next }),
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <label className="flex items-center gap-2 text-sm">
      <input type="checkbox" checked={enabled} disabled={saving} onChange={toggle} />
      Bot auto-replies in this conversation
    </label>
  );
}
