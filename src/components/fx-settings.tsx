"use client";

import { useEffect, useState } from "react";
import { cn, normalizeDecimalInput } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { BTN_DANGER, BTN_PRIMARY, INPUT, LABEL } from "@/components/ui/styles";
import type { FxErrorKind, RateLookup } from "@/lib/fx/core";
import type { FxCurrencyOverview, FxOverview } from "@/lib/fx/sync";

/**
 * Settings → exchange rate. Shows the NBG rate Home converts ad spend with, how well recent
 * spend days are covered, and the owner's fallback rate. The root carries id="fx": Home's To-do
 * links here (/settings#fx) when a spend day has no rate.
 *
 * Georgian copy (the owner's language for the new panels) lives here until the integrator folds
 * it into lib/dashboard/labels.ts.
 */
const T = {
  intro:
    "რეკლამის ხარჯი Meta-ს ანგარიშის ვალუტაშია (აშშ დოლარი). მთავარ გვერდზე ის ლარად გადაიყვანება საქართველოს ეროვნული ბანკის (NBG) ოფიციალური კურსით — ყოველი დღე იმ დღის კურსით.",
  manualHint: (days: number) =>
    `სარეზერვო კურსი გამოიყენება მხოლოდ მაშინ, როცა NBG-ის კურსი იმ დღისთვის არ გვაქვს ან ${days} დღეზე მეტით ძველია.`,
  loading: "იტვირთება…",
  loadFailed: "კურსების ჩატვირთვა ვერ მოხერხდა.",
  latestNbg: "NBG-ის ბოლო კურსი",
  noNbgYet: "NBG-ის კურსი ჯერ არ ჩამოტვირთულა.",
  daysOld: (days: number) => `${days} დღის წინანდელი`,
  today: "დღევანდელი ხარჯისთვის",
  todayMissing: "კურსი არ არის — ხარჯი ლარში ვერ ითვლება",
  viaManual: "სარეზერვო კურსი",
  badgeNbg: "NBG",
  badgeStale: (days: number) => `NBG · ${days} დღის`,
  badgeManual: "სარეზერვო",
  badgeMissing: "კურსი არ არის",
  notBilled: "სარეკლამო ანგარიში ამ ვალუტით არ იხდის.",
  coverage: (days: number, spendDays: number) => `ბოლო ${days} დღე: ხარჯი იყო ${spendDays} დღეს`,
  coverageNone: (days: number) => `ბოლო ${days} დღეში რეკლამის ხარჯი არ ყოფილა.`,
  covNbg: "NBG-ის კურსით",
  covStale: "ძველი NBG კურსით",
  covManual: "სარეზერვო კურსით",
  covMissing: "კურსის გარეშე",
  manualLabel: (currency: string) => `სარეზერვო კურსი: ლარი 1 ${currency}-ზე`,
  placeholder: "მაგ. 2.70",
  manualSetAt: (when: string) => `შეყვანილია ${when}`,
  save: "შენახვა",
  saving: "ინახება…",
  remove: "წაშლა",
  removing: "იშლება…",
  saved: "შენახულია.",
  invalid: (min: number, max: number) =>
    `შეიყვანეთ რიცხვი ${min}-დან ${max}-მდე, წერტილის შემდეგ მაქსიმუმ 4 ციფრით (მაგ. 2.7012).`,
  saveFailed: "შენახვა ვერ მოხერხდა — შეამოწმეთ ინტერნეტი და სცადეთ თავიდან.",
  autoOn: "NBG-ის კურსი ავტომატურად ახლდება ყოველ 6 საათში.",
  autoOff:
    "ამ სერვერზე NBG-ის ავტომატური განახლება გამორთულია (TNLU_FX_SYNC) — გამოიყენება ბოლო შენახული ან სარეზერვო კურსი.",
  lastSuccess: (when: string) => `ბოლო წარმატებული განახლება: ${when}`,
  neverSynced: "NBG-დან კურსი ჯერ არასდროს ჩამოტვირთულა.",
  lastFailed: (when: string, reason: string) => `ბოლო მცდელობა ვერ შესრულდა (${when}): ${reason}.`,
  errorKind: {
    network: "NBG-ს ვერ დავუკავშირდით",
    http: "NBG-მ შეცდომით უპასუხა",
    unreadable: "NBG-ის პასუხი ვერ წავიკითხეთ",
    format: "NBG-ის პასუხი მოულოდნელი ფორმისაა",
    unexpected: "მოულოდნელი შეცდომა",
  } satisfies Record<FxErrorKind, string>,
};

const MONTHS_KA = ["იან", "თებ", "მარ", "აპრ", "მაი", "ივნ", "ივლ", "აგვ", "სექ", "ოქტ", "ნოე", "დეკ"];
/** Georgia is UTC+4 all year; times are shown in Tbilisi time whatever the phone's zone. */
const TBILISI_OFFSET_MS = 4 * 3_600_000;
/** Up to four places: NBG quotes 2.5957. */
const RATE_INPUT = /^\d+(\.\d{1,4})?$/;

