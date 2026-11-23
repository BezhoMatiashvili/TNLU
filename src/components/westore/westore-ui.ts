import { normalizeGeorgianMobile } from "@/lib/westore/core/phone";
import { SHIPPING_TYPE_LABELS, isShippingType } from "@/lib/westore/core/shipping";
import { westoreStatus } from "@/lib/westore/core/statusMap";
import { isMoneyInput, normalizeDecimalInput } from "@/lib/utils";

/**
 * The Westore panels' shared words and rules: the order card (server), the send panel and the
 * Settings card (client) and the orders list all say the same thing about a parcel. Pure — no
 * React, no Prisma — so the client can import it and node:test can check the rules.
 *
 * Copy is Georgian: the owner reads the Westore panels in Georgian (the rest of the app stays
 * English). Codes stay English.
 */

export type BadgeVariant = "neutral" | "success" | "warning" | "critical" | "accent";

// ─── words ──────────────────────────────────────────────────────────────────────────────────

export const STATE_KA: Record<string, string> = {
  sending: "იგზავნება",
  unknown: "მოწმდება",
  sent: "Westore-შია",
  delivered: "ჩაბარებულია",
  closed: "დახურულია",
  failed: "ვერ გაიგზავნა",
  unlinked: "მიბმა მოხსნილია",
};

/** A send's steps, in order (shipments.ts SendPhase). */
export const PHASES = ["precheck", "cart", "submitting", "readback"] as const;
export const PHASE_KA: Record<string, string> = {
  precheck: "Westore-ის გვერდის შემოწმება",
  cart: "კალათის შევსება",
  submitting: "შეკვეთის გაფორმება",
  readback: "Westore-ში შეკვეთის მოძებნა",
};

/**
 * WestoreShipment.attention codes: what happened and what the owner does about it. Same wording
 * as Home's To-do (lib/dashboard/labels.ts) where the codes overlap.
 */
const ATTENTION_KA: Record<string, { title: string; hint: string }> = {
  customer_change_request: {
    title: "კლიენტს უკვე გაგზავნილი შეკვეთის შეცვლა სურს",
    hint: "დაუკავშირდით კლიენტს; ცვლილება Westore-ის კაბინეტში გააკეთეთ.",
  },
  customer_cancel_request: {
    title: "კლიენტს უკვე გაგზავნილი შეკვეთის გაუქმება სურს",
    hint: "გააუქმეთ Westore-ის კაბინეტში და დაუკავშირდით კლიენტს.",
  },
  status_conflict: {
    title: "Westore ჯერ კიდევ აწვდის შეკვეთას, რომელიც აქ დახურულია",
    hint: "შეამოწმეთ შეკვეთა ორივე მხარეს.",
  },
  westore_delivered_tnlu_closed: {
    title: "Westore-მა ჩააბარა და თანხა აიღო შეკვეთაზე, რომელიც აქ გაუქმებულია",
    hint: "შეამოწმეთ: შეიძლება შეკვეთა აქ ხელახლა უნდა გახსნათ და მიწოდებულად მონიშნოთ.",
  },
  returned_after_delivered: {
    title: "Westore აბრუნებს შეკვეთას, რომელიც აქ მიწოდებულად ითვლება",
    hint: "შეამოწმეთ Westore-ის კაბინეტში.",
  },
  possible_duplicate: {
    title: "Westore-ში ამ შეკვეთის ნიშნით რამდენიმე შეკვეთაა",
    hint: "შეამოწმეთ კაბინეტში; ზედმეტი შეკვეთა იქ გააუქმეთ.",
  },
  needs_owner: {
    title: "საჭიროა თქვენი შემოწმება",
    hint: "ნახეთ Westore-ის კაბინეტში, არის თუ არა ეს შეკვეთა იქ.",
  },
  orphan_outcome: {
    title: "გაგზავნის შედეგი ბოლომდე ვერ ჩაიწერა",
    hint: "შეამოწმეთ Westore-ის კაბინეტში, შეიქმნა თუ არა შეკვეთა.",
  },
  cart_leftovers: {
    title: "Westore-ის კალათაში შეიძლება ჩვენი პროდუქტები დარჩა",
    hint: "შეამოწმეთ კალათა კაბინეტში; ამავე შეკვეთის ხელახალი გაგზავნა მათ თავად ამოიღებს.",
  },
};

export function attentionKa(code: string | null | undefined): { title: string; hint: string } {
  return (code && ATTENTION_KA[code]) || { title: "საჭიროებს თქვენს ყურადღებას", hint: "" };
}

