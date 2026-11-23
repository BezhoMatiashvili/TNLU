"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";
import { Icon, type IconName } from "@/components/ui/icon";

const LINKS: { href: string; label: string; icon: IconName }[] = [
  { href: "/", label: "Overview", icon: "home" },
  { href: "/campaigns", label: "Campaigns", icon: "megaphone" },
  { href: "/leads", label: "Leads", icon: "users" },
  { href: "/conversations", label: "Conversations", icon: "message" },
  { href: "/lessons", label: "Bot lessons", icon: "checkCircle" },
  { href: "/orders", label: "Orders", icon: "package" },
  { href: "/purchasing", label: "Purchasing", icon: "cart" },
  { href: "/suppliers", label: "Suppliers", icon: "truck" },
  { href: "/inventory", label: "Inventory", icon: "box" },
  { href: "/offers", label: "Offers", icon: "gift" },
  { href: "/competitors", label: "Competitors", icon: "radar" },
  { href: "/competitors/advisor", label: "Ad advisor", icon: "sparkles" },
  { href: "/settings", label: "Settings", icon: "settings" },
];

/** Shared with the phone tab bar in DashboardShell, so both highlight the same section. */
export function isNavLinkActive(pathname: string, href: string) {
  return href === "/" ? pathname === "/" : pathname.startsWith(href);
}

export function SidebarNav() {
  const pathname = usePathname();
  // Nested sections (/competitors and /competitors/advisor) both match by prefix: only the most
  // specific one is highlighted.
  const activeHref = LINKS.filter((link) => isNavLinkActive(pathname, link.href)).sort((a, b) => b.href.length - a.href.length)[0]?.href;

  return (
    <nav className="flex flex-col gap-1">
      {LINKS.map((link) => {
        const active = link.href === activeHref;
        return (
          <Link
            key={link.href}
            href={link.href}
            aria-current={active ? "page" : undefined}
            className={cn(
              "flex items-center gap-2 rounded-md border-l-2 px-3 py-2.5 text-sm font-medium lg:py-2",
              active
                ? "border-accent bg-accent/10 text-accent"
                : "border-transparent text-foreground-muted hover:bg-border/40 hover:text-foreground",
            )}
          >
            <Icon name={link.icon} />
            {link.label}
          </Link>
        );
      })}
    </nav>
  );
}
