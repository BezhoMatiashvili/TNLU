"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { BTN_XS } from "@/components/ui/styles";

/** Owner override of Jev's verdict — sticks across future scans. */
export function AdvertiserStatus({ pageId, status }: { pageId: string; status: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const next = status === "competitor" ? "ignored" : "competitor";

  async function flip() {
    setBusy(true);
    try {
      await fetch(`/api/competitors/pages/${pageId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: next }),
      });
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <button type="button" onClick={flip} disabled={busy} className={BTN_XS}>
      {next === "ignored" ? "Not a competitor" : "Mark competitor"}
    </button>
  );
}
