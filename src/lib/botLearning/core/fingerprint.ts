/**
 * A short fingerprint of a source's text (an FAQ's answer, a product's facts), to tell later that
 * the source has been edited since a card was made or approved against it. Not a security hash: 32
 * bits of FNV-1a over the text with its whitespace collapsed, so a re-saved FAQ with the same words
 * is "unchanged" and any other edit is "changed" (the chance that an edit lands on the same 32 bits
 * is 1 in 4 billion, and the cost of missing it is one lesson not flagged).
 *
 * Pure, and free of imports: the card's conflicts are stored as JSON with it (bot_lesson.conflicts),
 * so the value must stay the same string across deploys.
 */
export function sourceFingerprint(text: string | null | undefined): string {
  const normal = (text ?? "").normalize("NFC").replace(/\s+/g, " ").trim();
  let hash = 0x811c9dc5;
  for (let i = 0; i < normal.length; i++) {
    hash ^= normal.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}
