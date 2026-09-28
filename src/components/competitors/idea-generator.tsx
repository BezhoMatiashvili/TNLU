"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { cn } from "@/lib/utils";
import { BTN_PRIMARY, INPUT, LABEL } from "@/components/ui/styles";

export type ProductChoice = { sku: string; label: string };

/** Asks the writer model for 3 ads for one of our products, optionally modelled on a competitor ad (Jev then checks each). */
export function IdeaGenerator({ products, sourceAdId, compact }: { products: ProductChoice[]; sourceAdId?: string; compact?: boolean }) {
  const router = useRouter();
  const [productSku, setProductSku] = useState(products[0]?.sku ?? "");
  const [instructions, setInstructions] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/competitors/ideas", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ productSku, sourceAdId: sourceAdId ?? null, instructions: instructions || null }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? "Could not write the ads.");
      router.push(`/competitors/ideas#${body.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className={cn("grid gap-3", !compact && "sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)_auto] sm:items-end")}>
      <label>
        <span className={LABEL}>Our product</span>
        <select value={productSku} onChange={(e) => setProductSku(e.target.value)} className={INPUT}>
          {products.map((p) => (
            <option key={p.sku} value={p.sku}>
              {p.label}
            </option>
          ))}
        </select>
      </label>
      <label>
        <span className={LABEL}>Anything specific? (optional)</span>
        <input value={instructions} onChange={(e) => setInstructions(e.target.value)} placeholder="e.g. aim at village houses, 15-second video" className={INPUT} />
      </label>
      <button type="submit" disabled={busy || !productSku} className={BTN_PRIMARY}>
        {busy ? "Writing 3 ads… (~1 min)" : sourceAdId ? "Recreate for our product" : "Write 3 new ads"}
      </button>
      {error && <p className="text-sm text-critical sm:col-span-3">{error}</p>}
    </form>
  );
}
