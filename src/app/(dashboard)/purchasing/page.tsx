import Link from "next/link";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, Thead, Tbody, Tr, Th, Td, SortableTh } from "@/components/ui/table";
import { StatTile } from "@/components/ui/stat-tile";
import { PoStatusBadge } from "@/components/purchasing/po-status-badge";
import { PoRowActions } from "@/components/purchasing/po-row-actions";
import { listPurchaseOrders } from "@/lib/purchasing/orders";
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

export default async function PurchasingPage(props: PageProps<"/purchasing">) {
  const searchParams = await props.searchParams;
  const statusParam = first(searchParams.status);
  const statusFilter = isPoStatus(statusParam) ? statusParam : null;
  const sortParam = first(searchParams.sort);
  const sort: SortKey = SORT_KEYS.includes(sortParam as SortKey) ? (sortParam as SortKey) : "poNumber";
  const dir = first(searchParams.dir) === "asc" ? "asc" : "desc";

  // One query for tiles and table alike; a camera shop has tens of POs, not thousands.
  const all = await listPurchaseOrders();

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
      <div className="flex items-center justify-between gap-4">
        <div>
          <h1 className="text-lg font-semibold">Purchasing</h1>
          <p className="text-sm text-foreground-muted">
            Every batch of cameras bought from a supplier. Stock goes up only when an order is marked
            received, and from then on the bot can offer those units.
          </p>
        </div>
        <Link href="/purchasing/new" className={BTN_PRIMARY}>
          New purchase order
        </Link>
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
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
        <StatTile label="Drafts" value={String(drafts)} caption="not yet placed with a supplier" />
      </div>

      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="text-foreground-muted">Status:</span>
        <Link
          href="/purchasing"
          className={cn(
            "rounded-full border px-2 py-0.5",
            !statusFilter ? "border-accent text-accent" : "border-border text-foreground-muted",
          )}
        >
          All
        </Link>
        {PO_STATUSES.map((status) => (
          <Link
            key={status}
            href={`/purchasing?status=${status}`}
            className={cn(
              "rounded-full border px-2 py-0.5",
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
            <Table>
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
                    <Td>
                      {po.status === "received"
                        ? `received ${formatDate(po.receivedAt)}`
                        : po.status === "cancelled"
                          ? `cancelled ${formatDate(po.cancelledAt)}`
                          : po.expectedAt
                            ? `expected ${formatDate(po.expectedAt)}`
                            : "—"}
                    </Td>
                    <Td>
                      <PoRowActions poId={po.id} status={po.status} lineCount={po.items.length} />
                    </Td>
                  </Tr>
                ))}
              </Tbody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
