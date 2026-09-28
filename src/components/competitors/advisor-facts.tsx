"use client";

import { useState } from "react";
import { BTN_PRIMARY, INPUT, LABEL } from "@/components/ui/styles";

/**
 * The few facts no data can know — pay on delivery, warranty, installation, plus free notes (real
 * specs, delivery terms). Until confirmed, every writer lists them as "needs confirmation" and never
 * promises them. Saved to AppSetting competitor_offer_facts.
 */

export type OwnerTermsView = {
  payOnDelivery: "yes_nationwide" | "tbilisi_only" | "no" | "unconfirmed";
  warrantyMonths: number | "unconfirmed";
  installation: "free" | "paid" | "diy_only" | "unconfirmed";
  notes: string | null;
  updatedAt: string | null;
};

const PAY: Record<OwnerTermsView["payOnDelivery"], string> = {
  unconfirmed: "Not confirmed yet",
  yes_nationwide: "Yes — anywhere in Georgia",
  tbilisi_only: "Tbilisi only",
  no: "No — paid before shipping",
};
const INSTALL: Record<OwnerTermsView["installation"], string> = {
  unconfirmed: "Not confirmed yet",
  free: "Free installation",
  paid: "Installation for a fee",
  diy_only: "No service — customer installs",
};

export function AdvisorFacts({ initial }: { initial: OwnerTermsView }) {
  const [terms, setTerms] = useState(initial);
  const [warranty, setWarranty] = useState(initial.warrantyMonths === "unconfirmed" ? "" : String(initial.warrantyMonths));
  const [warrantyKnown, setWarrantyKnown] = useState(initial.warrantyMonths !== "unconfirmed");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const unconfirmed = [terms.payOnDelivery === "unconfirmed", terms.warrantyMonths === "unconfirmed", terms.installation === "unconfirmed"].filter(Boolean).length;

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMessage(null);
    const months = warrantyKnown ? Math.max(0, Math.min(120, Math.round(Number(warranty) || 0))) : "unconfirmed";
    try {
      const res = await fetch("/api/competitors/advisor/facts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ payOnDelivery: terms.payOnDelivery, warrantyMonths: months, installation: terms.installation, notes: terms.notes?.trim() || null }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? "Could not save.");
      setTerms(body.terms);
      setMessage("Saved — the advisor and the checker use these from now on.");
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className="group rounded-xl border border-border bg-surface">
      <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 px-4 py-2 text-sm font-medium [&::-webkit-details-marker]:hidden">
        <span>Facts only you can confirm {unconfirmed > 0 && <span className="text-warning">· {unconfirmed} unconfirmed</span>}</span>
        <span className="text-foreground-muted group-open:rotate-180">▾</span>
      </summary>
      <form onSubmit={save} className="grid gap-3 px-4 pb-4 sm:grid-cols-3">
        <p className="text-xs text-foreground-muted sm:col-span-3">
          Ads never promise these until you confirm them here. Everything else the advisor says about our products comes from the catalog and our own ads.
        </p>
        <label>
          <span className={LABEL}>Pay the courier on delivery?</span>
          <select className={INPUT} value={terms.payOnDelivery} onChange={(e) => setTerms({ ...terms, payOnDelivery: e.target.value as OwnerTermsView["payOnDelivery"] })}>
            {Object.entries(PAY).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </label>
        <label>
          <span className={LABEL}>Warranty</span>
          <div className="flex gap-2">
            <select className={INPUT} value={warrantyKnown ? "known" : "unconfirmed"} onChange={(e) => setWarrantyKnown(e.target.value === "known")}>
              <option value="unconfirmed">Not confirmed yet</option>
              <option value="known">Months (0 = none)</option>
            </select>
            {warrantyKnown && <input className={`${INPUT} w-20`} inputMode="numeric" value={warranty} onChange={(e) => setWarranty(e.target.value.replace(/\D/g, ""))} aria-label="Warranty months" />}
          </div>
        </label>
        <label>
          <span className={LABEL}>Installation</span>
          <select className={INPUT} value={terms.installation} onChange={(e) => setTerms({ ...terms, installation: e.target.value as OwnerTermsView["installation"] })}>
            {Object.entries(INSTALL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </label>
        <label className="sm:col-span-3">
          <span className={LABEL}>Other confirmed facts, one per line (real specs, delivery terms…)</span>
          <textarea
            className={`${INPUT} min-h-20`}
            value={terms.notes ?? ""}
            onChange={(e) => setTerms({ ...terms, notes: e.target.value })}
            placeholder={"e.g. 3MP picture, infrared night vision ~10 m\nDelivery: Tbilisi 5 ₾ same day, regions 10 ₾ in 2 days"}
            maxLength={1_000}
          />
        </label>
        <div className="flex flex-wrap items-center gap-3 sm:col-span-3">
          <button type="submit" disabled={busy} className={BTN_PRIMARY}>{busy ? "Saving…" : "Save"}</button>
          {message && <span className="text-sm text-foreground-muted">{message}</span>}
          {terms.updatedAt && !message && <span className="text-xs text-foreground-muted">Last confirmed {new Date(terms.updatedAt).toLocaleString()}</span>}
        </div>
      </form>
    </details>
  );
}
