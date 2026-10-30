"use client";

import { useEffect, useState } from "react";
import { cn, isMoneyInput, normalizeDecimalInput } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { BTN_DANGER, BTN_PRIMARY, INPUT, LABEL } from "@/components/ui/styles";
import type { UnitCost, UnitCostRow } from "@/lib/dashboard/costs";

/**
 * Settings → unit costs. One row per item (inactive ones too — the 64GB card is sold only inside
 * kits), with what Home counts now and by which rule, and the owner's own figure. The root
 * carries id="costs" so Home can link here when a margin is unknown.
 *
 * Georgian copy (the owner's language for the new panels) lives here until the integrator folds
 * it into lib/dashboard/labels.ts.
 */
const T = {
  intro:
    "თითოეული ნივთის თვითღირებულება — რა დაგიჯდათ ერთი ცალი საწყობამდე (საქონელი, ტრანსპორტი, განბაჟება), ლარში. მთავარ გვერდზე მოგება და კამერების მარჟა აქედან ითვლება.",
  noAds: "რეკლამის ხარჯი აქ არ ჩართოთ — მოგებიდან ის ცალკე აკლდება.",
  kits: "ნაკრებს ცალკე ფასი არ აქვს: 64GB ბარათის ფასი ბარათის სტრიქონში შეიყვანეთ — ნაკრების კამერას ის ავტომატურად დაემატება.",
  precedence:
    "შესყიდვის მიღებული პარტია თუ ჩაიწერება, მისი საშუალო ფასი ჩაანაცვლებს აქ შეყვანილს. ფასი, რომელიც არ ვიცით, არასდროს ითვლება 0-ად.",
  loading: "იტვირთება…",
  loadFailed: "თვითღირებულებების ჩატვირთვა ვერ მოხერხდა.",
  empty: "ნივთები ჯერ არ არის.",
  inactive: "არააქტიური",
  sells: (price: string) => `იყიდება ${price}`,
  now: "ახლა ითვლება",
  unknown: "უცნობია",
  rule: {
    received_avg: (units: number) => `მიღებული პარტიების საშუალო (${units} ც.)`,
    manual: "ხელით შეყვანილი",
    latest_batch: (po: number | null, status: string) => `შესყიდვა PO #${po ?? "?"} (${status}) — ჯერ არ მიღებულა`,
    none: "ფასი არ არის შეყვანილი",
  },
  poStatus: { draft: "მონახაზი", ordered: "შეკვეთილი", shipped: "გზაშია", received: "მიღებული" } as Record<string, string>,
  overridden: "მიღებული პარტიის ფასი არსებობს, ამიტომ ხელით შეყვანილი ფასი ახლა არ გამოიყენება.",
  setAt: (when: string) => `შეყვანილია ${when}`,
  priceLabel: "ფასი, ₾",
  pricePlaceholder: "მაგ. 62.31",
  noteLabel: "შენიშვნა (არასავალდებულო)",
  notePlaceholder: "მაგ. PO #8, ბარათის გარეშე",
  save: "შენახვა",
  saving: "ინახება…",
  remove: "წაშლა",
  removing: "იშლება…",
  removeHint: "ველი ცარიელია: „წაშლა“ ფასს მოხსნის და ნივთის თვითღირებულება უცნობი გახდება (არა 0).",
  saved: "შენახულია.",
  invalid: (max: number) => `შეიყვანეთ თანხა 0-დან ${max}-მდე, წერტილის შემდეგ მაქსიმუმ 2 ციფრით (მაგ. 62.31).`,
  saveFailed: "შენახვა ვერ მოხერხდა — შეამოწმეთ ინტერნეტი და სცადეთ თავიდან.",
};

const MONTHS_KA = ["იან", "თებ", "მარ", "აპრ", "მაი", "ივნ", "ივლ", "აგვ", "სექ", "ოქტ", "ნოე", "დეკ"];
/** Georgia is UTC+4 all year; dates are shown as Tbilisi days whatever the phone's zone. */
const TBILISI_OFFSET_MS = 4 * 3_600_000;

