import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { Icon } from "@/components/ui/icon";
import { Table, Tbody, Td, Th, Thead, Tr } from "@/components/ui/table";
import { HOME_LABELS } from "@/lib/dashboard/labels";

export type FigureColumn = { key: string; label: string; numeric?: boolean };
export type FigureRow = { key: string; cells: ReactNode[] };
export type FigureTable = { columns: FigureColumn[]; rows: FigureRow[] };

/**
 * The frame every Home chart sits in: a one-sentence takeaway first, then the chart, then the
 * same numbers as a table behind a "Numbers" disclosure. The text and the table are server HTML,
 * so every value can be read without hovering, without colour and without JavaScript; the
 * chart (often a client recharts component passed as children) only adds the picture.
 *
 * <figcaption> must be the first or last child of <figure>, so the takeaway leads.
 */
export function ChartFigure({
  title,
  summary,
  numbersLabel = HOME_LABELS.common.numbers,
  table,
  children,
  className,
}: {
  /** Optional heading line above the takeaway, when the surrounding card has none. */
  title?: ReactNode;
  /** One sentence that says what the chart shows. */
  summary: ReactNode;
  /** Label of the table disclosure; defaults to the dictionary's "ციფრები". */
  numbersLabel?: string;
  table?: FigureTable;
  children: ReactNode;
  className?: string;
}) {
  return (
    <figure className={cn("flex min-w-0 flex-col gap-3", className)}>
      <figcaption className="flex flex-col gap-0.5">
        {title && <span className="text-sm font-medium [overflow-wrap:anywhere]">{title}</span>}
        <span className="text-sm text-foreground-muted [overflow-wrap:anywhere]">{summary}</span>
      </figcaption>
      {children}
      {table && table.rows.length > 0 && (
        <details className="group">
          {/* list-none hides the native marker once summary is flex, so a chevron stands in. */}
          <summary className="flex min-h-10 cursor-pointer list-none items-center gap-1.5 text-sm font-medium text-accent [&::-webkit-details-marker]:hidden">
            <Icon
              name="chevronDown"
              className="shrink-0 transition-transform group-open:rotate-180 motion-reduce:transition-none"
            />
            {numbersLabel}
          </summary>
          <Table>
            <Thead>
              <tr>
                {table.columns.map((c) => (
                  // normal-case: uppercase would turn Georgian into wide Mtavruli capitals.
                  <Th key={c.key} className={cn("normal-case tracking-normal", c.numeric && "text-right")}>
                    {c.label}
                  </Th>
                ))}
              </tr>
            </Thead>
            <Tbody>
              {table.rows.map((row) => (
                <Tr key={row.key}>
                  {row.cells.map((cell, i) => {
                    const numeric = table.columns[i]?.numeric;
                    return (
                      <Td key={table.columns[i]?.key ?? i} numeric={numeric} className={numeric ? undefined : "[overflow-wrap:anywhere]"}>
                        {cell}
                      </Td>
                    );
                  })}
                </Tr>
              ))}
            </Tbody>
          </Table>
        </details>
      )}
    </figure>
  );
}
