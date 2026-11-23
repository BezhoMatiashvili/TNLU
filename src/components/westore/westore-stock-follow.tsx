"use client";

import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { BTN_DANGER, BTN_PRIMARY } from "@/components/ui/styles";
import { useTwoTap } from "@/components/westore/westore-send-panel";
import { actorKa, kaAgo, kaDateTime } from "@/components/westore/westore-ui";
import type { FollowState, FollowStateItem } from "@/lib/westore/stockFollow";

/**
 * Settings → Westore → "stock follows Westore": the owner's third switch, and what the last round did
 * (lib/westore/stockFollow.ts). Same look and rules as the other two switches: off is one tap, on takes
 * two. It reads its own route, so the rest of the card doesn't have to know about it. Georgian.
 */

type View = { switch: { enabled: boolean; changedAt: string | null; changedBy: string | null }; state: FollowState | null };

const REFRESH_MS = 60_000;
const STALE_MS = 2 * 3_600_000;

const T = {
  title: "მარაგის დაკავშირება Westore-თან",
  help: "ჩართულისას თავისუფალი მარაგი ავტომატურად უტოლდება Westore-ის თაროზე არსებულს (გამოკლებული შეკვეთები, რომლებიც Westore-ში ჯერ არ არის). თუ დაბრუნებული ამანათი თაროზე დაბრუნდა, მარაგი თავისით გაიზრდება. გამორთულისას მხოლოდ ვითვლით და აქ ვაჩვენებთ, რას შევცვლიდით.",
  on: "ჩართულია",
  off: "გამორთულია",
  turnOn: "ჩართვა",
  turnOff: "გამორთვა",
  confirmOn: "დაადასტურეთ ჩართვა",
  changedBy: (who: string, at: string) => `ბოლოს შეცვალა: ${who}, ${at}`,
  failed: "ვერ შეიცვალა.",
  noRound: "ჯერ არცერთი შემოწმება არ ყოფილა.",
  lastRound: (ago: string) => `ბოლო შემოწმება: ${ago}`,
  stale: "ბოლო შემოწმება დიდი ხნის წინ იყო — მარაგი შეიძლება ძველი იყოს.",
  line: (i: FollowStateItem) =>
    `${i.sku}: Westore-ზე ${i.shelf}, გაუგზავნელი ${i.reserved} → თავისუფალი ${i.target} (ახლა ${i.current})`,
  fine: "სწორია",
  changed: "შეიცვალა",
  wouldChange: "შეიცვლებოდა",
  waits: "გაიზრდება ერთი დამატებითი შემოწმების შემდეგ",
  probable: (n: number) => `${n} შეკვეთა Westore-შია (ტელეფონით დაემთხვა), მაგრამ მიბმული არ არის — მიაბით, რომ მარაგი ზუსტი იყოს.`,
  unlinked: (n: number) => `Westore-ში ${n} ცოცხალი შეკვეთა არც ერთ შეკვეთაზე არ არის მიბმული.`,
  errors: "ზოგი ცვლილება ვერ ჩაიწერა — ვცდით შემდეგ ჯერზე.",
} as const;

const ROUND_REASON_KA: Record<string, string> = {
  shelf_unreadable: "Westore-ის მარაგი ახლა ვერ წავიკითხე — მარაგი უცვლელია.",
  send_in_flight: "Westore-ში გაგზავნა მიმდინარეობს — ცოტა ხანში ვცდით.",
  changed_during_read: "კითხვისას შეკვეთები შეიცვალა — შემდეგ ჯერზე ვცდით.",
  offer_contents_missing: "ნაკრების შემადგენლობა უცნობია — მარაგი უცვლელია.",
};

const ITEM_REASON_KA: Record<string, string> = {
  no_shelf_row: "Westore-ის თაროზე არ ჩანს — უცვლელია",
  host_unavailable: "კამერა თაროზე არ ჩანს — უცვლელია",
  not_followable: "ამ ნივთზე არ მუშაობს — უცვლელია",
};

