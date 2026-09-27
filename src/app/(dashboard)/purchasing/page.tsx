import Link from "next/link";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, Thead, Tbody, Tr, Th, Td, SortableTh } from "@/components/ui/table";
import { Icon } from "@/components/ui/icon";
import { MobileList, MobileListItem } from "@/components/ui/mobile-list";
import { PageHeader } from "@/components/ui/page-header";
import { StatTile } from "@/components/ui/stat-tile";
import { PoStatusBadge } from "@/components/purchasing/po-status-badge";
import { PoRowActions } from "@/components/purchasing/po-row-actions";
import { RestockPlanCard } from "@/components/purchasing/restock-plan-card";
import type { PurchaseOrderDto } from "@/lib/purchasing/dto";
import { listPurchaseOrders } from "@/lib/purchasing/orders";
import { getRestockPlan } from "@/lib/purchasing/restock";
import { formatDate, formatGel } from "@/lib/purchasing/format";
import { PO_STATUSES, STATUS_LABEL, isPoStatus } from "@/lib/purchasing/status";
import { BTN_PRIMARY } from "@/components/purchasing/ui";
import { cn } from "@/lib/utils";
import { daysAgo, utcMidnight } from "@/lib/analytics/dateRange";

const SORT_KEYS = ["poNumber", "supplier", "status", "goods", "landed", "ordered"] as const;
type SortKey = (typeof SORT_KEYS)[number];

function buildHref(params: URLSearchParams, overrides: Record<string, string>): string {
  const next = new URLSearchParams(params);
  for (const [key, value] of Object.entries(overrides)) next.set(key, value);
  return `/purchasing?${next.toString()}`;
}

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/** The "Expected / received" fact, shared by the table column and the phone list. */
function arrivalLabel(po: PurchaseOrderDto): string | null {
  if (po.status === "received") return `received ${formatDate(po.receivedAt)}`;
  if (po.status === "cancelled") return `cancelled ${formatDate(po.cancelledAt)}`;
  return po.expectedAt ? `expected ${formatDate(po.expectedAt)}` : null;
}

const CHIP = "inline-flex min-h-9 items-center whitespace-nowrap rounded-full border px-3 py-1.5 sm:min-h-0 sm:px-2 sm:py-0.5";

