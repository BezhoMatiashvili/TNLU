import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * For money fields rendered as type="text" inputMode="decimal". An iPhone set to a comma-decimal
 * region (Georgia among them) offers only "," on that keypad, and a type="number" field would
 * silently read "12,5" as empty — so money fields are text, and a lone decimal comma becomes a dot
 * before Number() ever sees it.
 */
export function normalizeDecimalInput(raw: string): string {
  const trimmed = raw.replace(/\s+/g, "");
  return trimmed.includes(".") ? trimmed : trimmed.replace(",", ".");
}

/**
 * A non-negative amount with at most two decimals ("120", "120.5", "120.50") — what a GEL field
 * accepts. Money fields are free text (see normalizeDecimalInput), so forms check this before
 * saving rather than letting a typo fall back to 0 or the catalog price; it also catches a
 * thousands separator typed as "1,299", which normalises to 1.299.
 */
export function isMoneyInput(value: string): boolean {
  return /^\d+(\.\d{1,2})?$/.test(value.trim());
}
