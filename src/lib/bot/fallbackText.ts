/**
 * The apology the bot sends when a turn fails, and how to recognise it afterwards.
 *
 * Its own module because two files need it and one imports the other: reply.ts sends it and
 * history.ts must keep it out of the model's view, and reply.ts already imports history.ts.
 *
 * Recognised by its text, not only by the `fallback` flag the sender writes into rawJson: the
 * conversations sync replaces rawJson with Graph's copy within minutes, and the flag is gone. Without
 * the text check a sent apology re-entered the model's history on the next turn ("a team member will
 * contact you" read as something to stay consistent with), and a row stored as the Page's rather than
 * the bot's read as the owner promising a call.
 */
export const FALLBACK_REPLY_TEXT =
  "ბოდიში, ტექნიკური სირთულის გამო პასუხის გაცემა ვერ მოხერხდა. ჩვენი გუნდი მალე პირადად დაგიკავშირდებათ.";

/** True when the whole text is the apology, whatever whitespace Messenger gave it back with. */
export function isFallbackReplyText(text: string | null | undefined): boolean {
  return typeof text === "string" && text.replace(/\s+/g, " ").trim() === FALLBACK_REPLY_TEXT;
}
