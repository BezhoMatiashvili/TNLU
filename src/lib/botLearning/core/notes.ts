/**
 * The line the learner's excerpt shows where the owner sent a photo or a file (core/sessions.ts
 * renderRow writes it; core/decide.ts reads it). One constant, so the text the model sees and the
 * text the gate looks for cannot drift apart: a photo has no words in the excerpt, and what an
 * owner's "ამას აქვს ღამის ხედვა" refers to may be the photo.
 */
export const OWNER_ATTACHMENT_NOTE = "[the owner sent a photo or a file]";

/**
 * The line the excerpt shows where the CUSTOMER sent a photo, a voice message, a file or a link
 * (core/sessions.ts renderRow writes it; core/decide.ts reads it). What the owner's answer refers to
 * ("ესეთს აქვს ორმხრივი აუდიო?" under a photo of another camera) is in the attachment, not in any word of
 * the excerpt, so the product the lesson is filed under is not evidenced by it (R2-LEARN-3). A customer's
 * thumbs-up is stored with no text and is shown as this note too.
 */
export const CUSTOMER_ATTACHMENT_NOTE = "[the customer sent a photo, a voice message or a file]";
