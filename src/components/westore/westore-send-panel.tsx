"use client";

import { useRouter } from "next/navigation";
import { useEffect, useId, useState, useTransition, type ReactNode } from "react";
import { cn, isMoneyInput, normalizeDecimalInput } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Icon } from "@/components/ui/icon";
import { BTN_DANGER, BTN_PRIMARY, BTN_SECONDARY, INPUT, LABEL } from "@/components/ui/styles";
import { TBILISI_CITY_ID } from "@/lib/westore/core/cities";
import { normalizeGeorgianMobile } from "@/lib/westore/core/phone";
import { SHIPPING_TYPES, SHIPPING_TYPE_LABELS, STANDARD_SHIPPING, WAREHOUSE_PICKUP, allowedShippingTypes } from "@/lib/westore/core/shipping";
import { badgeOf } from "@/lib/westore/core/statusMap";
// Types only: send.ts and shipments.ts are server modules (Prisma, node:crypto).
import type { DuplicateView, WestorePreview } from "@/lib/westore/send";
import type { ShipmentDto } from "@/lib/westore/shipments";
import {
  PHASES,
  PHASE_KA,
  STATE_KA,
  cityReasonKa,
  decisionReady,
  draftFromForm,
  duplicateChoice,
  formFromDraft,
  gelKa,
  kaDateTime,
  linkTarget,
  sameDraft,
  type SendDraft,
} from "@/components/westore/westore-ui";

/**
 * The order card's interactive parts: the send form (WestoreSendPanel), the live progress of a
 * send (WestoreSendingProgress) and the owner's corrections (link, allow a resend, unlink, mark an
 * attention flag resolved).
 *
 * The send is the route's two-step contract (api/sales/orders/[orderId]/westore): a preview
 * returns the form as it would go out and a confirm token over exactly that; the confirm posts
 * that same form back with the token. The panel never sends a form the server hasn't previewed:
 * after an edit the main button becomes "check the changes", and only an unchanged, re-checked
 * form can be sent. Any write takes two taps.
 */

