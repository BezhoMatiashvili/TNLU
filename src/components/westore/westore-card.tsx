import Link from "next/link";
import type { ReactNode } from "react";
import { prisma } from "@/lib/db";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Icon } from "@/components/ui/icon";
import { readWestoreAccount } from "@/lib/westore/account";
import { DASHBOARD_PATH, VIEW_ORDER_PATH, cabinetEnabled, cabinetUrl } from "@/lib/westore/cabinet/http";
import { lockingWestoreShipment } from "@/lib/westore/guard";
import { getWestoreShipmentView } from "@/lib/westore/send";
import type { ShipmentEventRecord, ShipmentRecord } from "@/lib/westore/shipments";
import { readWestoreToggles } from "@/lib/westore/toggles";
import { WestoreBadge } from "@/components/westore/westore-badge";
import {
  WestoreAllowResend,
  WestoreCheckNow,
  WestoreClearAttention,
  WestoreLinkForm,
  WestoreReload,
  WestoreSendingProgress,
  WestoreSendPanel,
  WestoreUnlink,
} from "@/components/westore/westore-send-panel";
import {
  STATE_KA,
  actorKa,
  attentionKa,
  cardView,
  gelKa,
  kaAgo,
  kaDateTime,
  shippingTypeKa,
} from "@/components/westore/westore-ui";

/**
 * The order page's Westore card: whether the order has gone to Westore, where the parcel is, and
 * the one next action (prepare the send, wait, link it, unlink it). A server component that reads
 * the database only — never Westore — so the order page never waits on Westore's site. The send
 * form and every write are client pieces (westore-send-panel.tsx) on the session-only routes.
 */

export type WestoreCardOrder = {
  id: string;
  orderNumber: number;
  status: string;
  customerName: string | null;
  customerPhone: string | null;
  deliveryAddress: string | null;
};

export type WestoreCardData =
  | { kind: "error"; locked: false }
  | {
      kind: "ok";
      order: WestoreCardOrder;
      connected: boolean;
      cabinet: boolean;
      sendEnabled: boolean;
      shipment: ShipmentRecord | null;
      events: ShipmentEventRecord[];
      /** A live hand-over (sending | unknown | sent): edit and cancel are refused while it lasts. */
      locked: boolean;
      /** When this was read, for "checked 5 minutes ago". */
      readAt: number;
    };

/**
 * Everything the card shows, plus the lock the order page needs for its Edit and Cancel buttons.
 * Never throws: a broken Westore read must not take the order page down with it.
 */
export async function loadWestoreCard(order: WestoreCardOrder): Promise<WestoreCardData> {
  try {
    // The view first: it reaps a send whose process died, so the lock below sees the same row.
    const [view, account, toggles] = await Promise.all([
      getWestoreShipmentView(order.id),
      readWestoreAccount(),
      readWestoreToggles(),
    ]);
    // The same predicate the server's guards enforce (activeOrderId), not a guess from the state.
    const live = await lockingWestoreShipment(prisma, order.id);
    return {
      kind: "ok",
      order,
      connected: account !== null,
      cabinet: cabinetEnabled(),
      sendEnabled: toggles.sendEnabled.enabled,
      shipment: view?.shipment ?? null,
      events: view?.events ?? [],
      locked: live !== null,
      readAt: Date.now(),
    };
  } catch (err) {
    console.error("[westore-card] could not read the Westore state:", err instanceof Error ? err.message : err);
    return { kind: "error", locked: false };
  }
}

