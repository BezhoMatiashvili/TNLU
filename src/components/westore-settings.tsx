"use client";

import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { BTN_DANGER, BTN_PRIMARY, INPUT, INPUT_SM, LABEL } from "@/components/ui/styles";
import type { WestoreOverview } from "@/lib/westore/catalog";

type Draft = Record<string, { number: string; weightKg: string }>;

function draftFrom(overview: WestoreOverview): Draft {
  return Object.fromEntries(
    overview.items.map((item) => [
      item.productId,
      { number: item.link?.number ?? "", weightKg: item.link?.weightKg == null ? "" : String(item.link.weightKg) },
    ]),
  );
}

function formatDate(iso: string): string {
  return new Date(iso).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
}

export function WestoreSettings() {
  const [overview, setOverview] = useState<WestoreOverview | null>(null);
  const [draft, setDraft] = useState<Draft>({});
  const [idnumber, setIdnumber] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState<"connect" | "disconnect" | "save" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  function show(next: WestoreOverview) {
    setOverview(next);
    setDraft(draftFrom(next));
  }

  useEffect(() => {
    fetch("/api/settings/westore")
      .then((res) => res.json())
      .then(show)
      .catch(() => setError("Couldn't load the Westore status."));
  }, []);

  async function handleConnect() {
    setBusy("connect");
    setError(null);
    try {
      const res = await fetch("/api/settings/westore", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idnumber, password }),
      });
      const json = await res.json();
      if (!res.ok) {
        setError(json.error ?? "Connect failed.");
        return;
      }
      show(json);
      setPassword("");
    } catch {
      setError("Connect failed — check your connection and try again.");
    } finally {
      setBusy(null);
    }
  }

  async function handleDisconnect() {
    setBusy("disconnect");
    setError(null);
    try {
      const res = await fetch("/api/settings/westore", { method: "DELETE" });
      show(await res.json());
    } finally {
      setBusy(null);
    }
  }

  async function handleSave() {
    setBusy("save");
    setLinkError(null);
    setSaved(false);
    try {
      const res = await fetch("/api/settings/westore/products", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          links: Object.entries(draft).map(([productId, d]) => ({
            productId,
            number: d.number || null,
            weightKg: d.weightKg.trim() === "" ? null : d.weightKg,
          })),
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        setLinkError(json.error ?? "Saving failed.");
        return;
      }
      show(json);
      setSaved(true);
    } catch {
      setLinkError("Saving failed — check your connection and try again.");
    } finally {
      setBusy(null);
    }
  }

  function edit(productId: string, field: "number" | "weightKg", value: string) {
    setSaved(false);
    setDraft((d) => ({ ...d, [productId]: { ...d[productId], [field]: value } }));
  }

  const account = overview?.account;
  const unlinked = overview?.westoreProducts.filter((p) => !p.linkedProductId) ?? [];

  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-foreground-muted">
        Westore stores the cameras, delivers them and collects the cash. Connect the Westore cabinet
        login so the app can read Westore&apos;s products and stock — the first step towards sending
        delivery orders to Westore automatically. Nothing is sent to Westore yet.
      </p>

      {overview && (
        <p className={cn("text-sm wrap-anywhere", overview.reference.reachable ? "text-foreground-muted" : "text-critical")}>
          {overview.reference.reachable ? (
            <>
              ✓ Westore API reachable — {overview.reference.cityCount} cities, shipping types:{" "}
              {overview.reference.shippingTypes.map((t) => `${t.name} (${t.id})`).join(", ")}
            </>
          ) : (
            <>✗ Westore API unreachable: {overview.reference.problem}</>
          )}
        </p>
      )}

      {account == null ? (
        <p className="text-sm text-foreground-muted">Loading…</p>
      ) : account.connected ? (
        <div className="flex flex-col gap-2">
          <Badge variant={account.valid ? "success" : "critical"} className="self-start">
            {account.valid ? "Connected" : "Can't read Westore — check the login"}
          </Badge>
          <ul className="text-sm text-foreground-muted">
            <li>
              ID number: <span className="text-foreground">{account.idnumber}</span> · Westore company ID{" "}
              <span className="text-foreground">{account.westoreId}</span>
            </li>
            <li>Connected {formatDate(account.connectedAt)}</li>
          </ul>
          {account.problem && <p className="text-sm text-critical wrap-anywhere">{account.problem}</p>}
          <button
            type="button"
            onClick={handleDisconnect}
            disabled={busy !== null}
            className={cn(BTN_DANGER, "w-fit")}
          >
            {busy === "disconnect" ? "Disconnecting…" : "Disconnect"}
          </button>
        </div>
      ) : (
        <Badge variant="warning" className="self-start">
          Not connected
        </Badge>
      )}

      <div className="grid gap-2 sm:grid-cols-2">
        <div>
          <label htmlFor="westore-idnumber" className={LABEL}>
            {account?.connected ? "Reconnect: " : ""}ID number (Westore cabinet login)
          </label>
          <input
            id="westore-idnumber"
            inputMode="numeric"
            autoComplete="off"
            value={idnumber}
            onChange={(e) => setIdnumber(e.target.value)}
            className={INPUT}
          />
        </div>
        <div>
          <label htmlFor="westore-password" className={LABEL}>
            Password
          </label>
          <input
            id="westore-password"
            type="password"
            autoComplete="new-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className={INPUT}
          />
        </div>
        <button
          type="button"
          onClick={handleConnect}
          disabled={busy !== null || !idnumber.trim() || !password}
          className={cn(BTN_PRIMARY, "w-fit")}
        >
          {busy === "connect" ? "Connecting…" : "Connect"}
        </button>
        {error && <p className="text-sm text-critical wrap-anywhere sm:col-span-2">{error}</p>}
      </div>

      {account?.connected && account.valid && overview && (
        <div className="flex flex-col gap-3 border-t border-border pt-4">
          <div>
            <h3 className="text-sm font-medium">Products</h3>
            <p className="text-sm text-foreground-muted">
              Pick the Westore product each item ships as, and its packed weight. The two stock counts
              are shown only for checking: TNLU counts a unit as gone when the customer commits,
              Westore when it ships, so they differ by the orders not yet sent.
            </p>
          </div>

          {overview.westoreProducts.length === 0 && (
            <p className="text-sm text-warning">Westore lists no products for this account yet.</p>
          )}

          <ul className="flex flex-col divide-y divide-border">
            {overview.items.map((item) => {
              const d = draft[item.productId] ?? { number: "", weightKg: "" };
              const mismatch = item.westore?.qty != null && item.westore.qty !== item.stockQty;
              const stale = item.link && !item.westore;
              return (
                <li
                  key={item.productId}
                  className="grid gap-2 py-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,16rem)_6rem] sm:items-end"
                >
                  <div className="min-w-0 text-sm">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{item.name}</span>
                      {!item.isActive && <Badge variant="neutral">inactive</Badge>}
                    </div>
                    <div className="text-xs text-foreground-muted">
                      {item.sku} · TNLU stock {item.stockQty}
                      {item.westore && (
                        <span className={cn(mismatch && "text-warning")}>
                          {" "}
                          · Westore {item.westore.qty ?? "no count"}
                        </span>
                      )}
                      {stale && <span className="text-critical"> · Westore no longer lists {item.link?.number}</span>}
                    </div>
                  </div>
                  <div>
                    <label htmlFor={`westore-number-${item.productId}`} className={LABEL}>
                      Westore product
                    </label>
                    <select
                      id={`westore-number-${item.productId}`}
                      value={d.number}
                      onChange={(e) => edit(item.productId, "number", e.target.value)}
                      className={INPUT_SM}
                    >
                      <option value="">— not linked —</option>
                      {stale && item.link && <option value={item.link.number}>{item.link.number} (missing)</option>}
                      {overview.westoreProducts.map((p) => (
                        <option key={p.number} value={p.number}>
                          {p.name} · {p.number}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label htmlFor={`westore-weight-${item.productId}`} className={LABEL}>
                      Weight, kg
                    </label>
                    <input
                      id={`westore-weight-${item.productId}`}
                      inputMode="decimal"
                      value={d.weightKg}
                      onChange={(e) => edit(item.productId, "weightKg", e.target.value)}
                      placeholder="e.g. 1.2"
                      className={INPUT_SM}
                    />
                  </div>
                </li>
              );
            })}
          </ul>

          <div className="flex flex-wrap items-center gap-3">
            <button type="button" onClick={handleSave} disabled={busy !== null} className={BTN_PRIMARY}>
              {busy === "save" ? "Saving…" : "Save links"}
            </button>
            {saved && <span className="text-sm text-success">Saved.</span>}
          </div>
          {linkError && <p className="text-sm text-critical wrap-anywhere">{linkError}</p>}

          {unlinked.length > 0 && (
            <div className="text-sm text-foreground-muted">
              <p>Not linked to any TNLU item:</p>
              <ul className="mt-1 list-disc pl-5">
                {unlinked.map((p) => (
                  <li key={p.number} className="wrap-anywhere">
                    {p.name} · {p.number} · {p.qty ?? "no count"} in stock
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
