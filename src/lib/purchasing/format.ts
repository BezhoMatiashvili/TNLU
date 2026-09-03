/** Client-safe display helpers for the purchasing pages. GEL only. */

const gel2 = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const gel4 = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 });

export function formatGel(amount: number): string {
  return `${gel2.format(amount)} ₾`;
}

/** Landed unit cost carries 4 dp; show up to 4 without forcing trailing zeros. */
export function formatGel4(amount: number): string {
  return `${gel4.format(amount)} ₾`;
}

export function formatDate(value: Date | string | null | undefined): string {
  if (!value) return "—";
  const date = typeof value === "string" ? new Date(value) : value;
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleDateString("en-GB", { year: "numeric", month: "short", day: "numeric" });
}

/** ISO string or Date -> "YYYY-MM-DD" for <input type="date">. */
export function toDateInputValue(value: Date | string | null | undefined): string {
  if (!value) return "";
  const date = typeof value === "string" ? new Date(value) : value;
  if (Number.isNaN(date.getTime())) return "";
  return date.toISOString().slice(0, 10);
}
