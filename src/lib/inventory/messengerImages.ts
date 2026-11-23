import { prisma } from "@/lib/db";
import type { BotAction } from "@/lib/bot/llm";
import { MetaApiError } from "@/lib/meta/client";
import { sendMessengerImage, uploadMessengerImageAttachment } from "@/lib/meta/send";
import { getImageBytes, type ProductWithImages } from "@/lib/inventory/images";
import { photoLabel, planImageSends, type PlannedImage } from "@/lib/inventory/botTool";

/** Graph API "Invalid parameter" — what a rejected attachment_id surfaces as. */
const INVALID_PARAMETER_CODE = 100;

async function ensureAttachmentId(pageId: string, imageId: string, forceReupload: boolean): Promise<string> {
  if (!forceReupload) {
    const cached = await prisma.productImage.findUnique({ where: { id: imageId }, select: { metaAttachmentId: true } });
    if (cached?.metaAttachmentId) return cached.metaAttachmentId;
  }
  const image = await getImageBytes(imageId, "full");
  if (!image) throw new Error(`product image ${imageId} no longer exists`);
  const attachmentId = await uploadMessengerImageAttachment(pageId, image.bytes, image.mimeType);
  await prisma.productImage.update({ where: { id: imageId }, data: { metaAttachmentId: attachmentId } });
  return attachmentId;
}

/**
 * Sends one product photo to a PSID, uploading it to Meta first if this photo has never
 * been sent before. A cached attachment id that Meta no longer accepts is replaced by
 * one fresh upload — once, so a genuinely broken upload cannot loop.
 */
export async function sendProductImageToMessenger(
  pageId: string,
  recipientPsid: string,
  imageId: string,
): Promise<{ mid: string; attachmentId: string }> {
  let attachmentId = await ensureAttachmentId(pageId, imageId, false);
  try {
    const mid = await sendMessengerImage(pageId, recipientPsid, attachmentId);
    return { mid, attachmentId };
  } catch (err) {
    // Re-upload ONLY when Meta rejected the request's parameters (code 100 — the class
    // an expired/invalid attachment_id falls into). A transient error (rate limit,
    // unknown) is rethrown, never retried: the send is not idempotent and Meta may have
    // already delivered it — the same rule as maxRetries: 0 in lib/meta/send.ts.
    if (!(err instanceof MetaApiError) || err.code !== INVALID_PARAMETER_CODE) throw err;
    attachmentId = await ensureAttachmentId(pageId, imageId, true);
    const mid = await sendMessengerImage(pageId, recipientPsid, attachmentId);
    return { mid, attachmentId };
  }
}

export type ImageDispatchResult = {
  sent: PlannedImage[];
  failed: { image: PlannedImage; error: string }[];
};

/**
 * Carries out the photo sends a reply turn asked for, AFTER the text reply is committed
 * as sent. Never throws: a photo that fails must not turn a delivered reply into a
 * "failed" attempt (that would misrepresent what the customer saw), so failures are
 * logged and noted on the attempt's errorMessage while its status stays "sent".
 * Each successful send writes its Message row immediately, so a crash between two
 * photos cannot lose the record of one already delivered.
 */
export async function dispatchMessengerImages(args: {
  pageId: string;
  recipientPsid: string;
  conversationId: string;
  replyingToMessageId: string;
  actions: BotAction[];
  catalog: ProductWithImages[];
  alreadySentSkus: Set<string>;
}): Promise<ImageDispatchResult> {
  const result: ImageDispatchResult = { sent: [], failed: [] };
  let planned: PlannedImage[];
  try {
    planned = planImageSends(args.actions, args.catalog, args.alreadySentSkus);
  } catch (err) {
    console.error("[bot] planning product images failed:", err instanceof Error ? err.message : String(err));
    return result;
  }

  for (const image of planned) {
    try {
      const { mid, attachmentId } = await sendProductImageToMessenger(args.pageId, args.recipientPsid, image.imageId);
      const label = photoLabel(image.name, image.sku);
      const rawJson = {
        sentByBot: true,
        productImage: { imageId: image.imageId, productId: image.productId, sku: image.sku, attachmentId },
      };
      // An upsert that forces the sender and the label, not a create: a thread read or an echo
      // can store this photo under Meta's id before this line runs, as a page_human row with no
      // text. A create would then fail on the id and the photo be recorded as not sent — so the
      // next turn would send it again — while the row left behind read as a photo from the owner.
      await prisma.message.upsert({
        where: { messageId: mid },
        create: {
          messageId: mid,
          conversationId: args.conversationId,
          senderId: args.pageId,
          senderType: "page_bot",
          messageText: label,
          createdTime: new Date(),
          rawJson,
        },
        update: { senderType: "page_bot", messageText: label, rawJson },
      });
      result.sent.push(image);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[bot] sending photo of ${image.sku} failed:`, message);
      result.failed.push({ image, error: message });
    }
  }

  if (result.failed.length > 0) {
    const note = result.failed.map((f) => `images: ${f.image.sku}: ${f.error}`).join("; ").slice(0, 1000);
    await prisma.botReplyAttempt
      .update({
        where: {
          channel_replyingToMessageId: { channel: "messenger", replyingToMessageId: args.replyingToMessageId },
        },
        data: { errorMessage: note },
      })
      .catch((err: unknown) =>
        console.error("[bot] could not record image failure:", err instanceof Error ? err.message : String(err)),
      );
  }
  return result;
}