const ACTOR_KA: Record<string, string> = {
  "dashboard-ui": "თქვენ",
  "mcp-client": "Claude",
  "westore-sync": "ავტომატური შემოწმება",
  "westore-reaper": "სისტემა",
  migration: "ძველი ჩანაწერიდან",
};

export function actorKa(actor: string): string {
  return ACTOR_KA[actor] ?? actor;
}

export function shippingTypeKa(type: string | null | undefined): string {
  return isShippingType(type) ? SHIPPING_TYPE_LABELS[type] : "—";
}

// ─── formatting (Tbilisi time, whatever the server's or phone's zone) ──────────────────────

const MONTHS_KA = ["იან", "თებ", "მარ", "აპრ", "მაი", "ივნ", "ივლ", "აგვ", "სექ", "ოქტ", "ნოე", "დეკ"];
/** Georgia is UTC+4 all year (no DST). */
const TBILISI_OFFSET_MS = 4 * 3_600_000;
const pad = (n: number) => String(n).padStart(2, "0");

function msOf(value: string | Date | null | undefined): number | null {
  if (value == null) return null;
  const ms = typeof value === "string" ? Date.parse(value) : value.getTime();
  return Number.isFinite(ms) ? ms : null;
}

/** "30 ოქტ, 14:05" in Tbilisi time; "—" when unknown. */
export function kaDateTime(value: string | Date | null | undefined): string {
  const ms = msOf(value);
  if (ms === null) return "—";
  const d = new Date(ms + TBILISI_OFFSET_MS);
  return `${d.getUTCDate()} ${MONTHS_KA[d.getUTCMonth()]}, ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

/** "ახლახან", "5 წუთის წინ", "3 საათის წინ", "2 დღის წინ"; "—" when unknown. */
export function kaAgo(value: string | Date | null | undefined, nowMs: number): string {
  const ms = msOf(value);
  if (ms === null) return "—";
  const minutes = Math.max(0, Math.floor((nowMs - ms) / 60_000));
  if (minutes < 1) return "ახლახან";
  if (minutes < 60) return `${minutes} წუთის წინ`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} საათის წინ`;
  return `${Math.floor(hours / 24)} დღის წინ`;
}

/** "250 ₾", "250.5 ₾"; "—" when unknown. Never "0 ₾" for a missing amount. */
export function gelKa(amount: number | null | undefined): string {
  if (typeof amount !== "number" || !Number.isFinite(amount)) return "—";
  return `${amount.toLocaleString("en-US", { maximumFractionDigits: 2 })} ₾`;
}

/** The last four digits only ("…3456"), for lists where the name and amount identify the order. */
export function maskPhone(digits: string | null | undefined): string | null {
  const only = (digits ?? "").replace(/\D/g, "");
  return only.length >= 4 ? `…${only.slice(-4)}` : null;
}

// ─── the badge next to an order ────────────────────────────────────────────────────────────

export type BadgeShipment = {
  state: string;
  westoreStatusId: number | null;
  westoreStatus: string | null;
  attention: string | null;
};

/**
 * What the orders list and the order card say about an order's parcel. Attention wins (the owner
 * must act); an order that was never handed over says "გასაგზავნი" only while it is pending with
 * every detail filled in, so the list doesn't nag about orders that can't go anyway.
 */
export function westoreBadge(
  shipment: BadgeShipment | null,
  order: { status: string; detailsComplete: boolean },
): { label: string; variant: BadgeVariant } | null {
  if (shipment?.attention) return { label: "Westore · ყურადღება", variant: "critical" };
  if (!shipment || shipment.state === "unlinked") {
    return order.status === "pending" && order.detailsComplete ? { label: "Westore · გასაგზავნი", variant: "neutral" } : null;
  }
  switch (shipment.state) {
    case "sending":
      return { label: "Westore · იგზავნება", variant: "accent" };
    case "unknown":
      return { label: "Westore · მოწმდება", variant: "warning" };
    case "failed":
      // An old failure on an order closed since is history, not a task.
      return order.status === "pending" ? { label: "Westore · ვერ გაიგზავნა", variant: "critical" } : null;
    case "sent":
    case "delivered":
    case "closed": {
      const known = westoreStatus(shipment.westoreStatusId);
      const label = known?.label ?? shipment.westoreStatus ?? STATE_KA[shipment.state];
      const variant: BadgeVariant = known
        ? known.badge
        : shipment.state === "delivered"
          ? "success"
          : shipment.state === "closed"
            ? "neutral"
            : "accent";
      return { label: `Westore · ${label}`, variant };
    }
    default:
      return null;
  }
}