function itemNote(item: FollowStateItem, applyMode: boolean): string {
  if (item.status === "skipped") return (item.reason && ITEM_REASON_KA[item.reason]) || "უცვლელია";
  if (item.status === "await_confirmation") return T.waits;
  if (item.status === "ok") return item.applied ? T.changed : applyMode ? T.changed : T.wouldChange;
  return T.fine;
}

export function StockFollowRow() {
  const [view, setView] = useState<View | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // When the data was read, for "5 minutes ago" (set with the data, not during render).
  const [now, setNow] = useState(0);
  const tap = useTwoTap();

  useEffect(() => {
    let cancelled = false;
    const load = () =>
      fetch("/api/settings/westore/stock-follow", { cache: "no-store" })
        .then((res) => {
          if (!res.ok) throw new Error(String(res.status));
          return res.json() as Promise<View>;
        })
        .then((next) => {
          if (cancelled) return;
          setView(next);
          setNow(Date.now());
          setLoadError(false);
        })
        .catch(() => {
          if (!cancelled) setLoadError(true);
        });
    load();
    const timer = setInterval(load, REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  async function flip() {
    if (!view) return;
    const enable = !view.switch.enabled;
    if (enable && !tap.armed) {
      tap.arm();
      return;
    }
    tap.disarm();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/settings/westore/stock-follow", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: enable }),
      });
      if (!res.ok) throw new Error(String(res.status));
      setView((await res.json()) as View);
      setNow(Date.now());
    } catch {
      setError(T.failed);
    }
    setBusy(false);
  }

  if (!view) {
    return loadError ? <p className="text-xs text-critical">{T.failed}</p> : null;
  }

  const { state } = view;
  const enabled = view.switch.enabled;
  const staleRound = state ? now - Date.parse(state.at) > STALE_MS : false;

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border p-3 sm:flex-row sm:items-start sm:justify-between">
      <div className="min-w-0 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{T.title}</span>
          <Badge variant={enabled ? "success" : "neutral"}>{enabled ? T.on : T.off}</Badge>
        </div>
        <p className="mt-1 text-xs text-foreground-muted">{T.help}</p>
        {view.switch.changedAt && (
          <p className="mt-1 text-xs text-foreground-muted">{T.changedBy(actorKa(view.switch.changedBy ?? "—"), kaDateTime(view.switch.changedAt))}</p>
        )}

        {!state && <p className="mt-2 text-xs text-foreground-muted">{T.noRound}</p>}
        {state && (
          <div className="mt-2 flex flex-col gap-1 text-xs text-foreground-muted">
            <p className={cn(staleRound && "text-warning")}>{staleRound ? T.stale : T.lastRound(kaAgo(state.at, now))}</p>
            {state.reason && <p className="text-warning">{ROUND_REASON_KA[state.reason] ?? state.reason}</p>}
            {state.items.map((item) => (
              <p key={item.sku} className="wrap-anywhere">
                {item.status === "skipped" ? `${item.sku}: ${itemNote(item, enabled)}` : `${T.line(item)} — ${itemNote(item, enabled)}`}
              </p>
            ))}
            {state.probable.length > 0 && <p className="text-warning">{T.probable(state.probable.length)}</p>}
            {state.unlinkedLive > 0 && state.probable.length === 0 && <p className="text-warning">{T.unlinked(state.unlinkedLive)}</p>}
            {state.errors.length > 0 && <p className="text-critical">{T.errors}</p>}
          </div>
        )}
        {error && <p className="mt-1 text-xs text-critical wrap-anywhere">{error}</p>}
      </div>
      <button
        type="button"
        onClick={flip}
        onBlur={tap.disarm}
        disabled={busy}
        className={cn(enabled ? BTN_DANGER : BTN_PRIMARY, "w-full shrink-0 sm:w-auto", tap.armed && "ring-2 ring-accent/50")}
      >
        {busy ? "…" : enabled ? T.turnOff : tap.armed ? T.confirmOn : T.turnOn}
      </button>
    </div>
  );
}