const T = {
  open: "Westore-ში გაგზავნის მომზადება",
  reopen: "ხელახლა მომზადება",
  loading: "ვამოწმებ შეკვეთას და Westore-ს…",
  loadFailed: "ფორმა ვერ ჩაიტვირთა.",
  checkFailed: "ცვლილებები ვერ შემოწმდა.",
  sendFailed: "გაგზავნა ვერ დაიწყო.",
  tryAgain: "ხელახლა ცდა",
  close: "დახურვა",
  network: "კავშირი ვერ დამყარდა — შეამოწმეთ ინტერნეტი და სცადეთ ხელახლა.",
  signedOut: "სესია ამოიწურა — შედით ხელახლა.",
  notFound: "შეკვეთა ვერ მოიძებნა — შეიძლება წაიშალა. განაახლეთ გვერდი.",
  city: "ქალაქი (Westore-ის სიიდან)",
  pickCity: "— აირჩიეთ ქალაქი —",
  candidates: "მისამართში ნახსენებია:",
  addPlace: "+ ზუსტი ადგილის მითითება",
  place: "ზუსტი ადგილი (კომენტარში ჩაიწერება „ადგილი: …“)",
  placeHelp: "თუ სოფელი ან ქალაქი Westore-ის სიაში არ არის. ცარიელი — არ ჩაიწერება.",
  remember: (place: string, city: string) => `დაიმახსოვრე: „${place}“ → ${city}`,
  rememberHelp: "შემდეგ ჯერზე ეს ქალაქი თავად შეირჩევა.",
  shipping: "მიწოდების ტიპი",
  tbilisiOnly: "სწრაფი, იმავე დღეს და საწყობიდან გატანა მხოლოდ თბილისშია.",
  name: "მიმღების სახელი",
  phone: "ტელეფონი",
  phoneBad: "9 ციფრი, იწყება 5-ით (მაგ. 555123456).",
  tooLong: (max: number) => `ძალიან გრძელია — შეამოკლეთ ${max} სიმბოლომდე.`,
  phone2: "მეორე ტელეფონი (არასავალდებულო)",
  address: "მისამართი",
  addressPickup: "მისამართი (საწყობიდან გატანისას არასავალდებულო)",
  cash: "კურიერი თანხას აიღებს (ნაღდი ანგარიშსწორება)",
  cashOff: "ნაღდი გამორთულია: კურიერი არაფერს აიღებს. მხოლოდ წინასწარ გადახდილი შეკვეთისთვის.",
  cod: "ჩასაბარებელი თანხა, ₾",
  codBad: "ჩაწერეთ თანხა, მაგალითად 250 ან 250.50.",
  orderTotal: (total: string) => `შეკვეთის ჯამი: ${total}`,
  codChangesTotal: (to: string) => `გაგზავნისას შეკვეთის ჯამიც გახდება ${to}.`,
  comment: "შენიშვნა კურიერისთვის (არასავალდებულო)",
  commentWillBe: "Westore-ში ჩაიწერება:",
  commentAfterCheck: "ცვლილებების შემოწმების შემდეგ განახლდება",
  items: "რა გაიგზავნება",
  asProduct: (name: string) => `Westore-ში: ${name}`,
  inStock: (n: number) => `საწყობში ${n}`,
  inside: (host: string) => `იგზავნება „${host}“-ის ყუთში`,
  unlinked: "არ არის მიბმული Westore-ის პროდუქტზე (პარამეტრები → Westore).",
  blockers: "გაგზავნამდე გასასწორებელია:",
  warnings: "გადაამოწმეთ:",
  dupTitle: "Westore-ში უკვე არის მსგავსი შეკვეთა",
  dupAuto: (id: string, n: number) =>
    `Westore-ის შეკვეთა #${id}-ს აწერია „TNLU #${n}“ — ეს სწორედ ეს შეკვეთაა. დადასტურებისას მიება, ახალი არაფერი გაიგზავნება.`,
  dupMarkers: (n: number) => `რამდენიმე შეკვეთას აწერია „TNLU #${n}“. აირჩიეთ, რომელს მივაბათ.`,
  dupLookAlike: "იგივე კლიენტის შეკვეთა Westore-ში უკვე არის. თუ ეს იგივე შეკვეთაა — მიაბით; თუ ახალია — გააგზავნეთ.",
  dupLink: (id: string) => `იგივე შეკვეთაა — მიება #${id}-ს`,
  dupSendAnyway: "სხვა შეკვეთაა — ახალი გაიგზავნოს",
  samePhone: "იგივე ტელეფონი",
  sameCod: "იგივე თანხა",
  markers: (list: string) => `კომენტარში: ${list}`,
  markersUnread: "კომენტარი ვერ წავიკითხე",
  dirty: "ცვლილებები ჯერ არ შემოწმებულა.",
  check: "ცვლილებების შემოწმება",
  checking: "მოწმდება…",
  send: "Westore-ში გაგზავნა",
  link: (id: string) => `მიბმა Westore-ის შეკვეთაზე #${id}`,
  confirm: "დაადასტურეთ — დააჭირეთ ხელახლა",
  sending: "იწყება…",
  fixFirst: "ჯერ გაასწორეთ ზემოთ ჩამოთვლილი.",
  chooseDuplicate: "ჯერ აირჩიეთ, რა ვუყოთ მსგავს შეკვეთას.",
  sendHint: "გაგზავნის შემდეგ შეკვეთის შეცვლა და გაუქმება აქ აღარ შეიძლება.",
  answerLost: "პასუხი ვერ მივიღეთ — ვამოწმებ, დაიწყო თუ არა გაგზავნა…",
  notStarted: "გაგზავნა არ დაწყებულა. სცადეთ ხელახლა.",
  progressTitle: "იგზავნება Westore-ში",
  progressSince: (at: string) => `დაიწყო ${at}`,
  progressHint: "ჩვეულებრივ 10–40 წამი სჭირდება. გვერდის დახურვა გაგზავნას არ აჩერებს.",
  progressDone: (state: string) => `დასრულდა: ${state}`,
  linkLabel: "Westore-ის შეკვეთის ნომერი",
  linkPlaceholder: "მაგ. 18224",
  linkHelp: "ჯერ Westore-ში შევამოწმებთ, რომ ეს შეკვეთა არსებობს და სხვა შეკვეთას არ ეკუთვნის.",
  linkButton: "მიბმა",
  linkConfirm: (id: string) => `დაადასტურეთ: #${id}`,
  linkFailed: "მიბმა ვერ მოხერხდა.",
  resend: "Westore-ში ეს შეკვეთა არ არის — ხელახლა გაგზავნის დაშვება",
  resendConfirm: "დარწმუნებული ხართ? დააჭირეთ ხელახლა",
  resendFailed: "ვერ მოხერხდა.",
  unlinkReason: "რატომ არის მიბმა არასწორი?",
  unlinkPlaceholder: "მაგ. სხვა კლიენტის შეკვეთაა",
  unlinkButton: "მიბმის მოხსნა",
  unlinkConfirm: "დაადასტურეთ — დააჭირეთ ხელახლა",
  unlinkHelp: "Westore-ში არაფერი შეიცვლება; აქ შეკვეთა ისევ გასაგზავნი გახდება.",
  unlinkFailed: "მიბმა ვერ მოიხსნა.",
  clear: "მოგვარებულია",
  clearConfirm: "დაადასტურეთ — დააჭირეთ ხელახლა",
  clearHelp:
    "აქედან და Home-ის „გასაკეთებელი“ სიიდან მოიხსნება; Westore-ში არაფერი შეიცვლება. თუ პრობლემა ისევ არსებობს, ის შეიძლება ხელახლა გამოჩნდეს.",
  clearFailed: "ვერ მოიხსნა.",
  reload: "გვერდის განახლება",
  checkNow: "Westore-ში შემოწმება ახლა",
  checkNowFailed: "შემოწმება ვერ მოხერხდა.",
};

// ─── small shared pieces ────────────────────────────────────────────────────────────────────

/**
 * Two taps for a write: the first arms, the second acts. Disarms after 4 s as well as on blur —
 * iPhone browsers never focus a tapped button, so a lone blur handler would leave it armed.
 */
export function useTwoTap(ms = 4000) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(false), ms);
    return () => clearTimeout(timer);
  }, [armed, ms]);
  return { armed, arm: () => setArmed(true), disarm: () => setArmed(false) };
}

type Reply = { ok: boolean; status: number; body: Record<string, unknown> | null; network: boolean };

async function request(url: string, init?: RequestInit): Promise<Reply> {
  try {
    const res = await fetch(url, { cache: "no-store", ...init });
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    return { ok: res.ok, status: res.status, body, network: false };
  } catch {
    return { ok: false, status: 0, body: null, network: true };
  }
}