// ─── the order card ────────────────────────────────────────────────────────────────────────

export type CardView =
  | "hidden"
  | "not_connected"
  | "not_sent"
  | "failed"
  | "failed_closed"
  | "sending"
  | "unknown"
  | "sent"
  | "delivered"
  | "closed"
  | "closed_resend";

/** Which face the order card shows for the order's newest shipment. */
export function cardView(input: { orderStatus: string; connected: boolean; shipmentState: string | null }): CardView {
  const { orderStatus, connected, shipmentState } = input;
  const pending = orderStatus === "pending";
  switch (shipmentState) {
    case "sending":
    case "unknown":
    case "sent":
    case "delivered":
      return shipmentState;
    case "closed":
      // Westore cancelled or returned it, yet the order is (again) pending here — the customer
      // still wants it, or statuses aren't applied yet. Nothing is live, so it may go again.
      return pending && connected ? "closed_resend" : "closed";
    case "failed":
      if (!pending) return "failed_closed";
      return connected ? "failed" : "not_connected";
    default:
      // No shipment, or the last one was unlinked: only a pending order can still go.
      if (!pending) return "hidden";
      return connected ? "not_sent" : "not_connected";
  }
}

// ─── the send form ─────────────────────────────────────────────────────────────────────────

/** core/payload.ts SendForm, as the preview returns it (imported by shape: payload.ts is server-only). */
export type SendFormLike = {
  cityId: string | null;
  shippingType: string;
  fullname: string;
  phone: string;
  phone2: string;
  address: string;
  codGel: string;
  cashEnabled: boolean;
  comment: string;
  locality?: string | null;
  rememberCityAlias?: boolean;
};

/** The panel's editable copy of the form: plain strings, "" for none. */
export type SendDraft = {
  cityId: string;
  shippingType: string;
  fullname: string;
  phone: string;
  phone2: string;
  address: string;
  codGel: string;
  cashEnabled: boolean;
  comment: string;
  locality: string;
  rememberCityAlias: boolean;
};

/**
 * The draft for a preview's form. The server drops the place ("ადგილი: ხულო") while no city is
 * chosen, so until then the suggestion's guess stands in; once a city is set, what the server
 * kept is the truth — an emptied place stays empty.
 */
export function draftFromForm(form: SendFormLike, suggestedLocality: string | null): SendDraft {
  return {
    cityId: form.cityId ?? "",
    shippingType: form.shippingType,
    fullname: form.fullname,
    phone: form.phone,
    phone2: form.phone2,
    address: form.address,
    codGel: form.codGel,
    cashEnabled: form.cashEnabled,
    comment: form.comment,
    locality: form.locality ?? (form.cityId ? "" : (suggestedLocality ?? "")),
    rememberCityAlias: form.rememberCityAlias ?? false,
  };
}

/** The draft as the route's `form`: everything explicit, so the preview answers for exactly this. */
export function formFromDraft(draft: SendDraft): Record<string, unknown> {
  return {
    cityId: draft.cityId || null,
    shippingType: draft.shippingType,
    fullname: draft.fullname,
    phone: draft.phone,
    phone2: draft.phone2,
    address: draft.address,
    codGel: draft.codGel,
    cashEnabled: draft.cashEnabled,
    comment: draft.comment,
    locality: draft.locality,
    rememberCityAlias: draft.rememberCityAlias,
  };
}

const clean = (text: string) => text.replace(/\s+/g, " ").trim();
const phoneKey = (text: string) => normalizeGeorgianMobile(text) ?? clean(text);
function moneyKey(text: string): string {
  const value = normalizeDecimalInput(text);
  return isMoneyInput(value) ? Number(value).toFixed(2) : clean(text);
}

/**
 * Whether two drafts would be sent the same way, by the server's own normalization (spaces
 * collapsed, phones to 9 digits, "250" = "250.00", the amount ignored with cash off, the place
 * ignored without a city). "Remember this place" isn't sent to Westore, so it never counts. A
 * difference this misses only costs a "changed" round trip; the server's token is the judge.
 */