/** "2026-10-29" → "29 ოქტ" (the year only when it isn't this one). */
function formatDay(key: string, thisYear: string): string {
  const day = `${Number(key.slice(8, 10))} ${MONTHS_KA[Number(key.slice(5, 7)) - 1] ?? ""}`;
  return key.slice(0, 4) === thisYear ? day : `${day} ${key.slice(0, 4)}`;
}

/** An instant → "30 ოქტ, 14:05" in Tbilisi time. */
function formatWhen(iso: string, thisYear: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const local = new Date(ms + TBILISI_OFFSET_MS).toISOString();
  return `${formatDay(local.slice(0, 10), thisYear)}, ${local.slice(11, 16)}`;
}

function formatRate(gelPerUnit: number): string {
  return gelPerUnit.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 });
}

function rateBadge(lookup: RateLookup, maxStaleDays: number) {
  if (lookup.source === "nbg") {
    const stale = (lookup.staleDays ?? 0) > maxStaleDays;
    return (
      <Badge variant={stale ? "warning" : "success"}>
        {stale ? T.badgeStale(lookup.staleDays ?? 0) : T.badgeNbg}
      </Badge>
    );
  }
  if (lookup.source === "manual") return <Badge variant="accent">{T.badgeManual}</Badge>;
  return <Badge variant="critical">{T.badgeMissing}</Badge>;
}

