import { prisma } from "@/lib/db";
import { graphPaginate, getPageAccessToken, requireEnv } from "@/lib/meta/client";

type CommentFields = {
  id: string;
  from?: { name?: string; id: string };
  message?: string;
  created_time: string;
  parent?: { id: string };
};

type PostFields = {
  id: string;
  comments?: { data: CommentFields[] };
};

const POSTS_PAGE_SIZE = 25;
const COMMENTS_PAGE_SIZE = 50;

export async function syncComments(): Promise<{ recordsSynced: number }> {
  const pageId = requireEnv("META_PAGE_ID");
  const pageToken = await getPageAccessToken(pageId);
  let recordsSynced = 0;

  for await (const postsPage of graphPaginate<PostFields>(`${pageId}/posts`, {
    accessToken: pageToken,
    params: {
      fields: `comments.limit(${COMMENTS_PAGE_SIZE}){id,message,from,created_time,parent}`,
      limit: POSTS_PAGE_SIZE,
    },
  })) {
    for (const post of postsPage) {
      for (const comment of post.comments?.data ?? []) {
        await prisma.comment.upsert({
          where: { commentId: comment.id },
          create: {
            commentId: comment.id,
            postId: post.id,
            pageId,
            parentCommentId: comment.parent?.id ?? null,
            authorId: comment.from?.id ?? null,
            authorName: comment.from?.name ?? null,
            message: comment.message ?? null,
            createdTime: new Date(comment.created_time),
            rawJson: comment,
          },
          update: {
            message: comment.message ?? null,
            rawJson: comment,
          },
        });
        recordsSynced += 1;
      }
    }
  }

  return { recordsSynced };
}
