"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { cn } from "@/lib/utils";
import { Icon } from "@/components/ui/icon";

export function LogoutButton({ className }: { className?: string }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);

  async function handleLogout() {
    setPending(true);
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } catch {
      setPending(false);
      return;
    }
    router.push("/login");
    router.refresh();
  }

  return (
    <button
      type="button"
      onClick={handleLogout}
      disabled={pending}
      className={cn(
        // A full-size row on phones (drawer footer); plain text in the desktop header, as before.
        "inline-flex min-h-11 items-center gap-2 rounded-md px-3 text-sm font-medium text-foreground-muted hover:text-foreground active:bg-border/40 disabled:opacity-60 lg:min-h-0 lg:px-0 lg:font-normal",
        className,
      )}
    >
      <Icon name="logOut" className="lg:hidden" />
      {pending ? "Signing out…" : "Sign out"}
    </button>
  );
}
