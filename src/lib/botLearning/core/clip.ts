/**
 * `text` cut to at most `max` UTF-16 units, never ending in half an emoji. A lone high surrogate is
 * what `slice` leaves when the cut falls inside one, and Postgres refuses it in a jsonb value (the
 * scan row's items, a card's conflicts): the sitting would then be paid for and never saved.
 */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}
