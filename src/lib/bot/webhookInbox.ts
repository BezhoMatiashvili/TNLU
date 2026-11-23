import { prisma } from "@/lib/db";
import { scheduleBurstReply } from "@/lib/bot/replyQueue";
import { replyToComment } from "@/lib/bot/reply";
import { captureFromWebhook, mediaEnabled } from "@/lib/bot/media";
import { ownerRulesEnabled } from "@/lib/bot/pageRows";
import { readSwitch } from "@/lib/bot/switches";
import { getPageAccessToken, graphRequest } from "@/lib/meta/client";
import { parseCreatedTime, type MessengerAttachment, type MessengerEvent, type FeedChangeValue } from "@/lib/meta/webhook";

export type { MessengerAttachment };

type ConversationLookup = {
  data?: { id: string; updated_time?: string; snippet?: string; unread_count?: number }[];
};

/**
 * Resolve the `t_xxx` conversation for a PSID we have never seen, so a stranger's very
 * first message can be answered by the webhook instead of waiting for the poller.
 *
 * This is the case that used to be handed to the sync, on the reasoning that the webhook
 * payload carries only the PSID and looking the thread up would be a guess. It is not a
 * guess: the /conversations edge takes a `user_id` filter and returns that participant's
 * thread directly. And the cost of not doing it was the worst possible distribution of
 * waiting — a first-time customer who has just clicked a paid ad is precisely the one
 * with no Conversation row, so the highest-value message in the inbox was the one left
 * for a sync pass measured at 42-47 minutes, while every returning customer got an answer
 * in seconds.
 *
 * Returns null on any failure, which lands the caller back on exactly the old behaviour:
 * the poller picks the conversation up on its next pass. A first reply that is late has
 * to stay possible; a webhook that throws does not.
 */
