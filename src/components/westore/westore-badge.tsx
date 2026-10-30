import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { westoreBadge, type BadgeShipment } from "@/components/westore/westore-ui";

/**
 * Where an order's parcel is, next to its status: on the orders list (phone and desktop) and on
 * the order card. A plain span, so it can sit inside a MobileListItem's row link. Renders nothing
 * when there's nothing to say (a closed order that never went to Westore).
 */
export function WestoreBadge({
  shipment,
  orderStatus,
  detailsComplete,
  className,
}: {
  shipment: BadgeShipment | null;
  orderStatus: string;
  /** Name, phone and address are all filled in (an order missing one can't be sent yet). */
  detailsComplete: boolean;
  className?: string;
}) {
  const badge = westoreBadge(shipment, { status: orderStatus, detailsComplete });
  if (!badge) return null;
  return (
    // May wrap: a status label Westore adds later can be long, and a phone row must not scroll sideways.
    <Badge variant={badge.variant} className={cn("max-w-full whitespace-normal wrap-anywhere", className)}>
      {badge.label}
    </Badge>
  );
}