function postJson(url: string, data: unknown): Promise<Reply> {
  return request(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
}

/**
 * What to tell the owner. Business refusals come back in Georgian from send.ts and are shown as
 * they are; a crash or a missing order gets the panel's own Georgian words, not the route's
 * English fallback (that text is for the MCP client).
 */
function errorText(reply: Reply, fallback: string): string {
  if (reply.network) return T.network;
  if (reply.status === 401) return T.signedOut;
  if (reply.status === 404) return T.notFound;
  // The link route's "Westore unreachable" (502, ok:false) is a worded answer; a bare 5xx is a crash.
  if (reply.status >= 500 && reply.body?.ok !== false) return fallback;
  const error = reply.body?.error;
  return typeof error === "string" && error ? error : fallback;
}

const westoreUrl = (orderId: string) => `/api/sales/orders/${orderId}/westore`;

/** The route's limits on the form (send.ts parseFormInput); the order's own text can exceed them. */
const LIMITS = { fullname: 120, phone: 40, phone2: 40, address: 300 } as const;

function Notice({ tone, children }: { tone: "warn" | "error" | "info"; children: ReactNode }) {
  return (
    <p
      role={tone === "error" ? "alert" : "status"}
      className={cn(
        "text-sm wrap-anywhere",
        tone === "error" ? "text-critical" : tone === "warn" ? "text-warning" : "text-foreground-muted",
      )}
    >
      {children}
    </p>
  );
}

// ─── the send form ──────────────────────────────────────────────────────────────────────────

type Stage = "closed" | "loading" | "error" | "form" | "tracking";

const sameIds = (a: readonly DuplicateView[], b: readonly DuplicateView[]) =>
  a.map((d) => d.westoreOrderId).sort().join() === b.map((d) => d.westoreOrderId).sort().join();

/** The delivery type to keep when the city changes: one the new city doesn't offer falls back to standard. */
function typeFor(cityId: string, type: string): string {
  return (allowedShippingTypes(cityId || null) as string[]).includes(type) ? type : STANDARD_SHIPPING;
}

/**
 * "Prepare the Westore order": loads the preview only when tapped (each one reads Westore's
 * cabinet), shows the prefilled form, and sends it with two taps. `retry` after a failed attempt.
 */
export function WestoreSendPanel({ orderId, orderNumber, retry = false }: { orderId: string; orderNumber: number; retry?: boolean }) {
  const router = useRouter();
  const id = useId();
  const tap = useTwoTap();
  const [stage, setStage] = useState<Stage>("closed");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [preview, setPreview] = useState<WestorePreview | null>(null);
  const [draft, setDraft] = useState<SendDraft | null>(null);
  const [decision, setDecision] = useState<string | null>(null);
  const [busy, setBusy] = useState<"check" | "send" | null>(null);
  const [notice, setNotice] = useState<{ tone: "warn" | "error"; text: string } | null>(null);
  const [showPlace, setShowPlace] = useState(false);

  /** A fresh preview replaces the form — unless the owner edited it while the request was out. */
  function applyPreview(next: WestorePreview, sentDraft: SendDraft | null) {
    // "Send anyway" covers only the look-alikes the owner saw; a new set needs a new answer.
    if (!preview || !sameIds(preview.duplicates, next.duplicates)) setDecision(null);
    setPreview(next);
    setDraft((current) => {
      if (current && sentDraft && !sameDraft(current, sentDraft)) return current;
      return { ...draftFromForm(next.form, next.suggestion.locality), rememberCityAlias: current?.rememberCityAlias ?? false };
    });
    // Once opened the place field stays open; it opens by itself when there's a place to show.
    setShowPlace((open) => open || Boolean(next.form.locality || next.suggestion.locality));
    tap.disarm();
  }

  async function open() {
    setStage("loading");
    setLoadError(null);
    setNotice(null);
    const reply = await request(`${westoreUrl(orderId)}?preview=1`);
    const shipment = reply.body?.shipment as ShipmentDto | null | undefined;
    if (reply.ok && shipment?.state === "sending") {
      setStage("tracking");
      return;
    }
    const next = reply.body?.preview as WestorePreview | null | undefined;
    if (!reply.ok || !next) {
      setLoadError(errorText(reply, T.loadFailed));
      setStage("error");
      return;
    }
    applyPreview(next, null);
    setStage("form");
    // Already with Westore since this page was drawn: let the card show it.
    if (shipment && shipment.state !== "failed" && shipment.state !== "unlinked") router.refresh();
  }

  function close() {
    setStage("closed");
    setPreview(null);
    setDraft(null);
    setDecision(null);
    setNotice(null);
    tap.disarm();
  }

  function edit(patch: Partial<SendDraft>) {
    tap.disarm();
    setNotice(null);
    setDraft((current) => (current ? { ...current, ...patch } : current));
  }

  async function check() {
    if (!draft || busy) return;
    const sent = draft;
    setBusy("check");
    setNotice(null);
    const reply = await postJson(westoreUrl(orderId), { confirm: false, form: formFromDraft(sent) });
    setBusy(null);
    if (reply.ok && reply.body?.status === "preview") {
      applyPreview(reply.body as unknown as WestorePreview, sent);
      return;
    }
    setNotice({ tone: "error", text: errorText(reply, T.checkFailed) });
  }

  /** The confirm's answer never arrived: the send may have started, so look before offering a retry. */
  async function afterLostAnswer() {
    setNotice({ tone: "warn", text: T.answerLost });
    const reply = await request(westoreUrl(orderId));
    const shipment = reply.body?.shipment as ShipmentDto | null | undefined;
    if (reply.ok && shipment?.state === "sending") {
      setNotice(null);
      setStage("tracking");
      return;
    }
    if (reply.ok && shipment && shipment.state !== "unlinked") {
      router.refresh();
      return;
    }
    setNotice({ tone: "error", text: reply.ok ? T.notStarted : errorText(reply, T.notStarted) });
  }

  async function send(ready: boolean) {
    if (!preview || !draft || busy || !ready) return;
    if (!tap.armed) {
      tap.arm();
      return;
    }
    tap.disarm();
    const sent = draft;
    setBusy("send");
    setNotice(null);
    const reply = await postJson(westoreUrl(orderId), {
      confirm: true,
      confirmToken: preview.confirmToken,
      // Exactly the form the token was computed over; "remember the place" isn't part of it.
      form: { ...preview.form, rememberCityAlias: sent.rememberCityAlias },
      ...(decision ? { duplicateDecision: decision } : {}),
    });
    setBusy(null);
    if (reply.network) {
      await afterLostAnswer();
      return;
    }
    const status = reply.body?.status;
    if (reply.ok && status === "accepted") {
      setStage("tracking");
      return;
    }
    if (reply.ok && typeof status === "string") {
      // changed | blocked | duplicate_decision_needed come with the fresh preview to look at.
      const next = reply.body?.preview as WestorePreview | undefined;
      if (next) applyPreview(next, sent);
      setNotice({ tone: status === "changed" ? "warn" : "error", text: errorText(reply, T.sendFailed) });
      if (status === "busy") router.refresh();
      return;
    }
    setNotice({ tone: "error", text: errorText(reply, T.sendFailed) });
  }

  if (stage === "tracking") return <WestoreSendingProgress orderId={orderId} phase="precheck" startedAt={null} />;

  if (stage === "closed" || stage === "loading" || stage === "error") {
    return (
      <div className="flex flex-col gap-2">
        <button
          type="button"
          onClick={open}
          disabled={stage === "loading"}
          className={cn(BTN_PRIMARY, "w-full sm:w-fit")}
        >
          <Icon name="truck" />
          {stage === "loading" ? T.loading : retry ? T.reopen : T.open}
        </button>
        {stage === "error" && loadError && <Notice tone="error">{loadError}</Notice>}
      </div>
    );
  }

  if (!preview || !draft) return null;

  const base = { ...draftFromForm(preview.form, preview.suggestion.locality), rememberCityAlias: draft.rememberCityAlias };
  const dirty = !sameDraft(draft, base);
  const choice = duplicateChoice(preview.duplicates);
  const target = linkTarget(choice, decision);
  const decided = decisionReady(choice, decision);
  const blocked = preview.blockers.length > 0;
  const tooLong = (name: keyof typeof LIMITS) => draft[name].length > LIMITS[name];
  const overLimit = (Object.keys(LIMITS) as (keyof typeof LIMITS)[]).some(tooLong);
  const ready = !dirty && !blocked && !overLimit && preview.sending.enabled && decided;

  const cityName = (cityId: string) => preview.cities.find((c) => c.id === cityId)?.name ?? null;
  const reason = cityReasonKa(preview.suggestion, draft.cityId, cityName);
  const allowed = allowedShippingTypes(draft.cityId || null);
  const pickup = draft.shippingType === WAREHOUSE_PICKUP;
  const place = draft.locality.replace(/\s+/g, " ").trim();
  const chosenCity = draft.cityId ? cityName(draft.cityId) : null;
  const showRemember =
    Boolean(chosenCity) &&
    place !== "" &&
    !(preview.suggestion.confidence === "alias" && preview.suggestion.cityId === draft.cityId);
  const phoneOk = normalizeGeorgianMobile(draft.phone) !== null;
  const codInput = normalizeDecimalInput(draft.codGel);
  const codOk = isMoneyInput(codInput) && Number(codInput) > 0;
  const codDiffers = draft.cashEnabled && codOk && Math.round(Number(codInput) * 100) !== Math.round(preview.orderTotalGel * 100);
  const hostName = (productId: string | null) => preview.items.find((i) => i.productId === productId)?.name ?? "";
  const field = (name: string) => `${id}-${name}`;

  const mainLabel = busy === "check"
    ? T.checking
    : busy === "send"
      ? T.sending
      : dirty
        ? T.check
        : tap.armed
          ? T.confirm
          : target
            ? T.link(target)
            : T.send;

  return (
    <div className="flex flex-col gap-4 border-t border-border pt-4">
      {/* City */}
      <div className="flex flex-col gap-1.5">
        <label htmlFor={field("city")} className={LABEL}>
          {T.city}
        </label>
        <select
          id={field("city")}
          value={draft.cityId}
          onChange={(e) => edit({ cityId: e.target.value, shippingType: typeFor(e.target.value, draft.shippingType) })}
          className={cn(INPUT, "min-h-10")}
        >
          {!draft.cityId && (
            <option value="" disabled>
              {T.pickCity}
            </option>
          )}
          {preview.cities.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
        {reason && (
          <p className={cn("text-xs wrap-anywhere", reason.tone === "warn" ? "text-warning" : "text-foreground-muted")}>
            {reason.text}
          </p>
        )}
        {preview.suggestion.confidence === "ambiguous" && preview.suggestion.candidates.length > 1 && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="text-foreground-muted">{T.candidates}</span>
            {preview.suggestion.candidates.map((cityId) => (
              <button
                key={cityId}
                type="button"
                onClick={() => edit({ cityId, shippingType: typeFor(cityId, draft.shippingType) })}
                className={cn(BTN_SECONDARY, "px-2.5 text-xs", draft.cityId === cityId && "border-accent text-accent")}
              >
                {cityName(cityId) ?? cityId}
              </button>
            ))}
          </div>
        )}
        {draft.cityId && !showPlace && (
          <button type="button" onClick={() => setShowPlace(true)} className="min-h-10 self-start text-sm text-accent sm:min-h-0">
            {T.addPlace}
          </button>
        )}
        {draft.cityId && showPlace && (
          <div className="flex flex-col gap-1">
            <label htmlFor={field("place")} className={LABEL}>
              {T.place}
            </label>
            <input
              id={field("place")}
              value={draft.locality}
              maxLength={60}
              autoComplete="off"
              onChange={(e) => edit({ locality: e.target.value })}
              className={cn(INPUT, "min-h-10")}
            />
            <p className="text-xs text-foreground-muted">{T.placeHelp}</p>
          </div>
        )}
        {showRemember && chosenCity && (
          <label className="flex min-h-10 items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={draft.rememberCityAlias}
              onChange={(e) => setDraft((current) => (current ? { ...current, rememberCityAlias: e.target.checked } : current))}
              className="size-4 shrink-0"
            />
            <span className="wrap-anywhere">
              {T.remember(place, chosenCity)}
              <span className="block text-xs text-foreground-muted">{T.rememberHelp}</span>
            </span>
          </label>
        )}
      </div>

      {/* Delivery type: a segmented radio; types the city doesn't offer are shown but disabled. */}
      <fieldset className="flex flex-col gap-1.5">
        <legend className={LABEL}>{T.shipping}</legend>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {SHIPPING_TYPES.map((type) => {
            const ok = allowed.includes(type);
            const checked = draft.shippingType === type;
            return (
              <label
                key={type}
                className={cn(
                  "flex min-h-10 items-center justify-center rounded-md border px-2 py-1.5 text-center text-sm",
                  "has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-accent/50",
                  checked ? "border-accent bg-accent/10 font-medium text-accent" : "border-border",
                  ok ? "cursor-pointer" : "cursor-not-allowed opacity-50",
                )}
              >
                <input
                  type="radio"
                  name={field("shipping")}
                  value={type}
                  checked={checked}
                  disabled={!ok}
                  onChange={() => edit({ shippingType: type })}
                  className="sr-only"
                />
                {preview.shippingTypeLabels[type] ?? SHIPPING_TYPE_LABELS[type]}
              </label>
            );
          })}
        </div>
        {draft.cityId !== TBILISI_CITY_ID && <p className="text-xs text-foreground-muted">{T.tbilisiOnly}</p>}
      </fieldset>

      {/* Recipient */}
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1">
          <label htmlFor={field("name")} className={LABEL}>
            {T.name}
          </label>
          <input
            id={field("name")}
            value={draft.fullname}
            maxLength={120}
            autoComplete="off"
            onChange={(e) => edit({ fullname: e.target.value })}
            className={cn(INPUT, "min-h-10", tooLong("fullname") && "border-critical")}
          />
          {tooLong("fullname") && <p className="text-xs text-critical">{T.tooLong(LIMITS.fullname)}</p>}
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={field("phone")} className={LABEL}>
            {T.phone}
          </label>
          <input
            id={field("phone")}
            type="tel"
            inputMode="tel"
            value={draft.phone}
            maxLength={40}
            autoComplete="off"
            aria-invalid={!phoneOk}
            onChange={(e) => edit({ phone: e.target.value })}
            className={cn(INPUT, "min-h-10", !phoneOk && "border-critical")}
          />
          {!phoneOk && <p className="text-xs text-critical">{T.phoneBad}</p>}
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={field("phone2")} className={LABEL}>
            {T.phone2}
          </label>
          <input
            id={field("phone2")}
            type="tel"
            inputMode="tel"
            value={draft.phone2}
            maxLength={40}
            autoComplete="off"
            onChange={(e) => edit({ phone2: e.target.value })}
            className={cn(INPUT, "min-h-10")}
          />
        </div>
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={field("address")} className={LABEL}>
          {pickup ? T.addressPickup : T.address}
        </label>
        <textarea
          id={field("address")}
          rows={2}
          value={draft.address}
          maxLength={300}
          onChange={(e) => edit({ address: e.target.value })}
          className={cn(INPUT, "min-h-10", tooLong("address") && "border-critical")}
        />
        {tooLong("address") && <p className="text-xs text-critical">{T.tooLong(LIMITS.address)}</p>}
      </div>

      {/* Cash on delivery */}
      <div className="flex flex-col gap-1.5">
        <label className="flex min-h-10 items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={draft.cashEnabled}
            onChange={(e) => edit({ cashEnabled: e.target.checked })}
            className="size-4 shrink-0"
          />
          {T.cash}
        </label>
        {draft.cashEnabled ? (
          <div className="flex flex-col gap-1 sm:max-w-xs">
            <label htmlFor={field("cod")} className={LABEL}>
              {T.cod}
            </label>
            <input
              id={field("cod")}
              inputMode="decimal"
              value={draft.codGel}
              maxLength={20}
              autoComplete="off"
              aria-invalid={!codOk}
              onChange={(e) => edit({ codGel: e.target.value })}
              className={cn(INPUT, "min-h-10", !codOk && "border-critical")}
            />
            <p className="text-xs text-foreground-muted">{T.orderTotal(gelKa(preview.orderTotalGel))}</p>
            {!codOk && <p className="text-xs text-critical">{T.codBad}</p>}
            {codDiffers && <p className="text-xs text-warning">{T.codChangesTotal(gelKa(Number(codInput)))}</p>}
          </div>
        ) : (
          <p className="text-sm text-warning">{T.cashOff}</p>
        )}
      </div>

      {/* Comment: our marker always goes first; the owner's note follows it. */}
      <div className="flex flex-col gap-1">
        <label htmlFor={field("comment")} className={LABEL}>
          {T.comment}
        </label>
        <div className="flex items-start gap-2">
          <span className="mt-2 shrink-0 rounded bg-border/60 px-1.5 py-0.5 font-mono text-xs">TNLU #{orderNumber}</span>
          <textarea
            id={field("comment")}
            rows={2}
            value={draft.comment}
            maxLength={150}
            onChange={(e) => edit({ comment: e.target.value })}
            className={cn(INPUT, "min-h-10")}
          />
        </div>
        <p className="text-xs text-foreground-muted wrap-anywhere">
          {T.commentWillBe} <span className="text-foreground">{preview.comment}</span>
          {dirty && ` (${T.commentAfterCheck})`}
        </p>
      </div>

      {/* Items */}
      <div className="flex flex-col gap-1.5">
        <p className={LABEL}>{T.items}</p>
        <ul className="divide-y divide-border rounded-lg border border-border">
          {preview.items.map((item) => (
            <li key={item.productId} className="flex items-start justify-between gap-3 px-3 py-2 text-sm">
              <div className="min-w-0">
                <p className="font-medium wrap-anywhere">
                  {item.qty} × {item.name}
                </p>
                <p className={cn("text-xs wrap-anywhere", item.mode === "unlinked" ? "text-critical" : "text-foreground-muted")}>
                  {item.mode === "product"
                    ? T.asProduct(item.westoreName ?? item.number ?? "")
                    : item.mode === "inside"
                      ? T.inside(hostName(item.hostProductId))
                      : T.unlinked}
                </p>
              </div>
              {item.mode === "product" && item.westoreQty != null && (
                <span className={cn("shrink-0 text-xs", item.westoreQty < item.qty ? "text-critical" : "text-foreground-muted")}>
                  {T.inStock(item.westoreQty)}
                </span>
              )}
            </li>
          ))}
        </ul>
      </div>

      {/* Duplicates: Westore orders that may already be this sale */}
      {preview.duplicates.length > 0 && (
        <div className="flex flex-col gap-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm">
          <p className="font-medium text-warning">{T.dupTitle}</p>
          <p className="wrap-anywhere">
            {choice.kind === "auto_link"
              ? T.dupAuto(choice.westoreOrderId, orderNumber)
              : choice.kind === "choose" && !choice.allowSendAnyway
                ? T.dupMarkers(orderNumber)
                : T.dupLookAlike}
          </p>
          <ul className="flex flex-col gap-2">
            {preview.duplicates.map((dup) => {
              const option = choice.kind === "choose" && choice.options.includes(dup.westoreOrderId);
              return (
                <li key={dup.westoreOrderId} className="rounded-md border border-border bg-surface p-2">
                  <DuplicateRow dup={dup} />
                  {option && (
                    <label className="mt-1 flex min-h-10 items-center gap-2">
                      <input
                        type="radio"
                        name={field("duplicate")}
                        checked={decision === `link:${dup.westoreOrderId}`}
                        onChange={() => {
                          tap.disarm();
                          setDecision(`link:${dup.westoreOrderId}`);
                        }}
                        className="size-4 shrink-0"
                      />
                      {T.dupLink(dup.westoreOrderId)}
                    </label>
                  )}
                </li>
              );
            })}
          </ul>
          {choice.kind === "choose" && choice.allowSendAnyway && (
            <label className="flex min-h-10 items-center gap-2">
              <input
                type="radio"
                name={field("duplicate")}
                checked={decision === "send_anyway"}
                onChange={() => {
                  tap.disarm();
                  setDecision("send_anyway");
                }}
                className="size-4 shrink-0"
              />
              {T.dupSendAnyway}
            </label>
          )}
        </div>
      )}

      {/* Blockers and warnings, as of the last check */}
      {blocked && (
        <div role="alert" className="rounded-lg border border-critical/40 bg-critical/10 p-3 text-sm">
          <p className="font-medium text-critical">{T.blockers}</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-5">
            {preview.blockers.map((b, i) => (
              <li key={`${b.code}-${i}`} className="wrap-anywhere">
                {b.message}
              </li>
            ))}
          </ul>
        </div>
      )}
      {preview.warnings.length > 0 && (
        <div className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm">
          <p className="font-medium text-warning">{T.warnings}</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-5">
            {preview.warnings.map((w, i) => (
              <li key={`${w.code}-${i}`} className="wrap-anywhere">
                {w.message}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Send */}
      <div className="flex flex-col gap-2">
        {dirty && <Notice tone="warn">{T.dirty}</Notice>}
        {!dirty && !preview.sending.enabled && preview.sending.reason && <Notice tone="warn">{preview.sending.reason}</Notice>}
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <button
            type="button"
            onClick={() => (dirty ? check() : send(ready))}
            onBlur={tap.disarm}
            disabled={busy !== null || overLimit || (!dirty && !ready)}
            className={cn(BTN_PRIMARY, "w-full sm:w-auto", tap.armed && "ring-2 ring-accent/50 ring-offset-2 ring-offset-surface")}
          >
            {mainLabel}
          </button>
          <button type="button" onClick={close} disabled={busy !== null} className={cn(BTN_SECONDARY, "w-full sm:w-auto")}>
            {T.close}
          </button>
        </div>
        {!dirty && blocked && <p className="text-xs text-foreground-muted">{T.fixFirst}</p>}
        {!dirty && !blocked && !decided && <p className="text-xs text-foreground-muted">{T.chooseDuplicate}</p>}
        {!dirty && ready && !target && <p className="text-xs text-foreground-muted">{T.sendHint}</p>}
        {notice && <Notice tone={notice.tone}>{notice.text}</Notice>}
      </div>
    </div>
  );
}

function DuplicateRow({ dup }: { dup: DuplicateView }) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <a
          href={dup.cabinetUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex min-h-10 items-center gap-1 font-medium text-accent hover:underline sm:min-h-0"
        >
          #{dup.westoreOrderId}
          <Icon name="externalLink" className="size-3.5" />
        </a>
        <Badge variant={badgeOf(dup.statusId)}>{dup.statusLabel}</Badge>
        <span className="text-xs text-foreground-muted">{kaDateTime(dup.createdAt)}</span>
      </div>
      <p className="text-xs wrap-anywhere">
        {dup.recipient} · {dup.cityName} · {gelKa(dup.codGel)}
      </p>
      <div className="flex flex-wrap gap-1">
        {dup.samePhone && <Badge variant="neutral">{T.samePhone}</Badge>}
        {dup.sameCod && <Badge variant="neutral">{T.sameCod}</Badge>}
        {dup.markers === null ? (
          <Badge variant="neutral">{T.markersUnread}</Badge>
        ) : dup.markers.length > 0 ? (
          <Badge variant="accent">{T.markers(dup.markers.map((n) => `TNLU #${n}`).join(", "))}</Badge>
        ) : null}
      </div>
    </div>
  );
}

// ─── a send in progress ─────────────────────────────────────────────────────────────────────

/**
 * Polls the order's Westore state every 3 s while a send runs (the cabinet half runs on the
 * server after the request, so closing the page doesn't stop it), then refreshes the page so the
 * card shows the outcome. Used right after a send and when the page is opened mid-send.
 */
export function WestoreSendingProgress({ orderId, phase, startedAt }: { orderId: string; phase: string | null; startedAt: string | null }) {
  const router = useRouter();
  const [current, setCurrent] = useState(phase ?? "precheck");
  const [done, setDone] = useState<{ state: string | null; message: string | null } | null>(null);
  const [stopped, setStopped] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const began = Date.now();
    async function tick() {
      const reply = await request(westoreUrl(orderId));
      if (cancelled) return;
      if (reply.status === 401 || reply.status === 404) {
        setStopped(errorText(reply, T.loadFailed));
        return;
      }
      if (reply.ok) {
        const shipment = reply.body?.shipment as ShipmentDto | null | undefined;
        if (shipment?.state === "sending") {
          if (shipment.phase) setCurrent(shipment.phase);
        } else {
          setDone({ state: shipment?.state ?? null, message: shipment?.message ?? null });
          router.refresh();
          return;
        }
      }
      // Network or server hiccups: keep asking, slower after two minutes.
      timer = setTimeout(tick, Date.now() - began > 120_000 ? 10_000 : 3_000);
    }
    timer = setTimeout(tick, 2_000);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [orderId, router]);

  const at = PHASES.indexOf(current as (typeof PHASES)[number]);
  return (
    <div aria-live="polite" className="flex flex-col gap-2 rounded-lg border border-accent/40 bg-accent/10 p-3 text-sm">
      <p className="font-medium text-accent">
        {done ? T.progressDone(done.state ? (STATE_KA[done.state] ?? done.state) : "—") : `${T.progressTitle}…`}
      </p>
      {done?.message && <p className="wrap-anywhere">{done.message}</p>}
      {!done && (
        <ol className="flex flex-col gap-1.5">
          {PHASES.map((step, i) => {
            const passed = at > i;
            const now = at === i;
            return (
              <li key={step} className="flex items-center gap-2">
                <span
                  aria-hidden
                  className={cn(
                    "size-2 shrink-0 rounded-full",
                    passed ? "bg-success" : now ? "animate-pulse bg-accent motion-reduce:animate-none" : "bg-border",
                  )}
                />
                <span className={cn(now ? "font-medium" : passed ? "" : "text-foreground-muted")}>{PHASE_KA[step]}</span>
              </li>
            );
          })}
        </ol>
      )}
      {!done && (
        <p className="text-xs text-foreground-muted">
          {startedAt ? `${T.progressSince(kaDateTime(startedAt))}. ` : ""}
          {T.progressHint}
        </p>
      )}
      {stopped && <Notice tone="error">{stopped}</Notice>}
    </div>
  );
}

// ─── the owner's corrections (browser session only; the route refuses the MCP token) ────────

/** "It's this Westore order": link the order to one made by hand in the cabinet, by its number. */
export function WestoreLinkForm({ orderId }: { orderId: string }) {
  const router = useRouter();
  const id = useId();
  const tap = useTwoTap();
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const westoreOrderId = value.trim().replace(/^#/, "");
  const valid = /^\d{1,12}$/.test(westoreOrderId);

  async function submit() {
    if (!valid || busy) return;
    if (!tap.armed) {
      tap.arm();
      return;
    }
    tap.disarm();
    setBusy(true);
    setError(null);
    const reply = await postJson(`${westoreUrl(orderId)}/link`, { action: "link", westoreOrderId });
    setBusy(false);
    if (reply.ok && reply.body?.ok) {
      // The card shows the link and any warnings (other phone, other amount) from its event.
      router.refresh();
      return;
    }
    setError(errorText(reply, T.linkFailed));
  }

  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={`${id}-westore`} className={LABEL}>
        {T.linkLabel}
      </label>
      <div className="flex gap-2">
        <input
          id={`${id}-westore`}
          inputMode="numeric"
          autoComplete="off"
          maxLength={14}
          placeholder={T.linkPlaceholder}
          value={value}
          onChange={(e) => {
            tap.disarm();
            setValue(e.target.value);
          }}
          className={cn(INPUT, "min-h-10 min-w-0")}
        />
        <button
          type="button"
          onClick={submit}
          onBlur={tap.disarm}
          disabled={!valid || busy}
          className={cn(BTN_SECONDARY, "shrink-0", tap.armed && "border-accent text-accent")}
        >
          {busy ? "…" : tap.armed ? T.linkConfirm(westoreOrderId) : T.linkButton}
        </button>
      </div>
      <p className="text-xs text-foreground-muted">{T.linkHelp}</p>
      {error && <Notice tone="error">{error}</Notice>}
    </div>
  );
}

/** The owner's word that an unconfirmed send is not in Westore: the order may be sent again. */
export function WestoreAllowResend({ orderId }: { orderId: string }) {
  const router = useRouter();
  const tap = useTwoTap();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function allow() {
    if (busy) return;
    if (!tap.armed) {
      tap.arm();
      return;
    }
    tap.disarm();
    setBusy(true);
    setError(null);
    // One last look by our marker happens on the server first; if Westore has it, it is linked instead.
    const reply = await postJson(`${westoreUrl(orderId)}/link`, { action: "allow_resend" });
    setBusy(false);
    if (reply.ok && reply.body?.ok) {
      router.refresh();
      return;
    }
    setError(errorText(reply, T.resendFailed));
  }

  return (
    <div className="flex flex-col gap-1.5">
      <button
        type="button"
        onClick={allow}
        onBlur={tap.disarm}
        disabled={busy}
        className={cn(BTN_DANGER, "w-full sm:w-fit", tap.armed && "border-critical bg-critical/10")}
      >
        {busy ? "…" : tap.armed ? T.resendConfirm : T.resend}
      </button>
      {error && <Notice tone="error">{error}</Notice>}
    </div>
  );
}

/** A wrong link undone: the Westore id is freed and the order can be sent or linked again. */
export function WestoreUnlink({ orderId }: { orderId: string }) {
  const router = useRouter();
  const id = useId();
  const tap = useTwoTap();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const valid = reason.trim().length > 0;

  async function unlink() {
    if (!valid || busy) return;
    if (!tap.armed) {
      tap.arm();
      return;
    }
    tap.disarm();
    setBusy(true);
    setError(null);
    const reply = await postJson(`${westoreUrl(orderId)}/link`, { action: "unlink", reason: reason.trim() });
    setBusy(false);
    if (reply.ok && reply.body?.ok) {
      router.refresh();
      return;
    }
    setError(errorText(reply, T.unlinkFailed));
  }

  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={`${id}-reason`} className={LABEL}>
        {T.unlinkReason}
      </label>
      <input
        id={`${id}-reason`}
        value={reason}
        maxLength={300}
        autoComplete="off"
        placeholder={T.unlinkPlaceholder}
        onChange={(e) => {
          tap.disarm();
          setReason(e.target.value);
        }}
        className={cn(INPUT, "min-h-10")}
      />
      <button
        type="button"
        onClick={unlink}
        onBlur={tap.disarm}
        disabled={!valid || busy}
        className={cn(BTN_DANGER, "w-full sm:w-fit", tap.armed && "border-critical bg-critical/10")}
      >
        {busy ? "…" : tap.armed ? T.unlinkConfirm : T.unlinkButton}
      </button>
      <p className="text-xs text-foreground-muted">{T.unlinkHelp}</p>
      {error && <Notice tone="error">{error}</Notice>}
    </div>
  );
}

/**
 * "Resolved" in the card's attention banner: the flag leaves the card and Home's To-do. The server
 * clears only the code shown here; one raised since this page was drawn is kept, and the page is
 * redrawn so the owner sees it.
 */
export function WestoreClearAttention({ orderId, code }: { orderId: string; code: string }) {
  const router = useRouter();
  const tap = useTwoTap();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function clear() {
    if (busy) return;
    if (!tap.armed) {
      tap.arm();
      return;
    }
    tap.disarm();
    setBusy(true);
    setError(null);
    const reply = await postJson(`${westoreUrl(orderId)}/link`, { action: "clear_attention", code });
    setBusy(false);
    if (reply.ok && reply.body?.ok) {
      router.refresh();
      return;
    }
    setError(errorText(reply, T.clearFailed));
    // Refused because the flag changed or went since this page was drawn: show what is there now.
    if (reply.status === 409) router.refresh();
  }

  return (
    <div className="mt-3 flex flex-col gap-1.5">
      <button
        type="button"
        onClick={clear}
        onBlur={tap.disarm}
        disabled={busy}
        className={cn(BTN_DANGER, "w-full sm:w-fit", tap.armed && "border-critical bg-critical/10")}
      >
        {busy ? "…" : tap.armed ? T.clearConfirm : T.clear}
      </button>
      <p className="text-xs text-foreground-muted">{T.clearHelp}</p>
      {error && <Notice tone="error">{error}</Notice>}
    </div>
  );
}

/**
 * "Check now": the order's Westore state read from the cabinet right away (an unknown send looked
 * for by its marker, a sent one's page re-read), then the card redrawn. The server throttles it to
 * once per 20 s per order and answers in Georgian; that answer is shown as it is.
 */
export function WestoreCheckNow({ orderId }: { orderId: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ tone: "info" | "error"; text: string } | null>(null);

  async function check() {
    if (busy) return;
    setBusy(true);
    setNote(null);
    const reply = await request(`${westoreUrl(orderId)}/refresh`, { method: "POST" });
    setBusy(false);
    const status = reply.body?.status;
    const message = typeof reply.body?.message === "string" && reply.body.message ? reply.body.message : null;
    if (reply.ok && typeof status === "string") {
      if (message) setNote({ tone: status === "unavailable" ? "error" : "info", text: message });
      if (status !== "unavailable") router.refresh();
      return;
    }
    setNote({ tone: "error", text: errorText(reply, T.checkNowFailed) });
  }

  return (
    <div className="flex flex-col gap-1.5">
      <button type="button" onClick={check} disabled={busy} className={cn(BTN_SECONDARY, "w-full sm:w-fit")}>
        <Icon name="refresh" className={cn(busy && "animate-spin motion-reduce:animate-none")} />
        {T.checkNow}
      </button>
      {note && <Notice tone={note.tone}>{note.text}</Notice>}
    </div>
  );
}

/** Re-reads the page from the database (the sync may have settled things); asks Westore nothing. */
export function WestoreReload() {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  return (
    <button
      type="button"
      onClick={() => startTransition(() => router.refresh())}
      disabled={pending}
      className={cn(BTN_SECONDARY, "w-full sm:w-fit")}
    >
      <Icon name="refresh" className={cn(pending && "animate-spin motion-reduce:animate-none")} />
      {T.reload}
    </button>
  );
}