export function sameDraft(a: SendDraft, b: SendDraft): boolean {
  return (
    a.cityId === b.cityId &&
    a.shippingType === b.shippingType &&
    clean(a.fullname) === clean(b.fullname) &&
    phoneKey(a.phone) === phoneKey(b.phone) &&
    phoneKey(a.phone2) === phoneKey(b.phone2) &&
    clean(a.address) === clean(b.address) &&
    a.cashEnabled === b.cashEnabled &&
    (!a.cashEnabled || moneyKey(a.codGel) === moneyKey(b.codGel)) &&
    clean(a.comment) === clean(b.comment) &&
    (a.cityId === "" || clean(a.locality) === clean(b.locality))
  );
}

/** A Westore order that may already be this sale (send.ts DuplicateView, by shape). */
export type DuplicateLike = { westoreOrderId: string; kind: "marker" | "candidate" };

export type DuplicateChoice =
  | { kind: "none" }
  /** Exactly one cabinet order carries this order's marker: it IS this order and gets linked. */
  | { kind: "auto_link"; westoreOrderId: string }
  /** The owner must pick: link one of `options`, or (only for plain look-alikes) send anyway. */
  | { kind: "choose"; options: string[]; allowSendAnyway: boolean };

/** What the owner must decide before a send, by send.ts's own rules for duplicates. */
export function duplicateChoice(duplicates: readonly DuplicateLike[]): DuplicateChoice {
  const markers = duplicates.filter((d) => d.kind === "marker").map((d) => d.westoreOrderId);
  const candidates = duplicates.filter((d) => d.kind === "candidate").map((d) => d.westoreOrderId);
  if (markers.length === 1) return { kind: "auto_link", westoreOrderId: markers[0] };
  if (markers.length > 1) return { kind: "choose", options: markers, allowSendAnyway: false };
  if (candidates.length > 0) return { kind: "choose", options: candidates, allowSendAnyway: true };
  return { kind: "none" };
}

/** The decision string the route takes ("link:<id>" | "send_anyway"), checked against the choice. */
export function decisionReady(choice: DuplicateChoice, decision: string | null): boolean {
  if (choice.kind !== "choose") return true;
  if (decision === "send_anyway") return choice.allowSendAnyway;
  return decision !== null && decision.startsWith("link:") && choice.options.includes(decision.slice(5));
}

/** The Westore order a send would link instead of creating one, if any. */
export function linkTarget(choice: DuplicateChoice, decision: string | null): string | null {
  if (choice.kind === "auto_link") return choice.westoreOrderId;
  if (choice.kind === "choose" && decision?.startsWith("link:")) return decision.slice(5);
  return null;
}

/** core/cities.ts CitySuggestion, by shape. */
export type SuggestionLike = {
  cityId: string | null;
  confidence: "exact" | "district" | "alias" | "ambiguous" | "none";
  matchedText: string | null;
  locality: string | null;
  approximate: boolean;
};

/** The chip under the city select: why this city, or why the owner must pick one. */
export function cityReasonKa(
  suggestion: SuggestionLike,
  chosenCityId: string,
  nameOf: (cityId: string) => string | null,
): { text: string; tone: "ok" | "warn" } | null {
  const said = suggestion.matchedText ? `„${suggestion.matchedText}“` : null;
  if (!chosenCityId) {
    if (suggestion.confidence === "ambiguous") return { text: "მისამართში რამდენიმე ქალაქი წერია — აირჩიეთ სწორი.", tone: "warn" };
    return suggestion.locality
      ? { text: `„${suggestion.locality}“ Westore-ის სიაში არ არის — აირჩიეთ უახლოესი ქალაქი.`, tone: "warn" }
      : { text: "მისამართიდან ქალაქი ვერ ამოვიცანი — აირჩიეთ.", tone: "warn" };
  }
  if (chosenCityId !== suggestion.cityId) {
    const suggested = suggestion.cityId ? nameOf(suggestion.cityId) : null;
    return { text: suggested ? `თქვენ აირჩიეთ (მისამართით იქნებოდა ${suggested}).` : "თქვენ აირჩიეთ.", tone: "ok" };
  }
  const name = nameOf(chosenCityId) ?? chosenCityId;
  switch (suggestion.confidence) {
    case "exact":
      return { text: said ? `მისამართიდან: ${said}` : "მისამართიდან", tone: "ok" };
    case "district":
      return { text: `${said ? `უბანი ${said}` : "უბანი"} → ${name}`, tone: "ok" };
    case "alias":
      return {
        text: `დამახსოვრებული: ${said ?? "ადგილი"} → ${name}${suggestion.approximate ? " (უახლოესი ქალაქი)" : ""}`,
        tone: "ok",
      };
    default:
      return null;
  }
}