const T = {
  title: "Westore",
  loadFailed: "Westore-ის მონაცემები ვერ წავიკითხე. სცადეთ გვერდის განახლება.",
  notConnected: "Westore არ არის დაკავშირებული.",
  connect: "დაკავშირება: პარამეტრები → Westore",
  notSent: "შეკვეთა ჯერ Westore-ში არ გაგზავნილა.",
  wasUnlinked: "წინა მიბმა Westore-ის შეკვეთასთან მოიხსნა.",
  sendOff: "გაგზავნა გამორთულია პარამეტრებში — ფორმის ნახვა მაინც შეგიძლიათ.",
  sendOffLink: "პარამეტრები",
  cabinetOff: "ეს სერვერი Westore-ის კაბინეტს არ უკავშირდება (WESTORE_CABINET), ამიტომ აქედან ვერ გაიგზავნება.",
  madeByHand: "უკვე შექმენით Westore-ში ხელით? მიაბით ნომრით",
  failedTitle: "ბოლო მცდელობა ვერ შედგა",
  failedClosed: (status: string) => `Westore-ში გაგზავნა ვერ შედგა; შეკვეთა ახლა „${status}“ სტატუსშია.`,
  sendingNote: "სანამ იგზავნება, შეკვეთის შეცვლა და გაუქმება აქ არ შეიძლება.",
  unknownTitle: "შედეგი ჯერ დაუდასტურებელია",
  unknownSentAt: (at: string) => `გაიგზავნა ${at}.`,
  unknownHow: (n: number) => `Westore-ში ავტომატურად ვეძებთ ჩვენი ნიშნით „TNLU #${n}“. ხელახლა ნუ გააგზავნით — შეიძლება ორი ამანათი წავიდეს.`,
  searchCabinet: "Westore-ის კაბინეტში ძებნა",
  foundIt: "Westore-ში იპოვეთ? მიაბით ნომრით",
  notThere: "Westore-ში ნამდვილად არ არის?",
  notThereHelp: "ჯერ კაბინეტში შეამოწმეთ ამ ტელეფონით. თუ შეკვეთა იქ არ არის, დაუშვით ხელახლა გაგზავნა — ბოლოს კიდევ ერთხელ ავტომატურად შევამოწმებთ.",
  statusAt: "სტატუსი შეიცვალა",
  checked: "ბოლოს შემოწმდა",
  city: "ქალაქი",
  shipping: "მიწოდება",
  cod: "ჩასაბარებელი",
  noCash: "ნაღდის გარეშე",
  tariff: "მიწოდების ტარიფი",
  tracking: "თრექინგი",
  recipient: "მიმღები",
  address: "მისამართი",
  returning: "ამანათი უკან ბრუნდება Westore-ის საწყობში.",
  lockNote: "სანამ შეკვეთა Westore-შია, აქ მისი შეცვლა და გაუქმება არ შეიძლება. გაუქმება ჯერ Westore-ის კაბინეტში მოითხოვეთ.",
  closedNote: "Westore-მა ეს შეკვეთა დახურა.",
  closedResend: "შეკვეთა აქ ისევ მოლოდინშია. თუ კლიენტს ის მაინც სურს, შეგიძლიათ Westore-ში ახალი შეკვეთა გააგზავნოთ.",
  linkWarnings: "მიბმისას შენიშნული განსხვავებები:",
  history: (n: number) => `ისტორია (${n})`,
  wrongLink: "არასწორად არის მიბმული?",
  requestedItems: "კლიენტს სურს:",
  quote: "კლიენტის სიტყვები:",
  reason: "მიზეზი:",
};

/** One history line, in Georgian. Unknown kinds show as their code: better visible than hidden. */
function describeEvent(e: ShipmentEventRecord): string {
  const detail = e.detail && typeof e.detail === "object" ? (e.detail as Record<string, unknown>) : {};
  const state = (value: string | null) => (value ? (STATE_KA[value] ?? value) : "—");
  switch (e.kind) {
    case "state":
      return e.fromValue ? `${state(e.fromValue)} → ${state(e.toValue)}` : state(e.toValue);
    case "submit":
      return "შეკვეთის ფორმა გაეგზავნა Westore-ს";
    case "link":
      return `მიება Westore-ის შეკვეთას #${e.toValue ?? "?"}`;
    case "unlink":
      return `მიბმა მოიხსნა (#${e.fromValue ?? "?"})${typeof detail.reason === "string" && detail.reason ? `: ${detail.reason}` : ""}`;
    case "attention":
      // No new code: the owner's "resolved", naming the flag it took off.
      if (!e.toValue && e.fromValue) {
        const note = typeof detail.note === "string" && detail.note ? ` — ${detail.note}` : "";
        return `მოგვარებულია: ${attentionKa(e.fromValue).title}${note}`;
      }
      return `ყურადღება: ${attentionKa(e.toValue).title}`;
    case "westore_status":
      return `Westore-ის სტატუსი: ${e.toValue ?? "—"}`;
    case "tnlu_status":
      return `აქაური სტატუსი გახდა „${e.toValue ?? "—"}“`;
    case "would_apply":
      return `ავტომატური ცვლილება გამორთულია — აქ გახდებოდა „${e.toValue ?? "—"}“`;
    case "orphan_outcome":
      return "გაგზავნის შედეგი ჩანაწერს ვერ მიება — შეამოწმეთ";
    case "note":
      if (detail.why === "cod_override") {
        return `ჩასაბარებელი თანხა და შეკვეთის ჯამი: ${gelKa(Number(detail.orderTotalFromGel))} → ${gelKa(Number(detail.orderTotalToGel))}`;
      }
      if (detail.why === "cart_leftovers_removed") return "წინა მცდელობის პროდუქტები Westore-ის კალათიდან ამოვიღეთ";
      return "შენიშვნა";
    case "error":
      return "შეცდომა";
    default:
      return e.kind;
  }
}