export function FxSettings() {
  const [overview, setOverview] = useState<FxOverview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<{ currency: string; action: "save" | "remove" } | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saved, setSaved] = useState<string | null>(null);

  function show(next: FxOverview) {
    setOverview(next);
    setDrafts(
      Object.fromEntries(
        next.currencies.map((c) => [c.currency, c.manualGelPerUnit == null ? "" : String(c.manualGelPerUnit)]),
      ),
    );
  }

  useEffect(() => {
    fetch("/api/settings/fx")
      .then(async (res) => {
        const json = await res.json();
        if (!res.ok) throw new Error(json.error ?? T.loadFailed);
        show(json);
      })
      .catch(() => setLoadError(T.loadFailed));
  }, []);

  async function put(currency: string, gelPerUnit: number | null) {
    setBusy({ currency, action: gelPerUnit == null ? "remove" : "save" });
    setErrors((e) => ({ ...e, [currency]: "" }));
    setSaved(null);
    try {
      const res = await fetch("/api/settings/fx", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ currency, gelPerUnit }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setErrors((e) => ({ ...e, [currency]: json.error ?? T.saveFailed }));
        return;
      }
      show(json);
      setSaved(currency);
    } catch {
      setErrors((e) => ({ ...e, [currency]: T.saveFailed }));
    } finally {
      setBusy(null);
    }
  }

  function handleSave(currency: string) {
    if (!overview) return;
    const { minGelPerUnit, maxGelPerUnit } = overview.limits;
    const value = normalizeDecimalInput(drafts[currency] ?? "");
    const rate = Number(value);
    if (!RATE_INPUT.test(value) || rate < minGelPerUnit || rate > maxGelPerUnit) {
      setErrors((e) => ({ ...e, [currency]: T.invalid(minGelPerUnit, maxGelPerUnit) }));
      return;
    }
    void put(currency, rate);
  }

  if (!overview) {
    return (
      <div id="fx" className="flex flex-col gap-2">
        <p className="text-sm text-foreground-muted [overflow-wrap:anywhere]">{T.intro}</p>
        <p className={cn("text-sm", loadError ? "text-critical" : "text-foreground-muted")}>{loadError ?? T.loading}</p>
      </div>
    );
  }

  // A const keeps the non-null narrowing inside the closure below.
  const view = overview;
  const thisYear = view.today.slice(0, 4);
  const { status } = view;

  function currencyBlock(c: FxCurrencyOverview) {
    const draft = drafts[c.currency] ?? "";
    const isBusy = busy?.currency === c.currency;
    const dirty = normalizeDecimalInput(draft) !== (c.manualGelPerUnit == null ? "" : String(c.manualGelPerUnit));
    const cov = c.coverage;
    const coverageParts = [
      cov.nbg > 0 && `${T.covNbg} ${cov.nbg}`,
      cov.staleNbg > 0 && `${T.covStale} ${cov.staleNbg}`,
      cov.manual > 0 && `${T.covManual} ${cov.manual}`,
    ].filter(Boolean);

    return (
      <section
        key={c.currency}
        aria-labelledby={`fx-${c.currency}`}
        className="flex flex-col gap-3 rounded-lg border border-border p-3"
      >
        <div className="flex flex-wrap items-center gap-2">
          <h4 id={`fx-${c.currency}`} className="text-sm font-semibold">
            {c.currency}
          </h4>
          {rateBadge(c.today, view.maxStaleDays)}
        </div>

        <div className="flex flex-col gap-1 text-sm [overflow-wrap:anywhere]">
          <p>
            <span className="text-foreground-muted">{T.latestNbg}: </span>
            {c.latestNbg ? (
              <>
                <span className="tabular-nums">
                  1 {c.currency} = {formatRate(c.latestNbg.gelPerUnit)} ₾
                </span>{" "}
                <span className="text-foreground-muted">({formatDay(c.latestNbg.day, thisYear)})</span>
                {c.latestNbg.ageDays > view.maxStaleDays && (
                  <span className="text-warning"> · {T.daysOld(c.latestNbg.ageDays)}</span>
                )}
              </>
            ) : (
              <span className="text-foreground-muted">{T.noNbgYet}</span>
            )}
          </p>
          <p>
            <span className="text-foreground-muted">{T.today}: </span>
            {c.today.gelPerUnit == null ? (
              <span className="text-critical">{T.todayMissing}</span>
            ) : (
              <>
                <span className="tabular-nums">
                  1 {c.currency} = {formatRate(c.today.gelPerUnit)} ₾
                </span>{" "}
                <span className="text-foreground-muted">
                  ·{" "}
                  {c.today.source === "manual"
                    ? T.viaManual
                    : `NBG${c.today.rateDay ? `, ${formatDay(c.today.rateDay, thisYear)}` : ""}`}
                </span>
              </>
            )}
          </p>
          <p className="text-foreground-muted">
            {cov.spendDays === 0 ? (
              T.coverageNone(view.coverageDays)
            ) : (
              <>
                {T.coverage(view.coverageDays, cov.spendDays)}
                {coverageParts.length > 0 && <> — {coverageParts.join(" · ")}</>}
                {cov.missing > 0 && (
                  <span className="text-critical">
                    {coverageParts.length > 0 ? " · " : " — "}
                    {T.covMissing} {cov.missing}
                  </span>
                )}
              </>
            )}
          </p>
          {!c.inAdAccounts && <p className="text-foreground-muted">{T.notBilled}</p>}
        </div>

        <div className="flex flex-col gap-2">
          <div className="grid gap-2 sm:grid-cols-[minmax(0,12rem)_auto_auto] sm:items-end">
            <div className="min-w-0">
              <label htmlFor={`fx-manual-${c.currency}`} className={cn(LABEL, "[overflow-wrap:anywhere]")}>
                {T.manualLabel(c.currency)}
              </label>
              <input
                id={`fx-manual-${c.currency}`}
                type="text"
                inputMode="decimal"
                autoComplete="off"
                value={draft}
                onChange={(e) => {
                  setSaved(null);
                  setDrafts((d) => ({ ...d, [c.currency]: e.target.value }));
                }}
                placeholder={T.placeholder}
                aria-invalid={Boolean(errors[c.currency]) || undefined}
                className={INPUT}
              />
            </div>
            <div className="flex flex-wrap gap-2 sm:contents">
              <button
                type="button"
                onClick={() => handleSave(c.currency)}
                disabled={busy !== null || !draft.trim() || !dirty}
                className={BTN_PRIMARY}
              >
                {isBusy && busy?.action === "save" ? T.saving : T.save}
              </button>
              {c.manualGelPerUnit != null && (
                <button
                  type="button"
                  onClick={() => void put(c.currency, null)}
                  disabled={busy !== null}
                  className={BTN_DANGER}
                >
                  {isBusy && busy?.action === "remove" ? T.removing : T.remove}
                </button>
              )}
            </div>
          </div>
          {c.manualGelPerUnit != null && view.manualUpdatedAt && (
            <p className="text-xs text-foreground-muted">{T.manualSetAt(formatWhen(view.manualUpdatedAt, thisYear))}</p>
          )}
          {errors[c.currency] && (
            <p role="alert" className="text-sm text-critical [overflow-wrap:anywhere]">
              {errors[c.currency]}
            </p>
          )}
          {saved === c.currency && (
            <p role="status" className="text-sm text-success-text">
              {T.saved}
            </p>
          )}
        </div>
      </section>
    );
  }

  return (
    <div id="fx" className="flex flex-col gap-4">
      <div className="flex flex-col gap-1 text-sm text-foreground-muted [overflow-wrap:anywhere]">
        <p>{T.intro}</p>
        <p>{T.manualHint(overview.maxStaleDays)}</p>
      </div>

      {overview.currencies.map(currencyBlock)}

      <div className="flex flex-col gap-1 text-sm [overflow-wrap:anywhere]">
        <p className="text-foreground-muted">{overview.autoSync ? T.autoOn : T.autoOff}</p>
        <p className="text-foreground-muted">
          {status.lastSuccessAt ? T.lastSuccess(formatWhen(status.lastSuccessAt, thisYear)) : T.neverSynced}
        </p>
        {status.lastError && status.lastAttemptAt && (
          <p className="text-critical">
            {T.lastFailed(formatWhen(status.lastAttemptAt, thisYear), T.errorKind[status.lastErrorKind ?? "unexpected"])}
            <span className="block text-xs text-foreground-muted">{status.lastError}</span>
          </p>
        )}
      </div>
    </div>
  );
}
