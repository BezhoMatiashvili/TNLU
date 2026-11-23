"use client";

import Link from "next/link";
import { useEffect, useId, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { BTN_DANGER, BTN_PRIMARY, BTN_SECONDARY, INPUT, INPUT_SM, LABEL } from "@/components/ui/styles";
import { useTwoTap } from "@/components/westore/westore-send-panel";
import { StockFollowRow } from "@/components/westore/westore-stock-follow";
import {
  SETUP_VIDEO_REASON_KA,
  SETUP_VIDEO_STATE_KA,
  SETUP_VIDEO_TRIGGER_KA,
  STATE_KA,
  actorKa,
  attentionKa,
  cabinetOrderHref,
  gelKa,
  kaAgo,
  kaDateTime,
  type WestoreOps,
  type WestoreToggleView,
} from "@/components/westore/westore-ui";
import type { WestoreOverview } from "@/lib/westore/catalog";

/**
 * Settings → Westore: the cabinet login, the sync's health, the owner's switches, what needs
 * attention, cabinet orders waiting for a link, the setup videos sent after delivery, how each
 * item ships, and the places the send panel learned. Georgian, like every Westore panel. The root carries id="westore" so the order
 * card can link here.
 */

type Overview = WestoreOverview & { ops?: WestoreOps | null };
type LinkMode = "product" | "inside" | "none";
type LinkDraft = { mode: LinkMode; number: string; weightKg: string; host: string };
type Draft = Record<string, LinkDraft>;

const T = {
  intro:
    "Westore ინახავს კამერებს, აწვდის მათ კლიენტებს და აგროვებს ნაღდ ფულს. შეკვეთა Westore-ში შეკვეთის გვერდიდან იგზავნება: ფორმა წინასწარ ივსება, თქვენ ამოწმებთ და ადასტურებთ. Westore-ის სტატუსები აქ ავტომატურად ბრუნდება.",
  loading: "იტვირთება…",
  loadFailed: "Westore-ის მონაცემები ვერ ჩაიტვირთა. განაახლეთ გვერდი.",
  network: "კავშირი ვერ დამყარდა — შეამოწმეთ ინტერნეტი და სცადეთ ხელახლა.",
  apiOk: (cities: number, types: string) => `✓ Westore-ის API ხელმისაწვდომია — ${cities} ქალაქი; მიწოდების ტიპები: ${types}`,
  apiDown: (problem: string) => `✗ Westore-ის API მიუწვდომელია: ${problem}`,
  connected: "დაკავშირებულია",
  invalid: "Westore ვერ წავიკითხე — შეამოწმეთ შესვლის მონაცემები",
  notConnected: "არ არის დაკავშირებული",
  account: (idnumber: string, westoreId: string) => `საიდენტიფიკაციო კოდი ${idnumber} · Westore-ის კომპანია ${westoreId}`,
  connectedAt: (at: string) => `დაკავშირდა ${at}`,
  disconnect: "გათიშვა",
  disconnectConfirm: "დაადასტურეთ გათიშვა",
  disconnecting: "ითიშება…",
  disconnectFailed: "გათიშვა ვერ მოხერხდა.",
  idLabel: (again: boolean) => `${again ? "ხელახლა დაკავშირება: " : ""}საიდენტიფიკაციო კოდი (Westore-ის კაბინეტის ლოგინი)`,
  password: "პაროლი",
  connect: "დაკავშირება",
  connecting: "უკავშირდება…",
  connectFailed: "დაკავშირება ვერ მოხერხდა.",
  // health
  syncTitle: "სტატუსების შემოწმება",
  syncNever: "Westore ჯერ არ შემოწმებულა.",
  syncOff: "ამ სერვერზე ავტომატური შემოწმება გამორთულია (TNLU_WESTORE_SYNC).",
  syncRunning: (ago: string) => `მიმდინარეობს — დაიწყო ${ago}.`,
  syncOk: (ago: string) => `ბოლო შემოწმება ${ago} ✓`,
  syncStale: "ორ საათზე მეტია არ შემოწმებულა — შეიძლება შემოწმება შეჩერდა.",
  syncError: (ago: string) => `ბოლო შემოწმება ვერ მოხერხდა (${ago}):`,
  syncChanged: (n: number) => `ცვლილებები: ${n}`,
  syncOther: (ago: string) => `ბოლო შემოწმება: ${ago}.`,
  lastSuccess: (ago: string) => `ბოლო წარმატებული შემოწმება: ${ago}.`,
  cabinetOn: "ეს სერვერი Westore-ის კაბინეტს უკავშირდება.",
  cabinetOff: "ეს სერვერი Westore-ის კაბინეტს არ უკავშირდება (WESTORE_CABINET) — გაგზავნა და შემოწმება მხოლოდ მთავარი სერვერიდან ხდება.",
  problems: (what: string) => `ზოგი მონაცემი ვერ წავიკითხე: ${what}.`,
  // switches
  switchesTitle: "ავტომატიკა",
  sendTitle: "Westore-ში გაგზავნა",
  sendHelp:
    "ჩართულისას შეკვეთის გვერდიდან (და Claude-იდან, თქვენი დადასტურებით) შეკვეთა Westore-ში იგზავნება. გამორთვა ახალ გაგზავნებს მაშინვე აჩერებს.",
  applyTitle: "სტატუსების ავტომატური ცვლილება",
  applyHelp:
    "ჩართულისას Westore-ის „დასრულებული“ შეკვეთას აქ მიწოდებულად აქცევს, „გაუქმებული“ და „უკან დაბრუნებული“ — გაუქმებულად (მარაგი ბრუნდება). გამორთულისას მხოლოდ ვაკვირდებით და შეკვეთის ისტორიაში ვინიშნავთ, რას შევცვლიდით.",
  on: "ჩართულია",
  off: "გამორთულია",
  turnOn: "ჩართვა",
  turnOff: "გამორთვა",
  confirmOn: "დაადასტურეთ ჩართვა",
  videoTitle: "კამერის დაყენების ვიდეო",
  videoHelp:
    "როცა Westore-ში შეკვეთა „დასრულებული“ გახდება, ან თქვენ შეკვეთას მიწოდებულად მონიშნავთ, კამერის მყიდველს Messenger-ში ავტომატურად ეგზავნება დაყენების ვიდეო (ერთხელ). Messenger-ი ამას მხოლოდ კლიენტის ბოლო შეტყობინებიდან 24 საათში უშვებს (რეკლამიდან მოსულზე — 7 დღემდე); თუ ვადა გასულია, ვიდეო გაიგზავნება, როგორც კი კლიენტი ისევ მოგწერთ.",
  changedBy: (who: string, at: string) => `ბოლოს შეცვალა: ${who}, ${at}`,
  switchFailed: "ვერ შეიცვალა.",
  // setup videos
  videosTitle: "დაყენების ვიდეოები",
  videosNone: "ჯერ არცერთი.",
  videoFileMissing: "ვიდეოს ფაილი სერვერზე ვერ მოიძებნა (SETUP_VIDEO_PATH) — ვიდეოები არ იგზავნება.",
  videoDelivered: (at: string) => `მიწოდება: ${at}`,
  // attention
  attentionTitle: "საჭიროებს თქვენს ყურადღებას",
  attentionNone: "ყველაფერი რიგზეა.",
  orderRef: (n: number) => `შეკვეთა #${n}`,
  // unlinked
  unlinkedTitle: "Westore-ის შეკვეთები, რომლებიც აქ არაფერზეა მიბმული",
  unlinkedHelp: "Westore-ში ხელით შექმნილი შეკვეთები. მიაბით აქაურ შეკვეთას — მერე მისი სტატუსი ავტომატურად განახლდება.",
  unlinkedAsOf: (ago: string) => `მდგომარეობა: ${ago}.`,
  unlinkedNone: "ასეთი შეკვეთა არ არის.",
  unlinkedNotYet: "სია პირველი შემოწმების შემდეგ გამოჩნდება.",
  suggested: (n: number) => `ტელეფონი და თანხა ემთხვევა შეკვეთას #${n}`,
  pickOrder: "— აირჩიეთ შეკვეთა —",
  orderOption: (n: number, name: string | null, total: string) => `#${n} · ${name ?? "უსახელო"} · ${total}`,
  linkTo: (n: number) => `მიბმა #${n}-ზე`,
  link: "მიბმა",
  linkConfirm: "დაადასტურეთ",
  linkFailed: "მიბმა ვერ მოხერხდა.",
  noLinkable: "მისაბმელი შეკვეთა არ არის (მოლოდინში მყოფი, ჯერ გაუგზავნელი).",
  // products
  productsTitle: "პროდუქტები",
  productsHelp:
    "მიუთითეთ, როგორ მიდის თითოეული ნივთი Westore-ში: როგორც Westore-ის პროდუქტი, ან სხვა ნივთის ყუთში (მაგ. მეხსიერების ბარათი კამერის ყუთში). მარაგის ორი რიცხვი მხოლოდ შესადარებლადაა: TNLU ერთეულს მაშინ აკლებს, როცა კლიენტი შეუკვეთავს, Westore — როცა გაგზავნის.",
  noWestoreProducts: "Westore ამ ანგარიშზე პროდუქტებს ჯერ არ აჩვენებს.",
  mode: "როგორ იგზავნება",
  modes: { product: "Westore-ის პროდუქტი", inside: "სხვა ნივთის ყუთში", none: "არ არის მიბმული" } as Record<LinkMode, string>,
  westoreProduct: "Westore-ის პროდუქტი",
  pickProduct: "— აირჩიეთ —",
  missingProduct: (number: string) => `${number} (აღარ ჩანს)`,
  weight: "წონა, კგ",
  weightPlaceholder: "მაგ. 1.2",
  host: "რომელი ნივთის ყუთში",
  pickHost: "— აირჩიეთ ნივთი —",
  stockLine: (sku: string, tnlu: number) => `${sku} · TNLU მარაგი ${tnlu}`,
  westoreStock: (qty: number | null) => ` · Westore ${qty ?? "უცნობია"}`,
  staleLink: (number: string) => ` · Westore ${number}-ს აღარ აჩვენებს`,
  inactive: "არააქტიური",
  save: "ბმების შენახვა",
  saving: "ინახება…",
  saved: "შენახულია.",
  saveFailed: "შენახვა ვერ მოხერხდა.",
  notLinkedList: "Westore-ის პროდუქტები, რომლებიც არცერთ ნივთზე არ არის მიბმული:",
  inStock: (qty: number | null) => `საწყობში ${qty ?? "უცნობია"}`,
  // aliases
  aliasesTitle: "დამახსოვრებული ადგილები",
  aliasesHelp:
    "ადგილები, რომლებიც Westore-ის სიაში არ არის, და ქალაქი, რომელიც მათთვის აირჩიეთ. გაგზავნის ფორმა ამ ქალაქს თავად შეარჩევს.",
  aliasesNone: "ჯერ არცერთი — გაგზავნის ფორმაში „დაიმახსოვრე“ მონიშნეთ.",
  aliasCity: (name: string | null, id: string) => name ?? `ქალაქი #${id}`,
  approximate: "უახლოესი ქალაქი",
  remove: "წაშლა",
  removeConfirm: "დაადასტურეთ",
  removeFailed: "წაშლა ვერ მოხერხდა.",
};

function draftFrom(overview: WestoreOverview): Draft {
  return Object.fromEntries(
    overview.items.map((item) => [
      item.productId,
      {
        mode: item.linkMode ?? "none",
        number: item.link?.number ?? "",
        weightKg: item.link?.weightKg == null ? "" : String(item.link.weightKg),
        host: item.insideHostProductId ?? "",
      },
    ]),
  );
}

type Reply = { ok: boolean; status: number; body: Record<string, unknown>; network: boolean };

async function call(url: string, init?: RequestInit): Promise<Reply> {
  try {
    const res = await fetch(url, { cache: "no-store", ...init });
    const body = ((await res.json().catch(() => null)) ?? {}) as Record<string, unknown>;
    return { ok: res.ok, status: res.status, body, network: false };
  } catch {
    return { ok: false, status: 0, body: {}, network: true };
  }
}

function sendJson(url: string, method: string, data: unknown): Promise<Reply> {
  return call(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
}

function errorOf(reply: Reply, fallback: string): string {
  if (reply.network) return T.network;
  return typeof reply.body.error === "string" && reply.body.error ? reply.body.error : fallback;
}

function Section({ title, help, children }: { title: string; help?: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2 border-t border-border pt-4">
      <div>
        <h3 className="text-sm font-medium">{title}</h3>
        {help && <p className="text-sm text-foreground-muted">{help}</p>}
      </div>
      {children}
    </section>
  );
}

export function WestoreSettings() {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft>({});
  const [idnumber, setIdnumber] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState<"connect" | "disconnect" | "save" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  // When the data was read, for "5 minutes ago" (set with the data, not during render).
  const [now, setNow] = useState(0);
  const disconnectTap = useTwoTap();

  /** A reply without `ops` (the products save) keeps the ops already shown. */
  function show(next: Overview) {
    setOverview((previous) => ({ ...next, ops: next.ops ?? previous?.ops ?? null }));
    setDraft(draftFrom(next));
    setNow(Date.now());
  }

  async function reloadOps() {
    const reply = await call("/api/settings/westore?only=ops");
    const ops = reply.ok ? (reply.body.ops as WestoreOps | undefined) : undefined;
    if (ops) {
      setOverview((previous) => (previous ? { ...previous, ops } : previous));
      setNow(Date.now());
    }
  }

  useEffect(() => {
    call("/api/settings/westore").then((reply) => {
      if (reply.ok && reply.body.account) show(reply.body as unknown as Overview);
      else setLoadError(errorOf(reply, T.loadFailed));
    });
  }, []);

  async function handleConnect() {
    setBusy("connect");
    setError(null);
    const reply = await sendJson("/api/settings/westore", "POST", { idnumber, password });
    setBusy(null);
    if (!reply.ok) {
      setError(errorOf(reply, T.connectFailed));
      return;
    }
    show(reply.body as unknown as Overview);
    setPassword("");
  }

  async function handleDisconnect() {
    if (!disconnectTap.armed) {
      disconnectTap.arm();
      return;
    }
    disconnectTap.disarm();
    setBusy("disconnect");
    setError(null);
    const reply = await call("/api/settings/westore", { method: "DELETE" });
    setBusy(null);
    if (!reply.ok) {
      setError(errorOf(reply, T.disconnectFailed));
      return;
    }
    show(reply.body as unknown as Overview);
  }

  async function handleSave() {
    setBusy("save");
    setLinkError(null);
    setSaved(false);
    const reply = await sendJson("/api/settings/westore/products", "PUT", {
      links: Object.entries(draft).map(([productId, d]) =>
        d.mode === "inside"
          ? { productId, mode: "inside", hostProductId: d.host || null }
          : d.mode === "product" && d.number
            ? { productId, mode: "product", number: d.number, weightKg: d.weightKg.trim() === "" ? null : d.weightKg }
            : { productId, mode: "none" },
      ),
    });
    setBusy(null);
    if (!reply.ok) {
      setLinkError(errorOf(reply, T.saveFailed));
      return;
    }
    show(reply.body as unknown as Overview);
    setSaved(true);
  }

  function edit(productId: string, patch: Partial<LinkDraft>) {
    setSaved(false);
    setDraft((d) => ({ ...d, [productId]: { ...(d[productId] ?? { mode: "none", number: "", weightKg: "", host: "" }), ...patch } }));
  }

  const account = overview?.account;
  const ops = overview?.ops ?? null;
  const unlinkedProducts = overview?.westoreProducts.filter((p) => !p.linkedProductId) ?? [];

  return (
    <div id="westore" className="flex flex-col gap-4">
      <p className="text-sm text-foreground-muted">{T.intro}</p>

      {overview && (
        <p className={cn("text-sm wrap-anywhere", overview.reference.reachable ? "text-foreground-muted" : "text-critical")}>
          {overview.reference.reachable
            ? T.apiOk(overview.reference.cityCount, overview.reference.shippingTypes.map((t) => `${t.name} (${t.id})`).join(", "))
            : T.apiDown(overview.reference.problem)}
        </p>
      )}

      {loadError && <p className="text-sm text-critical wrap-anywhere">{loadError}</p>}

      {account == null ? (
        !loadError && <p className="text-sm text-foreground-muted">{T.loading}</p>
      ) : account.connected ? (
        <div className="flex flex-col gap-2">
          <Badge variant={account.valid ? "success" : "critical"} className="self-start">
            {account.valid ? T.connected : T.invalid}
          </Badge>
          <ul className="text-sm text-foreground-muted">
            <li className="wrap-anywhere">{T.account(account.idnumber, account.westoreId)}</li>
            <li>{T.connectedAt(kaDateTime(account.connectedAt))}</li>
          </ul>
          {account.problem && <p className="text-sm text-critical wrap-anywhere">{account.problem}</p>}
          <button
            type="button"
            onClick={handleDisconnect}
            onBlur={disconnectTap.disarm}
            disabled={busy !== null}
            className={cn(BTN_DANGER, "w-full sm:w-fit", disconnectTap.armed && "border-critical bg-critical/10")}
          >
            {busy === "disconnect" ? T.disconnecting : disconnectTap.armed ? T.disconnectConfirm : T.disconnect}
          </button>
        </div>
      ) : (
        <Badge variant="warning" className="self-start">
          {T.notConnected}
        </Badge>
      )}

      {/* Also when the overview failed to load: reconnecting is how a broken login gets fixed. */}
      {(account || loadError) && (
        <div className="grid gap-2 sm:grid-cols-2">
          <div>
            <label htmlFor="westore-idnumber" className={LABEL}>
              {T.idLabel(account?.connected ?? false)}
            </label>
            <input
              id="westore-idnumber"
              inputMode="numeric"
              autoComplete="off"
              value={idnumber}
              onChange={(e) => setIdnumber(e.target.value)}
              className={cn(INPUT, "min-h-10")}
            />
          </div>
          <div>
            <label htmlFor="westore-password" className={LABEL}>
              {T.password}
            </label>
            <input
              id="westore-password"
              type="password"
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className={cn(INPUT, "min-h-10")}
            />
          </div>
          <button
            type="button"
            onClick={handleConnect}
            disabled={busy !== null || !idnumber.trim() || !password}
            className={cn(BTN_PRIMARY, "w-full sm:w-fit")}
          >
            {busy === "connect" ? T.connecting : T.connect}
          </button>
          {error && <p className="text-sm text-critical wrap-anywhere sm:col-span-2">{error}</p>}
        </div>
      )}

      {account?.connected && ops && (
        <>
          <Health ops={ops} now={now} />
          {ops.toggles && (
            <Section title={T.switchesTitle}>
              <SwitchRow name="sendEnabled" title={T.sendTitle} help={T.sendHelp} state={ops.toggles.sendEnabled} onChanged={reloadOps} />
              <SwitchRow name="syncApply" title={T.applyTitle} help={T.applyHelp} state={ops.toggles.syncApply} onChanged={reloadOps} />
              <StockFollowRow />
              <SwitchRow name="setupVideo" title={T.videoTitle} help={T.videoHelp} state={ops.toggles.setupVideo} onChanged={reloadOps} />
            </Section>
          )}
          {ops.setupVideo && <SetupVideos view={ops.setupVideo} />}
          <Section title={T.attentionTitle}>
            {ops.attention.length === 0 ? (
              <p className="text-sm text-foreground-muted">{T.attentionNone}</p>
            ) : (
              <ul className="flex flex-col divide-y divide-border">
                {ops.attention.map((row) => (
                  <li key={row.shipmentId}>
                    <Link href={`/orders/${row.orderId}`} className="flex min-h-12 flex-col justify-center gap-0.5 py-2 text-sm hover:underline">
                      <span className="font-medium wrap-anywhere">
                        <span className={row.attention ? "text-critical" : "text-warning"}>{T.orderRef(row.orderNumber)}</span> ·{" "}
                        {row.attention ? attentionKa(row.attention).title : STATE_KA[row.state] ?? row.state}
                      </span>
                      <span className="text-xs text-foreground-muted">
                        {row.westoreOrderId ? `Westore #${row.westoreOrderId} · ` : ""}
                        {kaAgo(row.updatedAt, now)}
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Section>
          <Section title={T.unlinkedTitle} help={T.unlinkedHelp}>
            {!ops.unlinked ? (
              <p className="text-sm text-foreground-muted">{T.unlinkedNotYet}</p>
            ) : (
              <>
                <p className="text-xs text-foreground-muted">{T.unlinkedAsOf(kaAgo(ops.unlinked.capturedAt, now))}</p>
                {ops.unlinked.rows.length === 0 ? (
                  <p className="text-sm text-foreground-muted">{T.unlinkedNone}</p>
                ) : (
                  <ul className="flex flex-col gap-2">
                    {ops.unlinked.rows.map((row) => (
                      <UnlinkedRow key={row.westoreOrderId} row={row} orders={ops.linkableOrders} onLinked={reloadOps} />
                    ))}
                  </ul>
                )}
              </>
            )}
          </Section>
        </>
      )}

      {account?.connected && account.valid && overview && (
        <Section title={T.productsTitle} help={T.productsHelp}>
          {overview.westoreProducts.length === 0 && <p className="text-sm text-warning">{T.noWestoreProducts}</p>}

          <ul className="flex flex-col divide-y divide-border">
            {overview.items.map((item) => {
              const d = draft[item.productId] ?? { mode: "none", number: "", weightKg: "", host: "" };
              const mismatch = item.westore?.qty != null && item.westore.qty !== item.stockQty;
              const stale = item.link && !item.westore;
              const hosts = overview.items.filter((other) => other.productId !== item.productId && draft[other.productId]?.mode !== "inside");
              return (
                <li key={item.productId} className="flex flex-col gap-2 py-3">
                  <div className="min-w-0 text-sm">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium wrap-anywhere">{item.name}</span>
                      {!item.isActive && <Badge variant="neutral">{T.inactive}</Badge>}
                    </div>
                    <div className="text-xs text-foreground-muted wrap-anywhere">
                      {T.stockLine(item.sku, item.stockQty)}
                      {item.westore && <span className={cn(mismatch && "text-warning")}>{T.westoreStock(item.westore.qty)}</span>}
                      {stale && item.link && <span className="text-critical">{T.staleLink(item.link.number)}</span>}
                    </div>
                  </div>
                  <div className="grid gap-2 sm:grid-cols-[minmax(0,12rem)_minmax(0,1fr)_7rem] sm:items-end">
                    <div>
                      <label htmlFor={`westore-mode-${item.productId}`} className={LABEL}>
                        {T.mode}
                      </label>
                      <select
                        id={`westore-mode-${item.productId}`}
                        value={d.mode}
                        onChange={(e) => edit(item.productId, { mode: e.target.value as LinkMode })}
                        className={cn(INPUT_SM, "min-h-10 sm:min-h-0")}
                      >
                        {(["product", "inside", "none"] as const).map((mode) => (
                          <option key={mode} value={mode}>
                            {T.modes[mode]}
                          </option>
                        ))}
                      </select>
                    </div>
                    {d.mode === "product" && (
                      <>
                        <div>
                          <label htmlFor={`westore-number-${item.productId}`} className={LABEL}>
                            {T.westoreProduct}
                          </label>
                          <select
                            id={`westore-number-${item.productId}`}
                            value={d.number}
                            onChange={(e) => edit(item.productId, { number: e.target.value })}
                            className={cn(INPUT_SM, "min-h-10 sm:min-h-0")}
                          >
                            <option value="">{T.pickProduct}</option>
                            {stale && item.link && <option value={item.link.number}>{T.missingProduct(item.link.number)}</option>}
                            {overview.westoreProducts.map((p) => (
                              <option key={p.number} value={p.number}>
                                {p.name} · {p.number}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div>
                          <label htmlFor={`westore-weight-${item.productId}`} className={LABEL}>
                            {T.weight}
                          </label>
                          <input
                            id={`westore-weight-${item.productId}`}
                            inputMode="decimal"
                            value={d.weightKg}
                            onChange={(e) => edit(item.productId, { weightKg: e.target.value })}
                            placeholder={T.weightPlaceholder}
                            className={cn(INPUT_SM, "min-h-10 sm:min-h-0")}
                          />
                        </div>
                      </>
                    )}
                    {d.mode === "inside" && (
                      <div className="sm:col-span-2">
                        <label htmlFor={`westore-host-${item.productId}`} className={LABEL}>
                          {T.host}
                        </label>
                        <select
                          id={`westore-host-${item.productId}`}
                          value={d.host}
                          onChange={(e) => edit(item.productId, { host: e.target.value })}
                          className={cn(INPUT_SM, "min-h-10 sm:min-h-0")}
                        >
                          <option value="">{T.pickHost}</option>
                          {hosts.map((host) => (
                            <option key={host.productId} value={host.productId}>
                              {host.name}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>

          <div className="flex flex-wrap items-center gap-3">
            <button type="button" onClick={handleSave} disabled={busy !== null} className={cn(BTN_PRIMARY, "w-full sm:w-fit")}>
              {busy === "save" ? T.saving : T.save}
            </button>
            {saved && <span className="text-sm text-success-text">{T.saved}</span>}
          </div>
          {linkError && <p className="text-sm text-critical wrap-anywhere">{linkError}</p>}

          {unlinkedProducts.length > 0 && (
            <div className="text-sm text-foreground-muted">
              <p>{T.notLinkedList}</p>
              <ul className="mt-1 list-disc pl-5">
                {unlinkedProducts.map((p) => (
                  <li key={p.number} className="wrap-anywhere">
                    {p.name} · {p.number} · {T.inStock(p.qty)}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </Section>
      )}

      {account?.connected && ops && (
        <Section title={T.aliasesTitle} help={T.aliasesHelp}>
          {ops.aliases.length === 0 ? (
            <p className="text-sm text-foreground-muted">{T.aliasesNone}</p>
          ) : (
            <ul className="flex flex-col divide-y divide-border">
              {ops.aliases.map((alias) => (
                <AliasRow key={alias.place} alias={alias} onRemoved={reloadOps} />
              ))}
            </ul>
          )}
        </Section>
      )}
    </div>
  );
}

function Health({ ops, now }: { ops: WestoreOps; now: number }) {
  const { health } = ops;
  const run = health.lastRun;
  const finished = run ? (run.finishedAt ?? run.startedAt) : null;
  // The sync is hourly: two hours without one means a run was missed.
  const stale = run?.status === "success" && finished !== null && now - Date.parse(finished) > 2 * 3_600_000;
  return (
    <Section title={T.syncTitle}>
      <div className="flex flex-col gap-1 text-sm">
        {!run ? (
          <p className="text-foreground-muted">{T.syncNever}</p>
        ) : run.status === "running" ? (
          <p className="text-foreground-muted">{T.syncRunning(kaAgo(run.startedAt, now))}</p>
        ) : run.status === "error" ? (
          <div className="rounded-lg border border-critical/40 bg-critical/10 p-3">
            <p className="font-medium text-critical">{T.syncError(kaAgo(finished, now))}</p>
            {run.errorMessage && <p className="mt-1 wrap-anywhere">{run.errorMessage}</p>}
            {health.lastSuccessAt && <p className="mt-1 text-xs text-foreground-muted">{T.lastSuccess(kaAgo(health.lastSuccessAt, now))}</p>}
          </div>
        ) : run.status === "success" ? (
          <p className={stale ? "text-warning" : "text-success-text"}>
            {T.syncOk(kaAgo(finished, now))}
            {run.recordsSynced > 0 && <span className="text-foreground-muted"> · {T.syncChanged(run.recordsSynced)}</span>}
          </p>
        ) : (
          <p className="text-foreground-muted">{T.syncOther(kaAgo(finished, now))}</p>
        )}
        {stale && <p className="text-warning">{T.syncStale}</p>}
        {!health.syncScheduled && <p className="text-xs text-foreground-muted">{T.syncOff}</p>}
        <p className="text-xs text-foreground-muted">{health.cabinetEnabled ? T.cabinetOn : T.cabinetOff}</p>
        {ops.problems.length > 0 && <p className="text-xs text-warning wrap-anywhere">{T.problems(ops.problems.join(", "))}</p>}
      </div>
    </Section>
  );
}

/** One of the owner's kill switches. Off is one tap (it stops automation); on takes two. */
function SwitchRow({
  name,
  title,
  help,
  state,
  onChanged,
}: {
  name: "sendEnabled" | "syncApply" | "setupVideo";
  title: string;
  help: string;
  state: WestoreToggleView;
  onChanged: () => Promise<void>;
}) {
  const tap = useTwoTap();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function flip() {
    const enable = !state.enabled;
    if (enable && !tap.armed) {
      tap.arm();
      return;
    }
    tap.disarm();
    setBusy(true);
    setError(null);
    const reply = await sendJson("/api/settings/westore/toggles", "PUT", { name, enabled: enable });
    if (reply.ok) await onChanged();
    else setError(errorOf(reply, T.switchFailed));
    setBusy(false);
  }

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border p-3 sm:flex-row sm:items-start sm:justify-between">
      <div className="min-w-0 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{title}</span>
          <Badge variant={state.enabled ? "success" : "neutral"}>{state.enabled ? T.on : T.off}</Badge>
        </div>
        <p className="mt-1 text-xs text-foreground-muted">{help}</p>
        {state.changedAt && (
          <p className="mt-1 text-xs text-foreground-muted">{T.changedBy(actorKa(state.changedBy ?? "—"), kaDateTime(state.changedAt))}</p>
        )}
        {error && <p className="mt-1 text-xs text-critical wrap-anywhere">{error}</p>}
      </div>
      <button
        type="button"
        onClick={flip}
        onBlur={tap.disarm}
        disabled={busy}
        className={cn(state.enabled ? BTN_DANGER : BTN_PRIMARY, "w-full shrink-0 sm:w-auto", tap.armed && "ring-2 ring-accent/50")}
      >
        {busy ? "…" : state.enabled ? T.turnOff : tap.armed ? T.confirmOn : T.turnOn}
      </button>
    </div>
  );
}

/** Who got the setup video, who is waiting for the customer to write, and who can't get it. */
function SetupVideos({ view }: { view: NonNullable<WestoreOps["setupVideo"]> }) {
  return (
    <Section title={T.videosTitle}>
      {!view.fileReady && <p className="text-sm text-warning">{T.videoFileMissing}</p>}
      {view.rows.length === 0 ? (
        <p className="text-sm text-foreground-muted">{T.videosNone}</p>
      ) : (
        <ul className="flex flex-col divide-y divide-border">
          {view.rows.map((row) => {
            const tone = row.state === "sent" ? "text-success-text" : row.state === "waiting" || row.state === "sending" ? "text-warning" : "text-critical";
            return (
              <li key={row.orderId}>
                <Link href={`/orders/${row.orderId}`} className="flex min-h-12 flex-col justify-center gap-0.5 py-2 text-sm hover:underline">
                  <span className="font-medium wrap-anywhere">
                    {T.orderRef(row.orderNumber)} · <span className={tone}>{SETUP_VIDEO_STATE_KA[row.state] ?? row.state}</span>
                  </span>
                  <span className="text-xs text-foreground-muted wrap-anywhere">
                    {SETUP_VIDEO_TRIGGER_KA[row.trigger] ?? row.trigger} · {T.videoDelivered(kaDateTime(row.deliveredAt))}
                    {row.reason ? ` · ${SETUP_VIDEO_REASON_KA[row.reason] ?? row.reason}` : ""}
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}

/** A cabinet order no TNLU order claims: link it to the suggested order, or to one the owner picks. */
function UnlinkedRow({
  row,
  orders,
  onLinked,
}: {
  row: NonNullable<WestoreOps["unlinked"]>["rows"][number];
  orders: WestoreOps["linkableOrders"];
  onLinked: () => Promise<void>;
}) {
  const id = useId();
  const tap = useTwoTap();
  const [picked, setPicked] = useState(row.suggestion?.orderId ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const target = orders.find((o) => o.orderId === picked) ?? null;

  async function link() {
    if (!target || busy) return;
    if (!tap.armed) {
      tap.arm();
      return;
    }
    tap.disarm();
    setBusy(true);
    setError(null);
    const reply = await sendJson(`/api/sales/orders/${target.orderId}/westore/link`, "POST", { action: "link", westoreOrderId: row.westoreOrderId });
    if (reply.ok && reply.body.ok) await onLinked();
    else setError(errorOf(reply, T.linkFailed));
    setBusy(false);
  }

  return (
    <li className="flex flex-col gap-2 rounded-lg border border-border p-3 text-sm">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <a
          href={cabinetOrderHref(row.westoreOrderId)}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex min-h-10 items-center font-medium text-accent hover:underline sm:min-h-0"
        >
          Westore #{row.westoreOrderId}
        </a>
        {row.statusLabel && <Badge variant="neutral">{row.statusLabel}</Badge>}
        <span className="text-xs text-foreground-muted">{kaDateTime(row.createdAt)}</span>
      </div>
      <p className="wrap-anywhere">
        {[row.recipient, row.phone, row.cityName, row.codGel != null ? gelKa(row.codGel) : null].filter(Boolean).join(" · ")}
      </p>
      {row.suggestion && <p className="text-xs text-success-text">{T.suggested(row.suggestion.orderNumber)}</p>}
      {orders.length === 0 ? (
        <p className="text-xs text-foreground-muted">{T.noLinkable}</p>
      ) : (
        <div className="flex flex-col gap-2 sm:flex-row">
          <label htmlFor={`${id}-order`} className="sr-only">
            {T.pickOrder}
          </label>
          <select
            id={`${id}-order`}
            value={picked}
            onChange={(e) => {
              tap.disarm();
              setPicked(e.target.value);
            }}
            className={cn(INPUT_SM, "min-h-10 sm:min-h-0 sm:max-w-xs")}
          >
            <option value="">{T.pickOrder}</option>
            {orders.map((o) => (
              <option key={o.orderId} value={o.orderId}>
                {T.orderOption(o.orderNumber, o.customerName, gelKa(o.totalGel))}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={link}
            onBlur={tap.disarm}
            disabled={!target || busy}
            className={cn(BTN_SECONDARY, "w-full shrink-0 sm:w-auto", tap.armed && "border-accent text-accent")}
          >
            {busy ? "…" : tap.armed ? T.linkConfirm : target ? T.linkTo(target.orderNumber) : T.link}
          </button>
        </div>
      )}
      {error && <p className="text-xs text-critical wrap-anywhere">{error}</p>}
    </li>
  );
}

function AliasRow({ alias, onRemoved }: { alias: WestoreOps["aliases"][number]; onRemoved: () => Promise<void> }) {
  const tap = useTwoTap();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function remove() {
    if (busy) return;
    if (!tap.armed) {
      tap.arm();
      return;
    }
    tap.disarm();
    setBusy(true);
    setError(null);
    const reply = await sendJson("/api/settings/westore/aliases", "DELETE", { place: alias.place });
    if (reply.ok) await onRemoved();
    else setError(errorOf(reply, T.removeFailed));
    setBusy(false);
  }

  return (
    <li className="flex flex-col gap-1 py-2 text-sm sm:flex-row sm:items-center sm:justify-between sm:gap-3">
      <div className="min-w-0">
        <p className="wrap-anywhere">
          „{alias.place}“ → <span className="font-medium">{T.aliasCity(alias.cityName, alias.cityId)}</span>
          {alias.approximate && (
            <Badge variant="neutral" className="ml-2">
              {T.approximate}
            </Badge>
          )}
        </p>
        {alias.addedAt && <p className="text-xs text-foreground-muted">{kaDateTime(alias.addedAt)}</p>}
        {error && <p className="text-xs text-critical wrap-anywhere">{error}</p>}
      </div>
      <button
        type="button"
        onClick={remove}
        onBlur={tap.disarm}
        disabled={busy}
        className={cn(BTN_DANGER, "w-full shrink-0 sm:w-auto", tap.armed && "border-critical bg-critical/10")}
      >
        {busy ? "…" : tap.armed ? T.removeConfirm : T.remove}
      </button>
    </li>
  );
}