/** What the customer asked the bot for, from the attention event that raised it (this hand-over's own). */
function attentionDetail(
  events: ShipmentEventRecord[],
  shipmentId: string,
  code: string,
): { quote: string | null; reason: string | null; items: string | null } {
  const event = events.find((e) => e.shipmentId === shipmentId && e.kind === "attention" && e.toValue === code);
  const detail = event?.detail && typeof event.detail === "object" ? (event.detail as Record<string, unknown>) : {};
  const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
  const items = Array.isArray(detail.requestedItems)
    ? detail.requestedItems
        .map((item) => {
          if (!item || typeof item !== "object") return null;
          const { sku, quantity } = item as Record<string, unknown>;
          return typeof sku === "string" ? `${typeof quantity === "number" ? quantity : 1} × ${sku}` : null;
        })
        .filter(Boolean)
        .join(", ")
    : null;
  return { quote: text(detail.customerQuote), reason: text(detail.reason), items: items || null };
}

/** The differences the owner was warned about when linking (phone, amount), from this hand-over's link event. */
function linkWarnings(events: ShipmentEventRecord[], shipmentId: string, westoreOrderId: string | null): string[] {
  const event = events.find((e) => e.shipmentId === shipmentId && e.kind === "link" && e.toValue === westoreOrderId);
  const warnings = event?.detail && typeof event.detail === "object" ? (event.detail as Record<string, unknown>).warnings : null;
  return Array.isArray(warnings) ? warnings.filter((w): w is string => typeof w === "string") : [];
}

/** Name and address as they went to Westore (the send's payload); nothing for a linked order. */
function sentTo(payload: unknown): { fullname: string | null; address: string | null } {
  const form = payload && typeof payload === "object" ? (payload as Record<string, unknown>).form : null;
  const f = form && typeof form === "object" ? (form as Record<string, unknown>) : {};
  return {
    fullname: typeof f.fullname === "string" && f.fullname ? f.fullname : null,
    address: typeof f.address === "string" && f.address ? f.address : null,
  };
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-foreground-muted">{label}</dt>
      <dd className="wrap-anywhere">{children}</dd>
    </div>
  );
}

function Fold({ summary, children }: { summary: string; children: ReactNode }) {
  return (
    <details className="group rounded-lg border border-border">
      <summary className="flex min-h-10 cursor-pointer list-none items-center justify-between gap-2 px-3 text-sm text-accent [&::-webkit-details-marker]:hidden">
        <span className="wrap-anywhere">{summary}</span>
        <Icon name="chevronDown" className="size-4 shrink-0 transition-transform group-open:rotate-180 motion-reduce:transition-none" />
      </summary>
      <div className="border-t border-border p-3">{children}</div>
    </details>
  );
}

function CabinetLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex min-h-10 items-center gap-1 font-medium text-accent hover:underline sm:min-h-0"
    >
      {children}
      <Icon name="externalLink" className="size-3.5" />
    </a>
  );
}

