"use client";

import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { BTN_DANGER, BTN_PRIMARY, BTN_SECONDARY, INPUT, LABEL } from "@/components/ui/styles";

type Status =
  | { connected: false }
  | {
      connected: true;
      pageName: string;
      connectedAt: string;
      connectedBy: string | null;
      expiresAt: string | null;
      dataAccessExpiresAt: string | null;
      scopes: string[];
      valid: boolean;
      problem: string | null;
    };

function formatDate(iso: string): string {
  return new Date(iso).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
}

export function MessengerLoginForm() {
  const [status, setStatus] = useState<Status | null>(null);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState<"connect" | "probe" | "disconnect" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [probe, setProbe] = useState<{ passed: boolean; detail: string } | null>(null);

  useEffect(() => {
    fetch("/api/settings/messenger-login")
      .then((res) => res.json())
      .then(setStatus)
      .catch(() => setError("Couldn't load the connection status."));
  }, []);

  async function handleConnect() {
    setBusy("connect");
    setError(null);
    setProbe(null);
    try {
      const res = await fetch("/api/settings/messenger-login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userToken: token }),
      });
      const json = await res.json();
      if (!res.ok) {
        setError(json.error ?? "Connect failed.");
        return;
      }
      setStatus(json);
      setToken("");
    } finally {
      setBusy(null);
    }
  }

  async function handleProbe() {
    setBusy("probe");
    try {
      const res = await fetch("/api/settings/messenger-login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "probe" }),
      });
      setProbe(await res.json());
    } finally {
      setBusy(null);
    }
  }

  async function handleDisconnect() {
    setBusy("disconnect");
    try {
      const res = await fetch("/api/settings/messenger-login", { method: "DELETE" });
      setStatus(await res.json());
      setProbe(null);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-foreground-muted">
        The bot answers customers&apos; DMs through your own Facebook login — Meta lets that reach
        every customer, while the business login is refused for anyone who isn&apos;t an admin or
        tester. Reconnect here if you change your Facebook password or log out of all sessions.
      </p>

      {status === null ? (
        <p className="text-sm text-foreground-muted">Loading…</p>
      ) : status.connected ? (
        <div className="flex flex-col gap-2">
          <Badge variant={status.valid ? "success" : "critical"} className="self-start">
            {status.valid ? "Connected" : "Connection broken — reconnect"}
          </Badge>
          <ul className="text-sm text-foreground-muted">
            <li>
              Page: <span className="text-foreground">{status.pageName}</span>
              {status.connectedBy && <> · via {status.connectedBy}</>}
            </li>
            <li>Connected {formatDate(status.connectedAt)}</li>
            <li>Token expires: {status.expiresAt ? formatDate(status.expiresAt) : "never"}</li>
            {status.dataAccessExpiresAt && (
              <li>Meta data access renews by {formatDate(status.dataAccessExpiresAt)} (reconnect before then)</li>
            )}
          </ul>
          {status.problem && <p className="text-sm text-critical wrap-anywhere">{status.problem}</p>}
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={handleProbe} disabled={busy !== null} className={BTN_SECONDARY}>
              {busy === "probe" ? "Checking…" : "Check customers can be reached"}
            </button>
            <button type="button" onClick={handleDisconnect} disabled={busy !== null} className={BTN_DANGER}>
              {busy === "disconnect" ? "Disconnecting…" : "Disconnect"}
            </button>
          </div>
          {probe && (
            <p className={cn("text-sm wrap-anywhere", probe.passed ? "text-success" : "text-critical")}>
              {probe.passed ? "✓ " : "✗ "}
              {probe.detail}
            </p>
          )}
        </div>
      ) : (
        <Badge variant="warning" className="self-start">
          Not connected — only admins and testers get bot replies
        </Badge>
      )}

      <div className="flex flex-col gap-2">
        <label htmlFor="messenger-user-token" className={LABEL}>
          {status?.connected ? "Reconnect: " : ""}User token from Graph API Explorer (app TNLU Assistant, “User Token”)
        </label>
        <input
          id="messenger-user-token"
          type="password"
          autoComplete="off"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          placeholder="EAA…"
          className={INPUT}
        />
        <button
          type="button"
          onClick={handleConnect}
          disabled={busy !== null || token.trim().length === 0}
          className={cn(BTN_PRIMARY, "w-fit")}
        >
          {busy === "connect" ? "Connecting…" : "Connect"}
        </button>
        {error && <p className="text-sm text-critical wrap-anywhere">{error}</p>}
      </div>
    </div>
  );
}
