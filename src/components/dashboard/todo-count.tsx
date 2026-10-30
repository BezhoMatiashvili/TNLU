import { NavCountBadge } from "@/components/dashboard/section-nav";
import { loadAttention, todoBadgeCount, type AttentionItem } from "@/lib/dashboard/attention";
import { HOME_LABELS } from "@/lib/dashboard/labels";

/**
 * The count on the nav's To-do chip, streamed in after the page shell (inside its own Suspense,
 * passed to the client nav as a ReactNode). It counts what asks for action — critical and warning
 * groups, restock included — and turns red when anything is critical.
 *
 * The nav is page chrome, outside every section's error boundary: an error here would reach the
 * route's error.tsx and blank the whole page. So a failed load renders no badge; the To-do section
 * itself shows the error.
 */
export async function TodoCount() {
  let items: AttentionItem[];
  try {
    // Same per-request cache() as the To-do section: no second query.
    items = await loadAttention();
  } catch (err) {
    console.error("[dashboard] To-do count unavailable:", err instanceof Error ? err.message : err);
    return null;
  }
  const count = todoBadgeCount(items);
  const urgent = items.some((item) => item.severity === "critical" && !item.muted);
  return <NavCountBadge count={count} tone={urgent ? "critical" : "warning"} srLabel={HOME_LABELS.todo.count(count)} />;
}
