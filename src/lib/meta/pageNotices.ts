/**
 * Meta's own lines in a Messenger thread, stored like messages the Page sent ("X replied to an ad."
 * opens most ad chats; thousands of rows). Nobody typed them and they answer nothing.
 *
 * One list, shared: the chat-labels transcript (lib/chatLabels/transcript.ts) turns each into a
 * nameless note, and the bot's reply path (lib/bot/pageRows.ts) must never read one as the owner
 * answering a customer — with Page messages arriving in real time, a notice stamped after the
 * customer's first message would otherwise end the burst and the customer would get no reply.
 *
 * Pure and dependency-free on purpose: the reply path imports it, and it must not pull the
 * chat-labels or competitors modules in with it.
 */

/** `note`: what the line means, without the customer's name; null = inbox bookkeeping, shown nowhere. */
export const META_NOTICES: readonly { re: RegExp; note: string | null }[] = [
  { re: /^[^\n]{1,120} replied to an ad\.?$/, note: "[the customer replied to an ad]" },
  { re: /^[^\n]{1,120} (?:replied to a post|ответил\(-а\) на публикацию|უპასუხა პოსტს)\.?$/, note: "[the customer replied to a post]" },
  { re: /^You are responding to a user comment to a post on your Page\b/, note: "[the chat started from a comment on a post]" },
  { re: /^Hi\b[^\n!]{0,120}! Please let us know how we can help you[.!]?$/, note: "[automatic greeting]" },
  { re: /^You missed a call from [^\n]{1,120}$/, note: "[missed call]" },
  { re: /^This call was made outside of your set call hours\b/, note: "[missed call]" },
  { re: /^You can call [^\n]{1,120} within the next 7 days\.?$/, note: null },
  { re: /^[^\n]{1,120} assigned this conversation to [^\n]{1,120}$/, note: null },
  { re: /^Auto-label added: /, note: null },
];

/** The notice a stored text is, or null when it is not one of Meta's known lines. */
export function metaNotice(text: string | null | undefined): { note: string | null } | null {
  const trimmed = (text ?? "").trim();
  if (!trimmed) return null;
  for (const { re, note } of META_NOTICES) {
    if (re.test(trimmed)) return { note };
  }
  return null;
}

/** A notice in a language the list above does not cover is at most this long after the name. */
const NAME_NOTICE_MAX_TAIL = 60;

/**
 * "<the customer's full profile name> <a few words>." in any language. Meta writes its thread notices
 * in the Page admin's interface language (seen in production: "… bir gönderiye yanıt verdi.", the
 * Turkish "replied to a post"), so the fixed list can never be complete. A person does not open a
 * message with the customer's full display name followed by a short clause, so this shape is read
 * as a notice. Needs a name of two or more words: a first name alone ("გიორგი, …") is how a person writes.
 */
export function looksLikeNameNotice(text: string | null | undefined, participantName: string | null | undefined): boolean {
  const trimmed = (text ?? "").trim();
  const name = (participantName ?? "").trim();
  if (!trimmed || name.length < 5 || !/\s/.test(name)) return false;
  if (trimmed.includes("\n") || !trimmed.startsWith(`${name} `)) return false;
  const tail = trimmed.slice(name.length + 1).trim();
  return tail.length > 0 && tail.length <= NAME_NOTICE_MAX_TAIL && /[.!]?$/.test(tail) && !/[?]/.test(tail);
}

/** A Meta notice by the fixed list, or by the customer's-name shape. */
export function isPageNotice(text: string | null | undefined, participantName?: string | null): boolean {
  return metaNotice(text) !== null || looksLikeNameNotice(text, participantName);
}

/** The notices that open a thread from an ad, a post or a comment: an automatic greeting sits next to one. */
export function isThreadStartNotice(text: string | null | undefined): boolean {
  const trimmed = (text ?? "").trim();
  return (
    /^[^\n]{1,120} replied to an ad\.?$/.test(trimmed) ||
    /^[^\n]{1,120} (?:replied to a post|ответил\(-а\) на публикацию|უპასუხა პოსტს)\.?$/.test(trimmed) ||
    /^You are responding to a user comment to a post on your Page\b/.test(trimmed)
  );
}
