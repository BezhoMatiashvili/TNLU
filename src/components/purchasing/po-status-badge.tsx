import { Badge } from "@/components/ui/badge";
import { STATUS_BADGE, STATUS_LABEL, type PoStatus } from "@/lib/purchasing/status";

export function PoStatusBadge({ status }: { status: PoStatus }) {
  return <Badge variant={STATUS_BADGE[status]}>{STATUS_LABEL[status]}</Badge>;
}
