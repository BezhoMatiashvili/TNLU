"use client";

import { Bar, BarChart, CartesianGrid, LabelList, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

export type LeadsCplPoint = {
  date: string;
  leads: number;
  spend: number;
};

/**
 * Single-axis chart: bars are lead count. Cost-per-lead is shown as a direct
 * label on each bar instead of a second y-axis — a second scale here would
 * invent a false correlation between two unrelated units (the anti-pattern
 * the previous dual-axis SpendLeadsChart had).
 */
export function LeadsCplChart({ data, currency = "USD" }: { data: LeadsCplPoint[]; currency?: string }) {
  const currencyFmt = new Intl.NumberFormat("en-US", { style: "currency", currency, maximumFractionDigits: 0 });
  // Past two weeks the bars are too narrow for a label each and neighbours overprint one
  // another; the tooltip still gives every day's cost per lead.
  const showCplLabels = data.length <= 14;

  return (
    <ResponsiveContainer width="100%" height={220}>
      <BarChart data={data} margin={{ top: showCplLabels ? 20 : 8, right: 8, left: 0, bottom: 0 }}>
        <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
        <XAxis
          dataKey="date"
          tick={{ fontSize: 12, fill: "var(--foreground-muted)" }}
          tickLine={false}
          axisLine={{ stroke: "var(--border)" }}
          minTickGap={16}
        />
        <YAxis
          tick={{ fontSize: 12, fill: "var(--foreground-muted)" }}
          tickLine={false}
          axisLine={false}
          width={32}
          allowDecimals={false}
        />
        <Tooltip
          contentStyle={{
            background: "var(--surface)",
            border: "1px solid var(--border)",
            borderRadius: 8,
            fontSize: 12,
          }}
          labelStyle={{ color: "var(--foreground)" }}
          formatter={(value, name, item) => {
            if (name === "leads") {
              const point = item.payload as LeadsCplPoint;
              const cpl = point.leads > 0 ? point.spend / point.leads : null;
              return [`${Number(value)} (${cpl != null ? currencyFmt.format(cpl) + "/lead" : "no spend"})`, "Leads"];
            }
            return [String(value), String(name)];
          }}
        />
        <Bar dataKey="leads" name="leads" fill="var(--chart-2)" radius={[3, 3, 0, 0]}>
          {showCplLabels && (
            <LabelList
              dataKey="leads"
              position="top"
              content={(props) => {
                const { x, y, width, index } = props;
                const point = typeof index === "number" ? data[index] : undefined;
                if (!point || !point.leads) return null;
                const cpl = point.spend > 0 ? point.spend / point.leads : null;
                if (cpl == null) return null;
                const cx = Number(x ?? 0) + Number(width ?? 0) / 2;
                const cy = Number(y ?? 0) - 4;
                return (
                  <text x={cx} y={cy} textAnchor="middle" fontSize={10} fill="var(--foreground-muted)">
                    {currencyFmt.format(cpl)}
                  </text>
                );
              }}
            />
          )}
        </Bar>
      </BarChart>
    </ResponsiveContainer>
  );
}