async function resolveNewConversation(pageId: string, psid: string): Promise<string | null> {
  try {
    const pageToken = await getPageAccessToken(pageId);
    const found = await graphRequest<ConversationLookup>(`${pageId}/conversations`, {
      accessToken: pageToken,
      params: { user_id: psid, fields: "updated_time,snippet,unread_count", limit: 1 },
    });

    const conversation = found.data?.[0];
    if (!conversation?.id) return null;

    // Mirrors conversationsSync's upsert so a later sync pass updates this row rather
    // than creating a second one for the same thread. participantName is left null on
    // purpose: it is not in this payload, and the sync fills it in from participants.
    await prisma.conversation.upsert({
      where: { conversationId: conversation.id },
      create: {
        conversationId: conversation.id,
        pageId,
        participantName: null,
        participantPsid: psid,
        updatedTime: conversation.updated_time ? new Date(conversation.updated_time) : new Date(),
        unreadCount: conversation.unread_count ?? 0,
        snippet: conversation.snippet ?? null,
        botEnabled: true,
        rawJson: conversation as never,
      },
      update: { participantPsid: psid },
    });
    return conversation.id;
  } catch (err) {
    console.warn(
      `[webhook] could not resolve a conversation for new participant ${psid}, leaving it to the poller:`,
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
}

const ATTACHMENT_LABELS: Record<string, string> = {
  image: "ფოტო",
  video: "ვიდეო",
  audio: "ხმოვანი შეტყობინება",
  file: "ფაილი",
  location: "ლოკაცია",
};

/**
 * The text stored and answered for a customer message that has none. Before this, a message
 * without text was dropped before it was even stored, so a customer who sent only a photo, a
 * voice note or a location got no answer at all (6 chats, 26 Oct–3 Nov, one of them a booked
 * customer). The bot cannot see or hear the content and the text says so, so it asks for the
 * question in writing instead of guessing. Stickers — the thumbs-up "like" among them — close
 * a conversation rather than ask anything, so they still get no reply.
 */
export function attachmentPlaceholder(attachments: MessengerAttachment[] | null | undefined): string | null {
  const real = (attachments ?? []).filter((a) => a?.payload?.sticker_id == null);
  if (real.length === 0) return null;
  const links = real.filter((a) => !ATTACHMENT_LABELS[a.type ?? ""]);
  const kinds = [...new Set(real.filter((a) => ATTACHMENT_LABELS[a.type ?? ""]).map((a) => ATTACHMENT_LABELS[a.type!]))];
  // Georgian on purpose: this text is the customer's message, and Georgian script is what keeps the
  // reply language Georgian (detectReplyLanguage). Phrased as an instruction and never naming "the
  // bot", so a model that echoes part of it still says nothing about an internal system.
  const parts: string[] = [];
  if (kinds.length > 0) parts.push(`მომხმარებელმა გამოგზავნა: ${kinds.join(", ")}; შინაარსი არ ჩანს — სთხოვეთ, კითხვა ტექსტით მოგწეროთ`);
  for (const link of links) {
    const what = (link.title || link.payload?.title || link.payload?.url || "").slice(0, 200);
    parts.push(`მომხმარებელმა გააზიარა ბმული${what ? `: ${what}` : ""}; ბმული არ იხსნება — სთხოვეთ, დაწეროს, რა აინტერესებს`);
  }
  return `[${parts.join("; ")}]`;
}

/**
 * What became of one echo; stored with it in page_echo.
 *  stored: a page_human row was created.            exists: the message was already in the database.
 *  own_app: one of our own apps sent it.            known_bot: the reply log already has it as the bot's.
 *  unknown_chat: no conversation for this customer. not_configured: our own app ids are not set.
 *  log_only: BOT_ECHO_INGEST=log.
 */
export type EchoOutcome = "stored" | "exists" | "own_app" | "known_bot" | "unknown_chat" | "not_configured" | "log_only";

export type EchoRecord = {
  messageId: string;
  conversationId: string | null;
  appId: string | null;
  metadata: string | null;
  hasText: boolean;
  attachments: number;
  outcome: EchoOutcome;
  /** Meta's own timestamp of the message. */
  sentAt: Date | null;
};

export type EchoMessageRow = {
  messageId: string;
  conversationId: string;
  pageId: string;
  /** "" for a message that is only a photo or a file. */
  text: string;
  createdTime: Date;
  event: MessengerEvent;
};

/** Everything handlePageEcho touches outside itself — fakes in webhookInbox.test.ts, the database in the app. */
export type EchoDeps = {
  /** BOT_ECHO_INGEST: "on" (default), "log" (record the echo, store no message), "off" (ignore echoes, as before). */
  mode(): "on" | "log" | "off";
  /** The ids of the apps this code sends through, or null when they are not all known. */
  ownAppIds(): string[] | null;
  findConversationId(pageId: string, psid: string): Promise<string | null>;
  /** The reply log already holds this message id as something the bot sent. */
  isBotReply(messageId: string): Promise<boolean>;
  /**
   * Records the echo's photos and voice notes and starts understanding them (lib/bot/media.ts). Asked
   * right before storeMessage, so that anything that sees the row sees its media. Optional, and it
   * never costs the message: a throw is logged and the row is stored all the same.
   */
  captureMedia?(a: { conversationId: string; event: MessengerEvent }): Promise<void>;
  /** Creates the Page's message row unless one exists under this id. Never changes an existing row. True when it created one. */
  storeMessage(row: EchoMessageRow): Promise<boolean>;
  logEcho(record: EchoRecord): Promise<void>;
  schedule(conversationId: string): Promise<void>;
};

/**
 * "off" for any off spelling (0, off, false, no); "log" for "log", and also for everything else while
 * BOT_OWNER_RULES is off: that switch is the way back to the world as it was before the owner's messages
 * were read, and in that world no Page row reaches the database seconds after it was sent (see
 * pageRows.ts ownerRulesEnabled). "log" and not "off" because the page_echo record is the only way to
 * learn whether Meta echoes its own automatic lines, and it stores no message and schedules nothing.
 *
 * Anything it does not know ("disabled") is on, like the other switches' defaults, and is said once by
 * readSwitch: this one used to read its value its own way, so a typo left the echoes on and the boot line
 * said BOT_ECHO_INGEST=on while the operator believed they were off.
 */
function echoMode(): "on" | "log" | "off" {
  const value = (process.env.BOT_ECHO_INGEST ?? "").trim().toLowerCase();
  if (value === "log") return "log";
  if (!readSwitch("BOT_ECHO_INGEST", true, process.env, "log")) return "off";
  return ownerRulesEnabled() ? "on" : "log";
}

/**
 * The apps whose echoes are the bot's own messages. Null unless every app this process sends
 * through is known: the first app always, and "TNLU Assistant" whenever it is set up to send
 * (lib/meta/client.ts getMessengerPageAccessToken).
 */
function configuredOwnAppIds(): string[] | null {
  const original = process.env.META_APP_ID?.trim();
  const messenger = process.env.META_MESSENGER_APP_ID?.trim();
  const messengerSends = Boolean(process.env.META_MESSENGER_APP_SECRET || process.env.META_MESSENGER_SYSTEM_USER_TOKEN);
  if (!original || (messengerSends && !messenger)) return null;
  return [original, ...(messenger ? [messenger] : [])];
}

export const defaultEchoDeps: EchoDeps = {
  mode: echoMode,
  ownAppIds: configuredOwnAppIds,
  async findConversationId(pageId, psid) {
    const known = await prisma.conversation.findFirst({
      where: { pageId, participantPsid: psid },
      select: { conversationId: true },
    });
    return known?.conversationId ?? null;
  },
  async isBotReply(messageId) {
    const attempt = await prisma.botReplyAttempt.findFirst({ where: { sentMessageId: messageId }, select: { id: true } });
    return attempt !== null;
  },
  async captureMedia({ conversationId, event }) {
    // A person's photo or voice note from the Page inbox. The bot's own sends were ruled out before
    // this point (our apps' ids, the reply log), and media.ts still checks the rows on its own.
    await captureFromWebhook({ event, conversationId, senderType: "page_human" });
  },
  async storeMessage(row) {
    // INSERT … ON CONFLICT DO NOTHING: an upsert with an empty update, plus the one thing an
    // upsert cannot say — whether the row was new. An existing row is never touched: it may be the
    // bot's own page_bot row, and writing this event over its rawJson would erase the `fallback`
    // mark that keeps an apology out of the history.
    const created = await prisma.message.createMany({
      data: [
        {
          messageId: row.messageId,
          conversationId: row.conversationId,
          senderId: row.pageId,
          senderType: "page_human",
          messageText: row.text,
          createdTime: row.createdTime,
          rawJson: row.event as never,
        },
      ],
      skipDuplicates: true,
    });
    return created.count > 0;
  },
  async logEcho(record) {
    // One record per message. Both apps deliver every event within the same moment, so this is an
    // insert that gives way: two upserts of the same new key race each other into a unique-key
    // error. The first record stands, except that "stored" always wins: whichever of the two
    // deliveries writes first, the record says what became of the echo.
    const created = await prisma.pageEcho.createMany({ data: [record], skipDuplicates: true });
    if (created.count === 0 && record.outcome === "stored") {
      await prisma.pageEcho.updateMany({
        where: { messageId: record.messageId },
        data: { outcome: "stored", conversationId: record.conversationId },
      });
    }
  },
  schedule: scheduleBurstReply,
};

/**
 * Handles the echo of a message the Page sent: this is how what the owner types in the Page inbox
 * reaches the bot within a second, instead of with the next sync a minute or two later.
 *
 * It must only ever store what somebody else sent. Our own sends come back as echoes too, and one
 * stored as page_human before its sender has written its own row would read as the owner speaking:
 * a photo the bot has just sent would be re-sent, an apology recorded as failed. So it fails
 * closed — nothing is stored unless the ids of our own apps are known and this echo's app is not
 * one of them — and it never creates a conversation: a chat the database has not seen has no burst
 * for an owner message to answer, and looking it up would cost a Graph call and switch the bot on
 * for a thread the Page opened.
 *
 * Returns the outcome, or null when the event is not an echo this handles at all.
 */
export async function handlePageEcho(pageId: string, event: MessengerEvent, deps: EchoDeps = defaultEchoDeps): Promise<EchoOutcome | null> {
  const mid = event.message?.mid;
  // On an echo the Page is the SENDER and the customer the recipient.
  if (!event.message?.is_echo || !mid || event.sender?.id !== pageId) return null;
  const mode = deps.mode();
  if (mode === "off") return null;

  const psid = event.recipient?.id ?? null;
  const typed = event.message.text;
  const text = typed?.trim() ? typed : "";
  const attachments = event.message.attachments ?? [];
  const appId = event.message.app_id === undefined || event.message.app_id === null ? null : String(event.message.app_id);
  const sentAt = event.timestamp ? new Date(event.timestamp) : null;

  const decide = async (): Promise<{ outcome: EchoOutcome; conversationId: string | null }> => {
    const ownAppIds = deps.ownAppIds();
    if (!ownAppIds) return { outcome: "not_configured", conversationId: null };
    if (appId !== null && ownAppIds.includes(appId)) return { outcome: "own_app", conversationId: null };
    if (await deps.isBotReply(mid)) return { outcome: "known_bot", conversationId: null };
    const found = psid ? await deps.findConversationId(pageId, psid) : null;
    if (!found) return { outcome: "unknown_chat", conversationId: null };
    if (mode === "log") return { outcome: "log_only", conversationId: found };
    // Before the row, never after: a claim that finds the message must find its media rows too.
    if (attachments.length > 0) {
      try {
        await deps.captureMedia?.({ conversationId: found, event });
      } catch (err) {
        console.error("[webhook] could not record an echo's photos or voice notes:", err instanceof Error ? err.message : String(err));
      }
    }
    const created = await deps.storeMessage({
      messageId: mid,
      conversationId: found,
      pageId,
      text,
      createdTime: sentAt ?? new Date(),
      event,
    });
    return { outcome: created ? "stored" : "exists", conversationId: found };
  };
  const { outcome, conversationId } = await decide();

  // The record is for telling the apps apart later (which app id the Page inbox and Meta's
  // automations send under is only known from real echoes). It must never cost the message: a
  // failure here is logged and the owner's reply still reaches the bot.
  await deps
    .logEcho({
      messageId: mid,
      conversationId,
      appId,
      metadata: event.message.metadata ?? null,
      hasText: text !== "",
      attachments: attachments.length,
      outcome,
      sentAt,
    })
    .catch((err: unknown) => console.error("[webhook] could not record a page echo:", err instanceof Error ? err.message : String(err)));

  // Only the delivery that stored the row: the other app's copy of the same echo changes nothing.
  // The claim this starts is where the owner's reply collapses the burst it answered.
  if (outcome === "stored" && conversationId) await deps.schedule(conversationId);
  return outcome;
}

/**
 * Handles one Messenger webhook messaging event: writes the Message row and replies
 * immediately — this is what makes a reply go out in seconds instead of waiting on the
 * next poll tick. A participant we have never seen is resolved first (see
 * resolveNewConversation); only if that fails is the message left to the poller.
 */
export async function handleMessengerEvent(pageId: string, event: MessengerEvent): Promise<void> {
  // The Page's own message, echoed back. Before anything below reads the event as a customer's:
  // on an echo the sender is the Page, and one that carries only a photo has no text — read as a
  // customer's event it would be dropped at the first check, without a trace.
  if (event.message?.is_echo) {
    await handlePageEcho(pageId, event);
    return;
  }

  const psid = event.sender?.id;
  const mid = event.message?.mid;
  const typed = event.message?.text;
  // Read before the text check: what the attachments are is known here whether or not the
  // customer also typed something.
  const attachments = event.message?.attachments ?? [];
  const text = typed?.trim() ? typed : attachmentPlaceholder(attachments);
  // A message with nothing to answer is only stickers (the thumbs-up "like" among them). With media
  // on it still gets its marker row below: the sync later stores that message with no text, and
  // without the marker every like would cost a Graph read to find out it was a like. With media off
  // it ends here, as it always did.
  const stickerOnly = !text && attachments.length > 0 && mediaEnabled();
  if (!psid || !mid || (!text && !stickerOnly)) return;
  if (event.recipient?.id !== pageId) return;

  const known = await prisma.conversation.findFirst({
    where: { pageId, participantPsid: psid },
    select: { conversationId: true },
  });
  // A like from somebody the database has never seen is not worth a Graph lookup, nor a new
  // conversation: only a message with something to answer resolves a stranger.
  const conversationId = known?.conversationId ?? (text ? await resolveNewConversation(pageId, psid) : null);
  if (!conversationId) return;

  // Before the row, never after: a claim that finds the message must find its photos and voice notes
  // too, or it would answer "please type it" to a voice note that is being transcribed right now.
  // One event is delivered by both apps; only the delivery that writes the rows starts the job.
  if (attachments.length > 0) {
    try {
      await captureFromWebhook({ event, conversationId, senderType: "customer" });
    } catch (err) {
      // It never throws by contract; this is for the day that contract slips. The message still gets its answer.
      console.error("[webhook] could not record a customer's photos or voice notes:", err instanceof Error ? err.message : String(err));
    }
  }
  if (!text) return;

  // senderType is set only on create, same as conversationsSync.ts's message upsert —
  // a duplicate webhook delivery (Meta retries when the ack is slow) must never
  // downgrade a row a poll tick may have already classified.
  await prisma.message.upsert({
    where: { messageId: mid },
    create: {
      messageId: mid,
      conversationId: conversationId,
      senderId: psid,
      senderType: "customer",
      messageText: text,
      createdTime: event.timestamp ? new Date(event.timestamp) : new Date(),
      rawJson: event as never,
    },
    update: { messageText: text, rawJson: event as never },
  });

  // Does not reply here — it starts (or restarts) the conversation's quiet window and
  // returns in milliseconds. A customer typing word by word re-arms the same timer with
  // each message, so all of it is answered once, together. The 10-30s model turn no longer
  // runs inside this webhook's after() callback either.
  await scheduleBurstReply(conversationId);
}

/**
 * Handles one `feed` webhook change for a new Page-post comment: upserts the Comment
 * row (same shape as commentsSync.ts) and replies immediately via the existing
 * replyToComment, which already gates on botEnabled and dedupes via BotReplyAttempt.
 */
export async function handleFeedCommentEvent(pageId: string, value: FeedChangeValue): Promise<void> {
  if (value.item !== "comment" || value.verb !== "add") return;
  const commentId = value.comment_id;
  const postId = value.post_id;
  if (!commentId || !postId) return;
  if (value.from?.id === pageId) return; // the bot's own ack reply, echoed back — never re-process

  await prisma.comment.upsert({
    where: { commentId },
    create: {
      commentId,
      postId,
      pageId,
      parentCommentId: value.parent_id ?? null,
      authorId: value.from?.id ?? null,
      authorName: value.from?.name ?? null,
      message: value.message ?? null,
      createdTime: parseCreatedTime(value.created_time),
      rawJson: value as never,
    },
    update: { message: value.message ?? null, rawJson: value as never },
  });

  await replyToComment(commentId);
}
