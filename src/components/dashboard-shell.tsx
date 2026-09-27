"use client";

import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";
import { Icon, type IconName } from "@/components/ui/icon";
import { isNavLinkActive } from "@/components/sidebar-nav";

// The sections a phone gets one thumb-tap away in the bottom tab bar. Everything else lives
// behind "More", which opens the same drawer as the ☰ button.
const TABS: { href: string; label: string; icon: IconName }[] = [
  { href: "/", label: "Home", icon: "home" },
  { href: "/orders", label: "Orders", icon: "package" },
  { href: "/conversations", label: "Chats", icon: "message" },
  { href: "/inventory", label: "Stock", icon: "box" },
];

const TAB_CLASS =
  "flex h-full w-full flex-col items-center justify-center gap-0.5 text-[11px] font-medium active:bg-border/40";

function TabIcon({ name, active }: { name: IconName; active: boolean }) {
  return (
    <span
      className={cn(
        "flex h-7 w-12 items-center justify-center rounded-full transition-colors",
        active && "bg-accent/15",
      )}
    >
      <Icon name={name} className="size-5" />
    </span>
  );
}

export function DashboardShell({
  sidebar,
  headerActions,
  drawerFooter,
  children,
}: {
  sidebar: ReactNode;
  headerActions: ReactNode;
  /** Shown at the bottom of the drawer on phones only. */
  drawerFooter?: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const pathname = usePathname();
  const [prevPathname, setPrevPathname] = useState(pathname);
  const openerRef = useRef<HTMLElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  // Set by an explicit dismissal (✕, overlay, Esc) so focus goes back to whichever control opened
  // the drawer (☰ or More). A drawer link navigating away leaves focus to the new page instead.
  const restoreFocusRef = useRef(false);

  // Navigating to a new page should close the drawer, otherwise it stays open
  // over the newly loaded content on mobile. Adjusted during render (rather
  // than an effect) per React's guidance on resetting state from a prop change.
  if (pathname !== prevPathname) {
    setPrevPathname(pathname);
    setOpen(false);
  }

  function openDrawer(event: MouseEvent<HTMLElement>) {
    openerRef.current = event.currentTarget;
    setOpen(true);
  }

  function closeDrawer() {
    restoreFocusRef.current = true;
    setOpen(false);
  }

  // While the drawer is open: the page behind it can't scroll, Esc closes it, and focus starts
  // on its close button (the rest of the page is `inert` meanwhile, see below).
  useEffect(() => {
    if (!open) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeButtonRef.current?.focus();
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      restoreFocusRef.current = true;
      setOpen(false);
    }
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", onKeyDown);
      // Cleanup runs once the close has been committed — i.e. after `inert` is gone from the
      // page, which a focus() straight after setOpen(false) would still hit.
      if (restoreFocusRef.current) {
        restoreFocusRef.current = false;
        openerRef.current?.focus();
      }
    };
  }, [open]);

  // The drawer only exists below lg. If the viewport grows past that while it's open (rotating a
  // tablet), close it — otherwise the page would stay inert beside a static sidebar.
  useEffect(() => {
    const desktop = window.matchMedia("(min-width: 1024px)");
    function onChange() {
      if (desktop.matches) setOpen(false);
    }
    desktop.addEventListener("change", onChange);
    return () => desktop.removeEventListener("change", onChange);
  }, []);

  const moreActive = !TABS.some((tab) => isNavLinkActive(pathname, tab.href));

  return (
    <div className="flex min-h-dvh">
      {open && (
        <button
          type="button"
          aria-label="Close menu"
          tabIndex={-1}
          onClick={closeDrawer}
          className="fixed inset-0 z-40 bg-black/50 lg:hidden"
        />
      )}
      <aside
        id="app-sidebar"
        aria-label="Main menu"
        // Any link tap closes the drawer, including the page you're already on (no pathname change).
        onClick={(event) => {
          if ((event.target as Element).closest("a")) setOpen(false);
        }}
        className={cn(
          "fixed inset-y-0 left-0 z-50 flex w-72 max-w-[85vw] shrink-0 flex-col overflow-y-auto overscroll-contain border-r border-border bg-surface p-4 duration-200 ease-in-out motion-reduce:transition-none",
          "lg:visible lg:static lg:z-auto lg:w-56 lg:max-w-none lg:translate-x-0",
          // `invisible` (not just off-screen) so a closed drawer's links leave the tab order. Only
          // the closing transition includes visibility: it keeps the drawer visible while it
          // slides out, whereas on open it must be visible at once so its ✕ can take focus.
          open
            ? "visible translate-x-0 transition-[translate]"
            : "invisible -translate-x-full transition-[translate,visibility]",
        )}
      >
        <button
          ref={closeButtonRef}
          type="button"
          aria-label="Close menu"
          onClick={closeDrawer}
          className="absolute top-2 right-2 rounded-md p-2.5 text-foreground-muted active:bg-border/40 lg:hidden"
        >
          <Icon name="close" className="size-5" />
        </button>
        {sidebar}
        {drawerFooter && (
          <div className="mt-auto border-t border-border pt-3 lg:hidden">{drawerFooter}</div>
        )}
      </aside>
      <div className="flex min-w-0 flex-1 flex-col" inert={open}>
        <header className="sticky top-0 z-20 flex h-14 items-center gap-2 border-b border-border bg-surface px-4 md:px-6 lg:static lg:h-auto lg:py-3">
          <button
            type="button"
            aria-label="Open menu"
            aria-expanded={open}
            aria-controls="app-sidebar"
            onClick={openDrawer}
            className="-ml-2 rounded-md p-2.5 text-foreground-muted active:bg-border/40 lg:hidden"
          >
            <Icon name="menu" className="size-5" />
          </button>
          <span className="text-sm font-semibold lg:hidden">TNLU Security</span>
          <div className="flex min-w-0 flex-1 items-center justify-end gap-3 lg:justify-between">
            {headerActions}
          </div>
        </header>
        {/* pb-24 keeps the end of every page clear of the tab bar, which phones and portrait
            tablets get below lg (a sidebar at 768px would leave tables ~450px to work with). */}
        <main className="flex-1 bg-background p-4 pb-24 md:px-6 md:pt-6 lg:p-6">{children}</main>
        <nav
          aria-label="Sections"
          className="fixed inset-x-0 bottom-0 z-30 border-t border-border bg-surface pb-[env(safe-area-inset-bottom)] lg:hidden"
        >
          <ul className="grid h-16 grid-cols-5">
            {TABS.map((tab) => {
              const active = isNavLinkActive(pathname, tab.href);
              return (
                <li key={tab.href}>
                  <Link
                    href={tab.href}
                    aria-current={active ? "page" : undefined}
                    className={cn(TAB_CLASS, active ? "text-accent" : "text-foreground-muted")}
                  >
                    <TabIcon name={tab.icon} active={active} />
                    {tab.label}
                  </Link>
                </li>
              );
            })}
            <li>
              <button
                type="button"
                aria-expanded={open}
                aria-controls="app-sidebar"
                onClick={openDrawer}
                className={cn(TAB_CLASS, moreActive ? "text-accent" : "text-foreground-muted")}
              >
                <TabIcon name="more" active={moreActive} />
                More
              </button>
            </li>
          </ul>
        </nav>
      </div>
    </div>
  );
}
