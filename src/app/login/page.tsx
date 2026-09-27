"use client";

import { Suspense, useId, useState, type FormEvent } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { cn } from "@/lib/utils";
import { BTN_PRIMARY, INPUT, LABEL } from "@/components/ui/styles";

export default function LoginPage() {
  return (
    <Suspense fallback={null}>
      <LoginForm />
    </Suspense>
  );
}

function LoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const formId = useId();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        setError(body.error ?? "Login failed.");
        return;
      }
      router.push(searchParams.get("next") ?? "/");
      router.refresh();
    } finally {
      setLoading(false);
    }
  }

  return (
    // dvh, not vh: 100vh is taller than the visible area under a phone browser's toolbars, which
    // pushed the centred card low.
    <div className="flex min-h-dvh items-center justify-center bg-background px-4 py-8">
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-sm rounded-xl border border-border bg-surface p-6 shadow-sm"
      >
        <h1 className="mb-1 text-lg font-semibold">TNLU Security</h1>
        <p className="mb-6 text-sm text-foreground-muted">Control panel sign in</p>

        <label htmlFor={`${formId}-username`} className={LABEL}>
          Username
        </label>
        {/* The server compares the username exactly: an iOS auto-capitalised first letter fails
            every time, and each failure spends one of the 5 attempts allowed per 15 minutes. */}
        <input
          id={`${formId}-username`}
          name="username"
          className={cn(INPUT, "mb-4")}
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          autoComplete="username"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          required
        />

        <label htmlFor={`${formId}-password`} className={LABEL}>
          Password
        </label>
        <input
          id={`${formId}-password`}
          name="password"
          type="password"
          className={cn(INPUT, "mb-4")}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoComplete="current-password"
          required
        />

        {error && <p className="mb-4 text-sm text-critical">{error}</p>}

        <button
          type="submit"
          disabled={loading}
          className={cn(BTN_PRIMARY, "w-full min-h-11 py-2")}
        >
          {loading ? "Signing in…" : "Sign in"}
        </button>
      </form>
    </div>
  );
}