export function WestoreCard({ data }: { data: WestoreCardData }) {
  if (data.kind === "error") {
    return (
      <Card>
        <CardHeader>
          <CardTitle>{T.title}</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-critical">{T.loadFailed}</p>
        </CardContent>
      </Card>
    );
  }

  const { order, shipment, events } = data;
  const view = cardView({ orderStatus: order.status, connected: data.connected, shipmentState: shipment?.state ?? null });
  if (view === "hidden") return null;

  const now = data.readAt;
  const detailsComplete = Boolean(order.customerName && order.customerPhone && order.deliveryAddress);
  const attention = shipment?.attention ? attentionKa(shipment.attention) : null;
  const asked = shipment?.attention ? attentionDetail(events, shipment.id, shipment.attention) : null;
  // Keyed by the row's last change, so a finished send's form starts clean on the next attempt.
  const panelKey = shipment ? `${shipment.id}:${shipment.state}:${shipment.updatedAt.toISOString()}` : "new";

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
        <CardTitle>{T.title}</CardTitle>
        <WestoreBadge shipment={shipment} orderStatus={order.status} detailsComplete={detailsComplete} />
      </CardHeader>
      <CardContent className="flex flex-col gap-3 text-sm">
        {attention && (
          <div role="alert" className="rounded-lg border border-critical/40 bg-critical/10 p-3">
            <p className="font-medium text-critical wrap-anywhere">{attention.title}</p>
            {attention.hint && <p className="mt-1 wrap-anywhere">{attention.hint}</p>}
            {asked?.items && (
              <p className="mt-1 wrap-anywhere">
                <span className="text-foreground-muted">{T.requestedItems}</span> {asked.items}
              </p>
            )}
            {asked?.reason && (
              <p className="mt-1 wrap-anywhere">
                <span className="text-foreground-muted">{T.reason}</span> {asked.reason}
              </p>
            )}
            {asked?.quote && (
              <blockquote className="mt-2 border-l-2 border-critical/40 pl-2 italic wrap-anywhere">
                <span className="sr-only">{T.quote}</span>„{asked.quote}“
              </blockquote>
            )}
            {/* Keyed by row and code: a tap armed for one flag never confirms another. */}
            {shipment?.attention && (
              <WestoreClearAttention key={`${shipment.id}:${shipment.attention}`} orderId={order.id} code={shipment.attention} />
            )}
          </div>
        )}

        {view === "not_connected" && (
          <p>
            {T.notConnected}{" "}
            <Link href="/settings#westore" className="inline-flex min-h-10 items-center text-accent hover:underline sm:min-h-0">
              {T.connect}
            </Link>
          </p>
        )}

        {view === "not_sent" && (
          <>
            <p className="text-foreground-muted">
              {T.notSent}
              {shipment?.state === "unlinked" ? ` ${T.wasUnlinked}` : ""}
            </p>
            <SendNotes cabinet={data.cabinet} sendEnabled={data.sendEnabled} />
            <WestoreSendPanel key={panelKey} orderId={order.id} orderNumber={order.orderNumber} />
            {data.cabinet && (
              <Fold summary={T.madeByHand}>
                <WestoreLinkForm orderId={order.id} />
              </Fold>
            )}
          </>
        )}

        {view === "failed" && shipment && (
          <>
            <div className="rounded-lg border border-border bg-background p-3">
              <p className="font-medium">{T.failedTitle}</p>
              {shipment.outcomeMessage && <p className="mt-1 wrap-anywhere">{shipment.outcomeMessage}</p>}
              <p className="mt-1 text-xs text-foreground-muted">{kaDateTime(shipment.updatedAt)}</p>
            </div>
            <SendNotes cabinet={data.cabinet} sendEnabled={data.sendEnabled} />
            <WestoreSendPanel key={panelKey} orderId={order.id} orderNumber={order.orderNumber} retry />
            {data.cabinet && (
              <Fold summary={T.madeByHand}>
                <WestoreLinkForm orderId={order.id} />
              </Fold>
            )}
          </>
        )}

        {view === "failed_closed" && <p className="text-foreground-muted">{T.failedClosed(order.status)}</p>}

        {view === "sending" && shipment && (
          <>
            <WestoreSendingProgress
              orderId={order.id}
              phase={shipment.phase}
              startedAt={shipment.sendStartedAt?.toISOString() ?? null}
            />
            <p className="text-xs text-foreground-muted">{T.sendingNote}</p>
          </>
        )}

        {view === "unknown" && shipment && (
          <>
            <div className="rounded-lg border border-warning/40 bg-warning/10 p-3">
              <p className="font-medium text-warning">{T.unknownTitle}</p>
              {shipment.outcomeMessage && <p className="mt-1 wrap-anywhere">{shipment.outcomeMessage}</p>}
              <p className="mt-1 wrap-anywhere">
                {shipment.sendStartedAt ? `${T.unknownSentAt(kaDateTime(shipment.sendStartedAt))} ` : ""}
                {T.unknownHow(shipment.orderNumber)}
              </p>
            </div>
            <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
              {shipment.phone && <CabinetLink href={cabinetUrl(DASHBOARD_PATH, { q: shipment.phone })}>{T.searchCabinet}</CabinetLink>}
              {/* Without the cabinet this server can't look; the page re-read still shows what the main server found. */}
              {data.cabinet ? <WestoreCheckNow orderId={order.id} /> : <WestoreReload />}
            </div>
            <Fold summary={T.foundIt}>
              <WestoreLinkForm orderId={order.id} />
            </Fold>
            <Fold summary={T.notThere}>
              <div className="flex flex-col gap-2">
                <p className="text-foreground-muted">{T.notThereHelp}</p>
                <WestoreAllowResend orderId={order.id} />
              </div>
            </Fold>
            <p className="text-xs text-foreground-muted">{T.lockNote}</p>
          </>
        )}

        {(view === "sent" || view === "delivered" || view === "closed") && shipment && (
          <Handed shipment={shipment} events={events} now={now} view={view} cabinet={data.cabinet} />
        )}

        {view === "closed_resend" && shipment && (
          <>
            <Handed shipment={shipment} events={events} now={now} view="closed" cabinet={data.cabinet} />
            <p className="text-foreground-muted">{T.closedResend}</p>
            <SendNotes cabinet={data.cabinet} sendEnabled={data.sendEnabled} />
            <WestoreSendPanel key={panelKey} orderId={order.id} orderNumber={order.orderNumber} retry />
            {data.cabinet && (
              <Fold summary={T.madeByHand}>
                <WestoreLinkForm orderId={order.id} />
              </Fold>
            )}
          </>
        )}

        {events.length > 0 && view !== "sending" && (
          <Fold summary={T.history(events.length)}>
            <ol className="flex flex-col gap-2">
              {events.map((e) => (
                <li key={e.id} className="border-l-2 border-border pl-2">
                  <p className="text-xs text-foreground-muted">
                    {kaDateTime(e.at)} · {actorKa(e.actor)}
                  </p>
                  <p className="wrap-anywhere">{describeEvent(e)}</p>
                </li>
              ))}
            </ol>
          </Fold>
        )}
      </CardContent>
    </Card>
  );
}

