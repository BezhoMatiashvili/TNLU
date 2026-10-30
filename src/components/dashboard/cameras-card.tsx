import Link from "next/link";
import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { MobileList, MobileListItem } from "@/components/ui/mobile-list";
import { Table, Tbody, Td, Th, Thead, Tr } from "@/components/ui/table";
import { TableCardSkeleton } from "@/components/dashboard/skeletons";
import { SectionNotes } from "@/components/dashboard/kpi-strip";
import { formatCount, formatDays, formatGel, formatPct } from "@/lib/dashboard/format";
import { HOME_LABELS } from "@/lib/dashboard/labels";
import { loadModelRows, type ModelRow, type ModelTotals } from "@/lib/dashboard/models";
import type { PeriodKey } from "@/lib/dashboard/period";
import type { RestockStatus } from "@/lib/purchasing/restockPlan";

/**
 * Home's Cameras: one row per camera model — sold, revenue, average price, unit cost (and which
 * rule gave it), kit add-on, margin, shelf vs Westore stock, days of cover, lost demand — then
 * accessories. Phones get one list row per model (the view model's pre-joined lines); from md a
 * table, which scrolls inside its card rather than widening the page.
 *
 * A cost that is unknown stays "—" with "cost unknown" beside it, so a margin is never invented.
 */

const RESTOCK_BADGE: Record<RestockStatus, "critical" | "warning" | "success" | "neutral"> = {
  stockout_risk: "critical",
  order_now: "critical",
  order_soon: "warning",
  ok: "success",
  no_demand: "neutral",
};

/** A muted second line in a cell; it may wrap even in a numeric (nowrap) cell. */
function Sub({ children }: { children: ReactNode }) {
  return <span className="block text-xs font-normal whitespace-normal text-foreground-muted">{children}</span>;
}

type Column = {
  key: string;
  label: string;
  numeric?: boolean;
  /** Secondary: shown from lg only (the phone list and the other columns carry the essentials). */
  wide?: boolean;
  cell: (row: ModelRow) => ReactNode;
  total?: (totals: ModelTotals) => ReactNode;
};

const t = HOME_LABELS.cameras;
const col = t.columns;

/** One spec for header, rows, group row and totals, so a column hidden below lg is hidden everywhere. */
const COLUMNS: Column[] = [
  {
    key: "model",
    label: col.model,
    cell: (row) => (
      // A long product name wraps instead of stretching the table; min-w keeps it from one word per line.
      // The table shows from md, which is still a touch tablet: the link stays 40px tall until lg.
      <div className="min-w-36 [overflow-wrap:anywhere]">
        <Link href={row.href} className="inline-flex min-h-10 items-center font-medium text-accent hover:underline lg:min-h-0">
          {row.name}
        </Link>
      </div>
    ),
    total: () => <span className="font-medium">{t.totals}</span>,
  },
  { key: "units", label: col.units, numeric: true, cell: (row) => formatCount(row.units), total: (s) => formatCount(s.units) },
  {
    key: "revenue",
    label: col.revenue,
    numeric: true,
    cell: (row) => formatGel(row.revenueGel),
    total: (s) => formatGel(s.revenueGel),
  },
  { key: "avgPrice", label: col.avgPrice, numeric: true, cell: (row) => formatGel(row.avgPriceGel) },
  {
    key: "unitCost",
    label: col.unitCost,
    numeric: true,
    cell: (row) => (
      <>
        {formatGel(row.unitCostGel)}
        <Sub>{row.costRuleText}</Sub>
      </>
    ),
  },
  { key: "kitAddon", label: col.kitAddon, numeric: true, wide: true, cell: (row) => formatGel(row.kitAddonGel) },
  {
    key: "margin",
    label: col.margin,
    numeric: true,
    cell: (row) => (
      <>
        {formatGel(row.marginGel)}
        {row.marginPct != null && <Sub>{formatPct(row.marginPct)}</Sub>}
      </>
    ),
  },
  {
    key: "stock",
    label: col.stock,
    numeric: true,
    cell: (row) => (
      <>
        {formatCount(row.stock)}
        {row.oversold && (
          <Sub>
            <Badge variant="critical">{t.oversold}</Badge>
          </Sub>
        )}
        {row.onOrder != null && row.onOrder > 0 && <Sub>{t.onOrderLine(row.onOrder)}</Sub>}
      </>
    ),
  },
  // Unknown (no Westore snapshot, or the item rides inside another box) is "—", not 0.
  { key: "westore", label: col.westoreStock, numeric: true, wide: true, cell: (row) => formatCount(row.westoreQty) },
  {
    key: "cover",
    label: col.cover,
    numeric: true,
    cell: (row) => (
      <>
        {formatDays(row.coverDays)}
        {row.restockStatus && row.restockText && (
          <Sub>
            <Badge variant={RESTOCK_BADGE[row.restockStatus]}>{row.restockText}</Badge>
          </Sub>
        )}
      </>
    ),
  },
  {
    key: "lost",
    label: col.lost,
    numeric: true,
    wide: true,
    cell: (row) => formatCount(row.lostUnits),
    total: (s) => formatCount(s.lostUnits),
  },
];