type Limits = { maxGel: number; maxNoteChars: number };
type Draft = { gel: string; note: string };
type Payload = { items: UnitCostRow[]; limits: Limits };

function formatGel(gel: number): string {
  return `${gel.toLocaleString("en-US", { maximumFractionDigits: 2 })} ₾`;
}

function formatDate(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const local = new Date(ms + TBILISI_OFFSET_MS).toISOString();
  return `${Number(local.slice(8, 10))} ${MONTHS_KA[Number(local.slice(5, 7)) - 1] ?? ""} ${local.slice(0, 4)}`;
}

function ruleText(cost: UnitCost): string {
  switch (cost.rule) {
    case "received_avg":
      return T.rule.received_avg(cost.receivedUnits);
    case "manual":
      return T.rule.manual;
    case "latest_batch":
      return T.rule.latest_batch(cost.poNumber, T.poStatus[cost.poStatus ?? ""] ?? cost.poStatus ?? "");
    default:
      return T.rule.none;
  }
}

function draftOf(row: UnitCostRow): Draft {
  return { gel: row.manual ? String(row.manual.gel) : "", note: row.manual?.note ?? "" };
}

export function UnitCostSettings() {
  const [rows, setRows] = useState<UnitCostRow[] | null>(null);
  const [limits, setLimits] = useState<Limits>({ maxGel: 100_000, maxNoteChars: 200 });
  const [loadError, setLoadError] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saved, setSaved] = useState<string | null>(null);

  /** Keeps unsaved edits on other rows; only the row just saved is reset to what is stored. */
  function apply(payload: Payload, savedId?: string) {
    setRows(payload.items);
    setLimits(payload.limits);
    setDrafts((current) => {
      const next: Record<string, Draft> = {};
      for (const row of payload.items) {
        next[row.productId] = row.productId === savedId || !current[row.productId] ? draftOf(row) : current[row.productId];
      }
      return next;
    });
  }

  useEffect(() => {
    fetch("/api/settings/unit-costs")
      .then(async (res) => {
        const json = await res.json();
        if (!res.ok) throw new Error(json.error ?? T.loadFailed);
        apply(json);
      })
      .catch(() => setLoadError(T.loadFailed));
  }, []);

  function edit(productId: string, field: keyof Draft, value: string) {
    setSaved(null);
    setErrors((e) => ({ ...e, [productId]: "" }));
    setDrafts((d) => ({ ...d, [productId]: { ...(d[productId] ?? { gel: "", note: "" }), [field]: value } }));
  }

  async function put(productId: string, gel: number | null, note: string | null) {
    setBusy(productId);
    setSaved(null);
    setErrors((e) => ({ ...e, [productId]: "" }));
    try {
      const res = await fetch("/api/settings/unit-costs", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ productId, gel, note }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setErrors((e) => ({ ...e, [productId]: json.error ?? T.saveFailed }));
        return;
      }
      apply(json, productId);
      setSaved(productId);
    } catch {
      setErrors((e) => ({ ...e, [productId]: T.saveFailed }));
    } finally {
      setBusy(null);
    }
  }

  function handleSave(row: UnitCostRow) {
    const draft = drafts[row.productId] ?? draftOf(row);
    const value = normalizeDecimalInput(draft.gel);
    // An emptied field removes the owner's figure: the cost becomes unknown, never 0.
    if (value === "") {
      if (row.manual) void put(row.productId, null, null);
      return;
    }
    if (!isMoneyInput(value) || Number(value) > limits.maxGel) {
      setErrors((e) => ({ ...e, [row.productId]: T.invalid(limits.maxGel) }));
      return;
    }
    void put(row.productId, Number(value), draft.note.trim() || null);
  }

  return (
    <div id="costs" className="flex flex-col gap-4">
      <div className="flex flex-col gap-1 text-sm text-foreground-muted [overflow-wrap:anywhere]">
        <p>{T.intro}</p>
        <p>{T.noAds}</p>
        <p>{T.kits}</p>
        <p>{T.precedence}</p>
      </div>

      {rows == null ? (
        <p className={cn("text-sm", loadError ? "text-critical" : "text-foreground-muted")}>{loadError ?? T.loading}</p>
      ) : rows.length === 0 ? (
        <p className="text-sm text-foreground-muted">{T.empty}</p>
      ) : (
        <ul className="flex flex-col divide-y divide-border">
          {rows.map((row) => {
            const draft = drafts[row.productId] ?? draftOf(row);
            const value = normalizeDecimalInput(draft.gel);
            const stored = draftOf(row);
            const removing = value === "" && row.manual != null;
            const dirty = value !== stored.gel || draft.note.trim() !== stored.note;
            const isBusy = busy === row.productId;
            const id = row.productId;
            return (
              <li key={id} className="flex flex-col gap-2 py-3">
                <div className="min-w-0 text-sm [overflow-wrap:anywhere]">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{row.nameKa || row.name}</span>
                    {!row.isActive && <Badge variant="neutral">{T.inactive}</Badge>}
                  </div>
                  <div className="text-xs text-foreground-muted">
                    {row.sku} · {T.sells(formatGel(row.salePriceGel))}
                  </div>
                  <p className="mt-1">
                    <span className="text-foreground-muted">{T.now}: </span>
                    {row.cost.gel == null ? (
                      <span className="font-medium text-warning">{T.unknown}</span>
                    ) : (
                      <span className="font-medium tabular-nums">{formatGel(row.cost.gel)}</span>
                    )}
                    <span className="text-foreground-muted"> · {ruleText(row.cost)}</span>
                  </p>
                  {row.cost.rule === "received_avg" && row.manual && (
                    <p className="text-xs text-warning">{T.overridden}</p>
                  )}
                  {row.manual && <p className="text-xs text-foreground-muted">{T.setAt(formatDate(row.manual.setAt))}</p>}
                </div>

                <div className="grid gap-2 sm:grid-cols-[minmax(0,9rem)_minmax(0,1fr)_auto] sm:items-end">
                  <div className="min-w-0">
                    <label htmlFor={`unit-cost-gel-${id}`} className={LABEL}>
                      {T.priceLabel}
                    </label>
                    <input
                      id={`unit-cost-gel-${id}`}
                      type="text"
                      inputMode="decimal"
                      autoComplete="off"
                      value={draft.gel}
                      onChange={(e) => edit(id, "gel", e.target.value)}
                      placeholder={T.pricePlaceholder}
                      aria-invalid={Boolean(errors[id]) || undefined}
                      className={INPUT}
                    />
                  </div>
                  <div className="min-w-0">
                    <label htmlFor={`unit-cost-note-${id}`} className={LABEL}>
                      {T.noteLabel}
                    </label>
                    <input
                      id={`unit-cost-note-${id}`}
                      type="text"
                      autoComplete="off"
                      maxLength={limits.maxNoteChars}
                      value={draft.note}
                      onChange={(e) => edit(id, "note", e.target.value)}
                      placeholder={T.notePlaceholder}
                      className={INPUT}
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => handleSave(row)}
                    disabled={busy !== null || (removing ? false : value === "" || !dirty)}
                    className={removing ? BTN_DANGER : BTN_PRIMARY}
                  >
                    {removing ? (isBusy ? T.removing : T.remove) : isBusy ? T.saving : T.save}
                  </button>
                </div>
                {removing && <p className="text-xs text-foreground-muted [overflow-wrap:anywhere]">{T.removeHint}</p>}
                {errors[id] && (
                  <p role="alert" className="text-sm text-critical [overflow-wrap:anywhere]">
                    {errors[id]}
                  </p>
                )}
                {saved === id && (
                  <p role="status" className="text-sm text-success-text">
                    {T.saved}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