function SendNotes({ cabinet, sendEnabled }: { cabinet: boolean; sendEnabled: boolean }) {
  if (!cabinet) return <p className="text-xs text-foreground-muted">{T.cabinetOff}</p>;
  if (sendEnabled) return null;
  return (
    <p className="text-xs text-warning">
      {T.sendOff}{" "}
      <Link href="/settings#westore" className="inline-flex min-h-10 items-center text-accent hover:underline sm:min-h-0">
        {T.sendOffLink}
      </Link>
    </p>
  );
}

/** The parcel is (or was) with Westore: where it is, what it carries, and the wrong-link escape. */
function Handed({
  shipment,
  events,
  now,
  view,
  cabinet,
}: {
  shipment: ShipmentRecord;
  events: ShipmentEventRecord[];
  now: number;
  view: "sent" | "delivered" | "closed";
  /** This server may read Westore's cabinet ("check now"). */
  cabinet: boolean;
}) {
  const to = sentTo(shipment.payload);
  const warnings = linkWarnings(events, shipment.id, shipment.westoreOrderId);
  return (
    <>
      {shipment.westoreOrderId && (
        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-3">
          <CabinetLink href={cabinetUrl(VIEW_ORDER_PATH, { id: shipment.westoreOrderId })}>
            Westore #{shipment.westoreOrderId}
          </CabinetLink>
          {cabinet && <WestoreCheckNow orderId={shipment.orderId} />}
        </div>
      )}
      {shipment.returning && <p className="text-warning">{T.returning}</p>}
      {view === "closed" && <p className="text-foreground-muted">{T.closedNote}</p>}
      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-3">
        <Fact label={T.statusAt}>{kaDateTime(shipment.westoreStatusAt)}</Fact>
        <Fact label={T.checked}>{kaAgo(shipment.lastCheckedAt, now)}</Fact>
        <Fact label={T.city}>{shipment.cityName ?? "—"}</Fact>
        <Fact label={T.shipping}>{shippingTypeKa(shipment.shippingType)}</Fact>
        <Fact label={T.cod}>{shipment.cashEnabled ? gelKa(shipment.codGel) : T.noCash}</Fact>
        <Fact label={T.tariff}>{gelKa(shipment.deliveryTariffGel)}</Fact>
        {shipment.trackingNumber && <Fact label={T.tracking}>{shipment.trackingNumber}</Fact>}
        {to.fullname && <Fact label={T.recipient}>{to.fullname}</Fact>}
        {to.address && (
          <div className="col-span-2 min-w-0 sm:col-span-3">
            <dt className="text-xs text-foreground-muted">{T.address}</dt>
            <dd className="wrap-anywhere">{to.address}</dd>
          </div>
        )}
      </dl>
      {warnings.length > 0 && (
        <div className="rounded-lg border border-warning/40 bg-warning/10 p-3">
          <p className="font-medium text-warning">{T.linkWarnings}</p>
          <ul className="mt-1 list-disc pl-5">
            {warnings.map((w) => (
              <li key={w} className="wrap-anywhere">
                {w}
              </li>
            ))}
          </ul>
        </div>
      )}
      {view === "sent" && <p className="text-xs text-foreground-muted">{T.lockNote}</p>}
      {shipment.westoreOrderId && (
        <Fold summary={T.wrongLink}>
          <WestoreUnlink orderId={shipment.orderId} />
        </Fold>
      )}
    </>
  );
}
