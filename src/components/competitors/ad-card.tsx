import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { formatNumber } from "@/lib/analytics/format";
import { HOOK_DEVICE_LABEL, PRODUCT_LABEL, TIER_LABEL, TIER_VARIANT, labelOf } from "@/lib/competitors/labels";
import type { AdCard } from "@/lib/competitors/queries";

export function AdThumb({ id, hasThumb, className }: { id: string; hasThumb: boolean; className?: string }) {
  return hasThumb ? (
    // eslint-disable-next-line @next/next/no-img-element -- session-protected bytes route, no optimizer needed
    <img src={`/api/competitors/media/${id}`} alt="" loading="lazy" className={className ?? "aspect-square w-full rounded-md border border-border object-cover"} />
  ) : (
    <div className={className ?? "flex aspect-square w-full items-center justify-center rounded-md border border-dashed border-border text-xs text-foreground-muted"}>
      no preview
    </div>
  );
}

/** One ad in a gallery grid: tier, how it opens, how long it has run and how often it was copied or relaunched. */
export function AdCardView({ ad }: { ad: AdCard }) {
  return (
    <Link
      href={`/competitors/ads/${ad.id}`}
      className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-background p-2 transition-colors hover:border-accent"
    >
      <AdThumb id={ad.id} hasThumb={ad.hasThumb} />
      <div className="flex flex-wrap items-center gap-1">
        {ad.tier && <Badge variant={TIER_VARIANT[ad.tier] ?? "neutral"}>{TIER_LABEL[ad.tier] ?? ad.tier}</Badge>}
        {ad.score !== null && <Badge>{Math.round(ad.score)}</Badge>}
        {ad.productType && <Badge>{PRODUCT_LABEL[ad.productType] ?? ad.productType}</Badge>}
      </div>
      <p className="truncate text-sm font-medium">{ad.pageName}</p>
      {ad.hookDevice && <p className="text-xs font-medium [overflow-wrap:anywhere]">Hook: {labelOf(HOOK_DEVICE_LABEL, ad.hookDevice)}</p>}
      {ad.realMetrics && (
        <p className="text-xs font-medium">
          {ad.realMetrics.costPerConversation === null
            ? `no conversations · ${ad.realMetrics.spend} ${ad.realMetrics.currency} spent`
            : `${ad.realMetrics.costPerConversation} ${ad.realMetrics.currency} / conversation · ${ad.realMetrics.conversations} chats`}
        </p>
      )}
      <p className="text-xs text-foreground-muted">
        {ad.isActive ? "Running" : "Stopped after"} {formatNumber(ad.lifetimeDays)} days
        {(ad.collationCount ?? 1) > 1 ? ` · ×${ad.collationCount} copies` : ""}
        {(ad.conceptLaunches ?? 1) > 1 ? ` · launched ${ad.conceptLaunches}×` : ""} · {ad.displayFormat?.toLowerCase() ?? "?"}
      </p>
      <p className="line-clamp-3 text-xs text-foreground-muted [overflow-wrap:anywhere]">{ad.hook ?? ad.body ?? ""}</p>
      {!ad.analysed && <span className="text-[11px] text-foreground-muted">not analysed yet</span>}
    </Link>
  );
}
