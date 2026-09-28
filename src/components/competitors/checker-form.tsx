"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { cn } from "@/lib/utils";
import { BTN_PRIMARY, INPUT, LABEL } from "@/components/ui/styles";

/** The draft to pre-flight: product, primary text, headline, button, and an optional video or image (≤ 19 MB). */

const MAX_BYTES = 19 * 1024 * 1024;
const CTAS: [string, string][] = [
  ["MESSAGE_PAGE", "Send message"],
  ["WHATSAPP_MESSAGE", "Send WhatsApp message"],
  ["SHOP_NOW", "Shop now"],
  ["LEARN_MORE", "Learn more"],
  ["ORDER_NOW", "Order now"],
  ["CALL_NOW", "Call now"],
];

export function CheckerForm({ products, defaultSku }: { products: { sku: string; label: string }[]; defaultSku?: string | null }) {
  const router = useRouter();
  const [productSku, setProductSku] = useState(defaultSku ?? products[0]?.sku ?? "");
  const [primaryText, setPrimaryText] = useState("");
  const [headline, setHeadline] = useState("");
  const [cta, setCta] = useState("MESSAGE_PAGE");
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (file && file.size > MAX_BYTES) return setError("The file is too large (max 19 MB). Export a smaller version.");
    if (!file && !primaryText.trim()) return setError("Add the ad text, a video or an image.");
    setBusy(true);
    setError(null);
    try {
      const form = new FormData();
      form.set("productSku", productSku);
      form.set("primaryText", primaryText);
      form.set("headline", headline);
      form.set("cta", cta);
      if (file) form.set("file", file);
      const res = await fetch("/api/competitors/check", { method: "POST", body: form });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? "Could not start the check.");
      router.push(`/competitors/check/${body.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2">
      <label>
        <span className={LABEL}>Our product</span>
        <select className={INPUT} value={productSku} onChange={(e) => setProductSku(e.target.value)}>
          {products.map((p) => <option key={p.sku} value={p.sku}>{p.label}</option>)}
        </select>
      </label>
      <label>
        <span className={LABEL}>Button</span>
        <select className={INPUT} value={cta} onChange={(e) => setCta(e.target.value)}>
          {CTAS.map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
      </label>
      <label className="sm:col-span-2">
        <span className={LABEL}>Primary text (Georgian)</span>
        <textarea className={cn(INPUT, "min-h-28")} value={primaryText} onChange={(e) => setPrimaryText(e.target.value)} maxLength={5_000} lang="ka" />
      </label>
      <label>
        <span className={LABEL}>Headline</span>
        <input className={INPUT} value={headline} onChange={(e) => setHeadline(e.target.value)} maxLength={255} lang="ka" />
      </label>
      <label>
        <span className={LABEL}>Video or image (optional, ≤ 19 MB)</span>
        <input
          type="file"
          accept="video/mp4,video/quicktime,image/jpeg,image/png,image/webp"
          className={cn(INPUT, "py-1.5")}
          onChange={(e) => setFile(e.target.files?.[0] ?? null)}
        />
      </label>
      <div className="flex flex-wrap items-center gap-3 sm:col-span-2">
        <button type="submit" disabled={busy || !productSku} className={BTN_PRIMARY}>
          {busy ? "Uploading…" : "Check before spending"}
        </button>
        <span className="text-xs text-foreground-muted">Takes 1–2 minutes: Gemini watches the creative, Jev judges it like a competitor ad, then it is compared with what wins.</span>
      </div>
      {error && <p className="text-sm text-critical sm:col-span-2">{error}</p>}
    </form>
  );
}