const hideOf = (column: Column) => (column.wide ? ("lg" as const) : undefined);

function TableRows({ rows }: { rows: readonly ModelRow[] }) {
  return rows.map((row) => (
    <Tr key={row.productId}>
      {COLUMNS.map((column) => (
        <Td key={column.key} numeric={column.numeric} hideBelow={hideOf(column)} className="align-top">
          {column.cell(row)}
        </Td>
      ))}
    </Tr>
  ));
}

function PhoneRows({ rows }: { rows: readonly ModelRow[] }) {
  return rows.map((row) => (
    <MobileListItem
      key={row.productId}
      href={row.href}
      title={row.title}
      titleClassName="line-clamp-2 [overflow-wrap:anywhere]"
      trailing={row.trailing}
    >
      {row.lines.map((line, i) => (
        <p key={i} className="[overflow-wrap:anywhere]">
          {line}
        </p>
      ))}
    </MobileListItem>
  ));
}

export async function CamerasCard({ period }: { period: PeriodKey }) {
  const vm = await loadModelRows(period);
  const hasRows = vm.rows.length + vm.accessories.length > 0;

  return (
    <div className="flex flex-col gap-3">
      <Card>
        <CardContent className="flex flex-col gap-3 pt-2 md:pt-4">
          {!hasRows ? (
            <p className="pt-2 text-sm text-foreground-muted md:pt-0">{HOME_LABELS.common.empty}</p>
          ) : (
            <>
              {vm.totals.units === 0 && <p className="pt-2 text-sm text-foreground-muted md:pt-0">{t.empty}</p>}

              <MobileList>
                <PhoneRows rows={vm.rows} />
              </MobileList>
              {vm.accessories.length > 0 && (
                <div className="md:hidden">
                  <h3 className="pt-2 text-xs font-medium text-foreground-muted">{t.accessories}</h3>
                  <MobileList>
                    <PhoneRows rows={vm.accessories} />
                  </MobileList>
                </div>
              )}

              <Table wrapperClassName="hidden md:block">
                <Thead>
                  <tr>
                    {COLUMNS.map((column) => (
                      // normal-case: uppercase would turn Georgian into wide Mtavruli capitals.
                      <Th
                        key={column.key}
                        hideBelow={hideOf(column)}
                        className={column.numeric ? "text-right normal-case tracking-normal" : "normal-case tracking-normal"}
                      >
                        {column.label}
                      </Th>
                    ))}
                  </tr>
                </Thead>
                <Tbody>
                  <TableRows rows={vm.rows} />
                  {vm.accessories.length > 0 && (
                    <>
                      <tr>
                        {COLUMNS.map((column, i) =>
                          i === 0 ? (
                            <Th key={column.key} scope="rowgroup" className="pt-4 normal-case tracking-normal">
                              {t.accessories}
                            </Th>
                          ) : (
                            <Td key={column.key} hideBelow={hideOf(column)} />
                          ),
                        )}
                      </tr>
                      <TableRows rows={vm.accessories} />
                    </>
                  )}
                </Tbody>
                <tfoot className="border-t border-border">
                  <tr>
                    {COLUMNS.map((column) => (
                      <Td key={column.key} numeric={column.numeric} hideBelow={hideOf(column)} className="font-medium">
                        {column.total?.(vm.totals)}
                      </Td>
                    ))}
                  </tr>
                </tfoot>
              </Table>

              <p className="flex flex-wrap items-baseline gap-x-1.5 text-sm text-foreground-muted">
                <span className="[overflow-wrap:anywhere]">{t.inventoryAtCost}:</span>
                <span className="font-medium whitespace-nowrap text-foreground tabular-nums">{vm.totals.inventoryText}</span>
              </p>
            </>
          )}
        </CardContent>
      </Card>
      <SectionNotes notes={vm.notes} />
    </div>
  );
}

export function CamerasCardFallback() {
  return <TableCardSkeleton rows={4} lines={2} columns={8} header={false} />;
}
