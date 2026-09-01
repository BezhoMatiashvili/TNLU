import { Suspense, type ReactNode } from "react";
import { SidebarNav } from "@/components/sidebar-nav";
import { LogoutButton } from "@/components/logout-button";
import { SyncStatusBadge } from "@/components/sync-status-badge";

// Every page under this layout reads live DB state (sync status, leads, campaigns,
// conversations) — never let Next bake in a build-time-static snapshot of an empty DB.
export const dynamic = "force-dynamic";

export default function DashboardLayout({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-screen">
      <aside className="w-56 shrink-0 border-r border-border bg-surface p-4">
        <div className="mb-6 px-1">
          <p className="text-sm font-semibold">TNLU Security</p>
          <p className="text-xs text-foreground-muted">Control panel</p>
        </div>
        <SidebarNav />
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-center justify-between border-b border-border bg-surface px-6 py-3">
          <Suspense fallback={null}>
            <SyncStatusBadge />
          </Suspense>
          <LogoutButton />
        </header>
        <main className="flex-1 bg-background p-6">{children}</main>
      </div>
    </div>
  );
}
