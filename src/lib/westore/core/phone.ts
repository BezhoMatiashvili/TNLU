/**
 * Georgian mobile numbers in the one shape Westore's cabinet takes and shows: 9 digits starting
 * with 5, no country code ("555123456"). Customers type them every way there is ("+995 555 12 34
 * 56", "555-12-34-56", "00995555123456"), and the cabinet search, the duplicate guard and the
 * read-back only work when both sides are reduced to that bare form.
 */

/** "+995 555 12-34-56" → "555123456"; anything that isn't a Georgian mobile → null. */
export function normalizeGeorgianMobile(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let digits = raw.replace(/\D/g, "");
  if (digits.length === 14 && digits.startsWith("00995")) digits = digits.slice(5);
  else if (digits.length === 12 && digits.startsWith("995")) digits = digits.slice(3);
  return /^5\d{8}$/.test(digits) ? digits : null;
}

/**
 * The same customer phone, however each side was typed. A number that isn't a mobile (empty, a
 * landline, a masked "555***456") never matches anything, not even itself: a match here is
 * evidence that two orders belong to one person, and "both unknown" is no evidence at all.
 */
export function samePhone(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = normalizeGeorgianMobile(a);
  return left !== null && left === normalizeGeorgianMobile(b);
}