export default async function PurchasingPage(props: PageProps<"/purchasing">) {
  const searchParams = await props.searchParams;
  const statusParam = first(searchParams.status);
  const statusFilter = isPoStatus(statusParam) ? statusParam : null;
  const sortParam = first(searchParams.sort);
  const sort: SortKey = SORT_KEYS.includes(sortParam as SortKey) ? (sortParam as SortKey) : "poNumber";
  const dir = first(searchParams.dir) === "asc" ? "asc" : "desc";

  // One query for tiles and table alike; a camera shop has tens of POs, not thousands.
  const [all, restockPlan] = await Promise.all([listPurchaseOrders(), getRestockPlan()]);

  const inTransit = all.filter((po) => po.status === "ordered" || po.status === "shipped");
  const inTransitValue = inTransit.reduce((sum, po) => sum + po.landedTotalGel, 0);
  const inTransitUnits = inTransit.reduce(
    (sum, po) => sum + po.items.reduce((n, item) => n + item.quantity, 0),
    0,
  );
  const since = daysAgo(30, utcMidnight());
  const received30 = all.filter((po) => po.status === "received" && po.receivedAt && new Date(po.receivedAt) >= since);
  const received30Value = received30.reduce((sum, po) => sum + po.landedTotalGel, 0);
  const drafts = all.filter((po) => po.status === "draft").length;

  const rows = statusFilter ? all.filter((po) => po.status === statusFilter) : all;
  rows.sort((a, b) => {
    let cmp = 0;
    if (sort === "poNumber") cmp = a.poNumber - b.poNumber;
    else if (sort === "supplier") cmp = (a.supplierName ?? "").localeCompare(b.supplierName ?? "");
    else if (sort === "status") cmp = PO_STATUSES.indexOf(a.status) - PO_STATUSES.indexOf(b.status);
    else if (sort === "goods") cmp = a.goodsTotalGel - b.goodsTotalGel;
    else if (sort === "landed") cmp = a.landedTotalGel - b.landedTotalGel;
    else if (sort === "ordered") cmp = (a.orderedAt ?? a.createdAt).localeCompare(b.orderedAt ?? b.createdAt);
    return dir === "asc" ? cmp : -cmp;
  });

  const baseParams = new URLSearchParams(statusFilter ? { status: statusFilter } : {});
  const hrefBuilder = (nextSort: string, nextDir: "asc" | "desc") =>
    buildHref(baseParams, { sort: nextSort, dir: nextDir });

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Purchasing"
        description={
          <>
            Every batch of cameras bought from a supplier. Stock goes up only when an order is marked
            received, and from then on the bot can offer those units.
          </>
        }
        actions={
          <Link href="/purchasing/new" className={BTN_PRIMARY}>
            <Icon name="plus" />
            New purchase order
          </Link>
        }
      />

      <RestockPlanCard plan={restockPlan} />

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <StatTile
          label="In transit"
          value={formatGel(inTransitValue)}
          caption={`${inTransit.length} order${inTransit.length === 1 ? "" : "s"}, ${inTransitUnits} units ordered or shipped`}
        />
        <StatTile
          label="Received, last 30 days"
          value={formatGel(received30Value)}
          caption={`${received30.length} order${received30.length === 1 ? "" : "s"} landed`}
        />
        <StatTile
          className="col-span-2 sm:col-span-1"
          label="Drafts"
          value={String(drafts)}
          caption="not yet placed with a supplier"
        />
      </div>

      {/* One swipeable strip bleeding to the screen edges on phones; the wrapping row from sm up. */}
      <div className="-mx-4 flex flex-nowrap items-center gap-2 overflow-x-auto overscroll-x-contain px-4 pb-1 text-sm [scrollbar-width:none] sm:mx-0 sm:flex-wrap sm:overflow-visible sm:px-0 sm:pb-0 sm:text-xs [&::-webkit-scrollbar]:hidden">
        <span className="text-foreground-muted">Status:</span>
        <Link
          href="/purchasing"
          aria-current={!statusFilter ? "page" : undefined}
          className={cn(CHIP, !statusFilter ? "border-accent text-accent" : "border-border text-foreground-muted")}
        >
          All
        </Link>
        {PO_STATUSES.map((status) => (
          <Link
            key={status}
            href={`/purchasing?status=${status}`}
            aria-current={statusFilter === status ? "page" : undefined}
            className={cn(
              CHIP,
              statusFilter === status ? "border-accent text-accent" : "border-border text-foreground-muted",
            )}
          >
            {STATUS_LABEL[status]}
          </Link>
        ))}
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Purchase orders</CardTitle>
        </CardHeader>
        <CardContent>
          {rows.length === 0 ? (
            <p className="text-sm text-foreground-muted">
              {all.length === 0
                ? "No purchase orders yet. Create one when you place an order with a supplier — or when a shipment arrives that was never recorded."
                : "No orders with that status."}
            </p>
          ) : (
            <>
              {/* Row actions (receive, delete draft) stay on the md+ table; on phones the whole row
                  opens the order, where PoActions covers the full lifecycle. */}
              <MobileList>
                {rows.map((po) => {
                  const units = po.items.reduce((n, item) => n + item.quantity, 0);
                  const arrival = arrivalLabel(po);
                  return (
                    <MobileListItem
                      key={po.id}
                      href={`/purchasing/${po.id}`}
                      title={
                        <>
                          <span className="font-mono text-xs font-normal text-foreground-muted">#{po.poNumber} ·</span>{" "}
                          {po.supplierName ?? <span className="font-normal text-foreground-muted">No supplier</span>}
                        </>
                      }
                      trailing={<PoStatusBadge status={po.status} />}
                    >
                      <p className="tabular-nums">
                        Landed {formatGel(po.landedTotalGel)} · {units} unit{units === 1 ? "" : "s"}
                      </p>
                      {arrival && <p>{arrival}</p>}
                    </MobileListItem>
                  );
                })}
              </MobileList>
              <Table wrapperClassName="hidden md:block">
                <Thead>
                  <Tr>
                    <SortableTh label="PO #" sortKey="poNumber" currentSort={sort} currentDir={dir} hrefBuilder={hrefBuilder} />
                    <SortableTh label="Supplier" sortKey="supplier" currentSort={sort} currentDir={dir} hrefBuilder={hrefBuilder} />
                    <SortableTh label="Status" sortKey="status" currentSort={sort} currentDir={dir} hrefBuilder={hrefBuilder} />
                    <Th className="text-right">Lines</Th>
                    <Th className="text-right">Units</Th>
                    <SortableTh label="Goods" sortKey="goods" currentSort={sort} currentDir={dir} hrefBuilder={hrefBuilder} className="text-right" />
                    <SortableTh label="Landed" sortKey="landed" currentSort={sort} currentDir={dir} hrefBuilder={hrefBuilder} className="text-right" />
                    <SortableTh label="Ordered" sortKey="ordered" currentSort={sort} currentDir={dir} hrefBuilder={hrefBuilder} />
                    <Th>Expected / received</Th>
                    <Th className="text-right">Actions</Th>
                  </Tr>
                </Thead>
                <Tbody>
                  {rows.map((po) => (
                    <Tr key={po.id}>
                      <Td mono>
                        <Link href={`/purchasing/${po.id}`} className="text-accent hover:underline">
                          #{po.poNumber}
                        </Link>
                      </Td>
                      <Td>{po.supplierName ?? <span className="text-foreground-muted">—</span>}</Td>
                      <Td>
                        <PoStatusBadge status={po.status} />
                      </Td>
                      <Td numeric mono>{po.items.length}</Td>
                      <Td numeric mono>{po.items.reduce((n, item) => n + item.quantity, 0)}</Td>
                      <Td numeric mono>{formatGel(po.goodsTotalGel)}</Td>
                      <Td numeric mono>{formatGel(po.landedTotalGel)}</Td>
                      <Td>{formatDate(po.orderedAt)}</Td>
                      <Td>{arrivalLabel(po) ?? "—"}</Td>
                      <Td>
                        <PoRowActions poId={po.id} status={po.status} lineCount={po.items.length} />
                      </Td>
                    </Tr>
                  ))}
                </Tbody>
              </Table>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
