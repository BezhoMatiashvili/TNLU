import { graphRequest, getPageAccessToken } from "@/lib/meta/client";

/** Sends a Messenger message via the Send API. Returns the new message's mid. */
export async function sendMessengerMessage(
  pageId: string,
  recipientPsid: string,
  text: string,
): Promise<string> {
  const pageToken = await getPageAccessToken(pageId);

  // maxRetries: 0 — retrying a transient error on a non-idempotent send risks a
  // duplicate message reaching a real customer, which is worse than one failed
  // send they can just message again about.
  const result = await graphRequest<{ message_id: string }>("me/messages", {
    method: "POST",
    accessToken: pageToken,
    maxRetries: 0,
    params: {
      recipient: JSON.stringify({ id: recipientPsid }),
      message: JSON.stringify({ text }),
      messaging_type: "RESPONSE",
    },
  });

  return result.message_id;
}
