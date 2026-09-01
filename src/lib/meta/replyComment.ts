import { graphRequest, getPageAccessToken } from "@/lib/meta/client";

/** Replies to a Facebook/Instagram Page-post comment. Returns the new reply comment's id. */
export async function postCommentReply(pageId: string, commentId: string, text: string): Promise<string> {
  const pageToken = await getPageAccessToken(pageId);

  // maxRetries: 0 — same reasoning as sendMessengerMessage: a retried transient
  // error on a non-idempotent post-comment call risks a duplicate public reply.
  const result = await graphRequest<{ id: string }>(`${commentId}/comments`, {
    method: "POST",
    accessToken: pageToken,
    maxRetries: 0,
    params: { message: text },
  });

  return result.id;
}
