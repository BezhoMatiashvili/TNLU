import { graphMultipartRequest, graphRequest, getMessengerPageAccessToken, getPageAccessToken } from "@/lib/meta/client";

// Meta's Send API hard-rejects any text message over 2000 chars with error #100 —
// the whole send fails and the customer gets nothing, not a shortened reply. The
// system prompt already asks the bot to keep replies short (lib/bot/context.ts), but
// an occasional long reply still gets through it, so this is the safety net that
// keeps that case a truncated reply instead of total silence.
const MAX_MESSAGE_TEXT_LENGTH = 2000;

/**
 * Messenger and Instagram render message text literally — there is no Markdown in a DM, so
 * "**140 ლარი**" reaches the customer with the asterisks still in it. The model emits Markdown
 * anyway (reliably so once the prompt carries a product catalog, which is a list), and no
 * prompt rule fixes it every time. Stripping it here, at the send boundary, covers every
 * caller and cannot be undone by prompt drift. Deliberately NOT applied to the website widget,
 * which renders rich text properly — see src/app/api/chat/route.ts.
 */
export function toMessengerPlainText(text: string): string {
  return (
    text
      // List markers first: a leading "*" must be read as a bullet, never as emphasis syntax.
      .replace(/^[ \t]*[*+-][ \t]+/gm, "• ")
      // ATX headings: "## ფასები" -> "ფასები".
      .replace(/^[ \t]*#{1,6}[ \t]+/gm, "")
      // Fenced and inline code. Before emphasis so backticked text is not re-scanned.
      .replace(/```[a-zA-Z]*\n?([\s\S]*?)```/g, "$1")
      .replace(/`([^`\n]+)`/g, "$1")
      // Images then links, so the "!" form is consumed before the plain-link pattern sees it.
      .replace(/!\[[^\]]*\]\(([^)\s]+)[^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\(([^)\s]+)[^)]*\)/g, "$1 ($2)")
      // Emphasis. Each marker must sit against a non-space character, which is what keeps
      // arithmetic ("2 * 3") and snake_case identifiers from being eaten as delimiters.
      .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "$1")
      .replace(/__(?=\S)([\s\S]*?\S)__/g, "$1")
      .replace(/\*(?=\S)([^*\n]*?\S)\*/g, "$1")
      .replace(/(?<![A-Za-z0-9_])_(?=\S)([^_\n]*?\S)_(?![A-Za-z0-9_])/g, "$1")
      .trim()
  );
}

function truncateForSend(text: string): string {
  if (text.length <= MAX_MESSAGE_TEXT_LENGTH) return text;
  const ellipsis = "…";
  return text.slice(0, MAX_MESSAGE_TEXT_LENGTH - ellipsis.length) + ellipsis;
}

/**
 * Sends a Private Reply DM in response to a Page-post comment via the Send API's
 * `recipient.comment_id` targeting mode — Meta resolves the commenter internally,
 * so no PSID lookup is needed. One private reply per comment, within Meta's
 * policy window; a second attempt or an expired-window attempt surfaces as a
 * normal Graph API error (no messaging_type param here — that's documented for
 * PSID-based recipients, not comment_id ones).
 */
export async function sendPrivateReplyToComment(
  pageId: string,
  commentId: string,
  text: string,
): Promise<string> {
  const pageToken = await getPageAccessToken(pageId);

  // maxRetries: 0 — same reasoning as sendMessengerMessage: a retried transient
  // error on a non-idempotent send risks a duplicate DM reaching a real customer.
  const result = await graphRequest<{ message_id: string }>("me/messages", {
    method: "POST",
    accessToken: pageToken,
    maxRetries: 0,
    params: {
      recipient: JSON.stringify({ comment_id: commentId }),
      message: JSON.stringify({ text: truncateForSend(toMessengerPlainText(text)) }),
    },
  });

  return result.message_id;
}

/** Sends a Messenger message via the Send API. Returns the new message's mid. */
export async function sendMessengerMessage(
  pageId: string,
  recipientPsid: string,
  text: string,
): Promise<string> {
  const pageToken = await getMessengerPageAccessToken(pageId);

  // maxRetries: 0 — retrying a transient error on a non-idempotent send risks a
  // duplicate message reaching a real customer, which is worse than one failed
  // send they can just message again about.
  const result = await graphRequest<{ message_id: string }>("me/messages", {
    method: "POST",
    accessToken: pageToken,
    maxRetries: 0,
    params: {
      recipient: JSON.stringify({ id: recipientPsid }),
      message: JSON.stringify({ text: truncateForSend(toMessengerPlainText(text)) }),
      messaging_type: "RESPONSE",
    },
  });

  return result.message_id;
}

/**
 * Uploads image bytes to Meta's Attachment Upload API and returns a reusable
 * attachment_id. Bytes go up directly (multipart) rather than as a URL because this
 * app is bound to 127.0.0.1 — Meta could never fetch a URL from it. `is_reusable`
 * means the id can be sent to any number of customers; lib/inventory/messengerImages.ts
 * caches it on the ProductImage row.
 */
export async function uploadMessengerImageAttachment(
  pageId: string,
  bytes: Uint8Array<ArrayBuffer>,
  mimeType: string,
): Promise<string> {
  const pageToken = await getMessengerPageAccessToken(pageId);
  const result = await graphMultipartRequest<{ attachment_id: string }>("me/message_attachments", {
    accessToken: pageToken,
    fields: {
      message: JSON.stringify({ attachment: { type: "image", payload: { is_reusable: true } } }),
    },
    file: { field: "filedata", bytes, mimeType, filename: mimeType === "image/png" ? "photo.png" : "photo.jpg" },
  });
  return result.attachment_id;
}

/**
 * Uploads a video to the Attachment Upload API — the same route as product photos, for the same
 * reason — and returns a reusable attachment_id. lib/westore/setupVideo.ts caches it in
 * app_setting, so the camera setup video goes up once, not once per customer.
 */
export async function uploadMessengerVideoAttachment(
  pageId: string,
  bytes: Uint8Array<ArrayBuffer>,
  filename: string,
): Promise<string> {
  const pageToken = await getMessengerPageAccessToken(pageId);
  const result = await graphMultipartRequest<{ attachment_id: string }>("me/message_attachments", {
    accessToken: pageToken,
    fields: {
      message: JSON.stringify({ attachment: { type: "video", payload: { is_reusable: true } } }),
    },
    file: { field: "filedata", bytes, mimeType: "video/mp4", filename },
  });
  return result.attachment_id;
}

/**
 * Sends a previously uploaded video to a PSID, unprompted: messaging_type UPDATE, the documented
 * type for a message the business starts (inside the standard messaging window). Returns the mid.
 */
export async function sendMessengerVideoUpdate(
  pageId: string,
  recipientPsid: string,
  attachmentId: string,
): Promise<string> {
  const pageToken = await getMessengerPageAccessToken(pageId);

  // maxRetries: 0, as everywhere a customer receives something: a retry could deliver it twice.
  const result = await graphRequest<{ message_id: string }>("me/messages", {
    method: "POST",
    accessToken: pageToken,
    maxRetries: 0,
    params: {
      recipient: JSON.stringify({ id: recipientPsid }),
      message: JSON.stringify({ attachment: { type: "video", payload: { attachment_id: attachmentId } } }),
      messaging_type: "UPDATE",
    },
  });

  return result.message_id;
}

/** sendMessengerMessage for a text the business starts (UPDATE) rather than a reply (RESPONSE). */
export async function sendMessengerUpdateText(
  pageId: string,
  recipientPsid: string,
  text: string,
): Promise<string> {
  const pageToken = await getMessengerPageAccessToken(pageId);

  const result = await graphRequest<{ message_id: string }>("me/messages", {
    method: "POST",
    accessToken: pageToken,
    maxRetries: 0,
    params: {
      recipient: JSON.stringify({ id: recipientPsid }),
      message: JSON.stringify({ text: truncateForSend(toMessengerPlainText(text)) }),
      messaging_type: "UPDATE",
    },
  });

  return result.message_id;
}

/** Sends a previously uploaded image (by attachment_id) to a PSID. Returns the mid. */
export async function sendMessengerImage(
  pageId: string,
  recipientPsid: string,
  attachmentId: string,
): Promise<string> {
  const pageToken = await getMessengerPageAccessToken(pageId);

  // maxRetries: 0 for the same reason as sendMessengerMessage: a retried transient
  // error could put the same photo in front of a real customer twice.
  const result = await graphRequest<{ message_id: string }>("me/messages", {
    method: "POST",
    accessToken: pageToken,
    maxRetries: 0,
    params: {
      recipient: JSON.stringify({ id: recipientPsid }),
      message: JSON.stringify({ attachment: { type: "image", payload: { attachment_id: attachmentId } } }),
      messaging_type: "RESPONSE",
    },
  });

  return result.message_id;
}
