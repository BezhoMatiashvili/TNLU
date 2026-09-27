"use client";

import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

export type SpendPoint = {
  date: string;
  spend: number;
};

export function SpendChart({ data, currency = "USD" }: { data: SpendPoint[]; currency?: string }) {
  // Compact ticks ($12, $1.2K) keep the axis narrow, leaving a phone-width card's room to the bars.
  // narrowSymbol so e.g. GEL reads "₾12", not "GEL 12".
  const tickFmt = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    currencyDisplay: "narrowSymbol",
    notation: "compact",
    minimumFractionDigits: 0,
    maximumFractionDigits: 1,
  });

  return (
    <ResponsiveContainer width="100%" height={220}>
      <BarChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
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
          width={40}
          tickFormatter={(value: number) => tickFmt.format(value)}
        />
        <Tooltip
          contentStyle={{
            background: "var(--surface)",
            border: "1px solid var(--border)",
            borderRadius: 8,
            fontSize: 12,
          }}
          labelStyle={{ color: "var(--foreground)" }}
          formatter={(value) => [
            new Intl.NumberFormat("en-US", { style: "currency", currency }).format(Number(value)),
            "Spend",
          ]}
        />
        <Bar dataKey="spend" name="Spend" fill="var(--chart-1)" radius={[3, 3, 0, 0]} />
      </BarChart>
    </ResponsiveContainer>
  );
}
