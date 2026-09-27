import { Suspense, type ReactNode } from "react";
import { SidebarNav } from "@/components/sidebar-nav";
import { LogoutButton } from "@/components/logout-button";
import { SyncStatusBadge } from "@/components/sync-status-badge";
import { DashboardShell } from "@/components/dashboard-shell";

// Every page under this layout reads live DB state (sync status, leads, campaigns,
// conversations) — never let Next bake in a build-time-static snapshot of an empty DB.
export const dynamic = "force-dynamic";

export default function DashboardLayout({ children }: { children: ReactNode }) {
  return (
    <DashboardShell
      sidebar={
        <>
          <div className="mb-6 px-1">
            <p className="text-sm font-semibold">TNLU Security</p>
            <p className="text-xs text-foreground-muted">Control panel</p>
          </div>
          <SidebarNav />
        </>
      }
      headerActions={
        <>
          <Suspense fallback={null}>
            <SyncStatusBadge />
          </Suspense>
          {/* On phones Sign out lives in the drawer footer instead, leaving the header to the brand. */}
          <LogoutButton className="hidden lg:inline-flex" />
        </>
      }
      drawerFooter={<LogoutButton className="w-full" />}
    >
      {children}
    </DashboardShell>
  );
}