/** A Westore order's page in the cabinet (opens in the owner's own logged-in browser). */
export function cabinetOrderHref(westoreOrderId: string): string {
  return `https://westore.ge/platform/view-order.php?id=${encodeURIComponent(westoreOrderId)}`;
}

// ─── Settings: what GET /api/settings/westore adds to the overview (database only) ─────────

export type WestoreToggleView = { enabled: boolean; changedAt: string | null; changedBy: string | null };

export type WestoreOps = {
  health: {
    /** WESTORE_CABINET=1: this server may talk to the cabinet at all. */
    cabinetEnabled: boolean;
    /** TNLU_WESTORE_SYNC=1: this server runs the status sync. */
    syncScheduled: boolean;
    /** The newest westore SyncRun, whatever its outcome. */
    lastRun: { status: string; startedAt: string; finishedAt: string | null; recordsSynced: number; errorMessage: string | null } | null;
    lastSuccessAt: string | null;
  };
  toggles: { sendEnabled: WestoreToggleView; syncApply: WestoreToggleView; setupVideo: WestoreToggleView } | null;
  /** Hand-overs the owner must look at: an attention code, or a send still unconfirmed. */
  attention: {
    shipmentId: string;
    orderId: string;
    orderNumber: number;
    state: string;
    attention: string | null;
    westoreOrderId: string | null;
    updatedAt: string;
  }[];
  /** Cabinet orders no TNLU order claims (the sync's "unlinked" snapshot), newest first. */
  unlinked: {
    capturedAt: string;
    rows: {
      westoreOrderId: string;
      createdAt: string | null;
      cityName: string | null;
      statusId: number | null;
      statusLabel: string | null;
      codGel: number | null;
      recipient: string | null;
      /** Last four digits only. */
      phone: string | null;
      /** A pending, unsent TNLU order with the same phone and amount — a suggestion, never a link. */
      suggestion: { orderId: string; orderNumber: number } | null;
    }[];
  } | null;
  /** Pending orders with no live hand-over: what a cabinet order can be linked to. */
  linkableOrders: { orderId: string; orderNumber: number; customerName: string | null; totalGel: number }[];
  /** Places the send panel learned (westore_city_aliases); the city's name comes from past sends. */
  aliases: { place: string; cityId: string; cityName: string | null; approximate: boolean; addedAt: string | null }[];
  /** The camera setup video after delivery (lib/westore/setupVideo.ts), newest activity first. */
  setupVideo: {
    /** The server has the video file (SETUP_VIDEO_PATH). */
    fileReady: boolean;
    rows: {
      orderId: string;
      orderNumber: number;
      state: string;
      reason: string | null;
      /** westore | marked_delivered */
      trigger: string;
      deliveredAt: string;
      updatedAt: string;
      attempts: number;
    }[];
  } | null;
  /** Parts that couldn't be read, so an empty list isn't mistaken for "nothing there". */
  problems: string[];
};

export const SETUP_VIDEO_STATE_KA: Record<string, string> = {
  sending: "იგზავნება…",
  sent: "გაიგზავნა",
  waiting: "ელოდება კლიენტის შეტყობინებას",
  failed: "ვერ გაიგზავნა",
  unknown: "გაურკვეველია — შეამოწმეთ ჩატი",
  skipped: "არ გაიგზავნა",
  expired: "ვადა გავიდა",
};

export const SETUP_VIDEO_REASON_KA: Record<string, string> = {
  outside_window: "Messenger-ის ვადა გასულია",
  gated: "Meta-მ ამ კლიენტისთვის მიწერა შეზღუდა — შეამოწმეთ Messenger-ის კავშირი",
  no_messenger_chat: "შეკვეთას Messenger-ის ჩატი არ აქვს",
  already_sent_to_chat: "ამ კლიენტს ვიდეო უკვე გაეგზავნა",
  sent_by_hand: "ვიდეო ჩატში უკვე ხელით იყო გაგზავნილი",
  meta_error: "Meta-მ უარი თქვა",
  network: "Meta-მ არ უპასუხა — შეიძლება მივიდა",
  text_failed: "ვიდეო გაიგზავნა, ტექსტი — ვერა",
};

export const SETUP_VIDEO_TRIGGER_KA: Record<string, string> = {
  westore: "Westore: დასრულებული",
  marked_delivered: "მონიშნეთ მიწოდებულად",
};
