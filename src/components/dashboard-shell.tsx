"use client";

import { useState, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";
import { Icon } from "@/components/ui/icon";

export function DashboardShell({
  sidebar,
  headerActions,
  children,
}: {
  sidebar: ReactNode;
  headerActions: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const pathname = usePathname();
  const [prevPathname, setPrevPathname] = useState(pathname);

  // Navigating to a new page should close the drawer, otherwise it stays open
  // over the newly loaded content on mobile. Adjusted during render (rather
  // than an effect) per React's guidance on resetting state from a prop change.
  if (pathname !== prevPathname) {
    setPrevPathname(pathname);
    setOpen(false);
  }

  return (
    <div className="flex min-h-screen">
      {open && (
        <button
          type="button"
          aria-label="Close menu"
          onClick={() => setOpen(false)}
          className="fixed inset-0 z-30 bg-black/50 md:hidden"
        />
      )}
      <aside
        className={cn(
          "fixed inset-y-0 left-0 z-40 w-64 shrink-0 -translate-x-full border-r border-border bg-surface p-4 transition-transform duration-200 ease-in-out md:static md:z-auto md:w-56 md:translate-x-0",
          open && "translate-x-0",
        )}
      >
        {sidebar}
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-center gap-2 border-b border-border bg-surface px-4 py-3 md:px-6">
          <button
            type="button"
            aria-label="Open menu"
            onClick={() => setOpen(true)}
            className="rounded-md p-2 text-foreground-muted hover:bg-border/40 md:hidden"
          >
            <Icon name="menu" />
          </button>
          <div className="flex flex-1 items-center justify-between">{headerActions}</div>
        </header>
        <main className="flex-1 bg-background p-4 md:p-6">{children}</main>
      </div>
    </div>
  );
}
