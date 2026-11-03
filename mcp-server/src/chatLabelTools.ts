import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CATEGORY_TEXT, CHAT_CATEGORIES, CHAT_FLAGS, FLAG_TEXT } from "../../src/lib/chatLabels/categories";
import { listChatLabels, summarizeChatLabels } from "../../src/lib/chatLabels/read";
import { readChatLabelsToggle, saveChatLabelsToggle, type ChatLabelsToggle } from "../../src/lib/chatLabels/toggle";
import { errorResult, textResult } from "./result.js";

/**
 * list_chat_labels / summarize_chat_labels: what each finished Messenger chat was, as the
 * chat-labels job (src/lib/chatLabels/label.ts) stored it. Reads the database only (read.ts).
 * set_chat_labeling: the owner's on/off switch for that job (toggle.ts), previewed first like
 * every other write. The descriptions are built from the shared contract (categories.ts), so they
 * can't drift from what the job writes.
 */

const CATEGORIES = CHAT_CATEGORIES.map((c) => `${c} — ${CATEGORY_TEXT[c].meaning}`).join(" ");
const FLAGS = CHAT_FLAGS.map((f) => `${f} (${FLAG_TEXT[f].toLowerCase()})`).join(", ");
const SALES_RULE =
  "Sale stages come from the chat's real orders, never from the model: sale_booked is a pending order (booked, NOT sold), " +
  "only sale_delivered is sold (cash collected) — report them separately. The other categories are Jev's reading of the chat.";
const TIMING =
  "A label is about the chat's latest conversation: a message after 14+ quiet days starts a new one, only orders booked " +
  "in it set the sale stage, and earlierOrders lists the customer's orders from before. A chat is labelled once it has " +
  "been quiet for 24 hours, and again when the customer writes later. Dates are Tbilisi days (YYYY-MM-DD) of the chat's " +
  "last message. Test chats are left out.";

const day = (what: string) => z.string().optional().describe(`${what} Tbilisi day, YYYY-MM-DD, of the chat's last message (inclusive).`);

const onOff = (enabled: boolean) => (enabled ? "on" : "off");

export type SetChatLabelingDeps = {
  read: () => Promise<ChatLabelsToggle>;
  save: (enabled: boolean, actor: string) => Promise<ChatLabelsToggle>;
};

const DEFAULT_DEPS: SetChatLabelingDeps = { read: () => readChatLabelsToggle(), save: (enabled, actor) => saveChatLabelsToggle(enabled, actor) };

/**
 * set_chat_labeling. Without confirm: what would change, nothing written. With confirm: the
 * switch is written even when it already reads that way, so the owner's decision is on record
 * (a missing row reads as on). Exported for tests.
 */
export async function setChatLabeling(args: { enabled: boolean; confirm?: boolean }, deps: SetChatLabelingDeps = DEFAULT_DEPS) {
  const before = await deps.read();
  const change = `${onOff(before.enabled)} → ${onOff(args.enabled)}`;
  if (!args.confirm) {
    return {
      applied: false as const,
      change,
      ...(before.enabled === args.enabled ? { already: `Labelling is already ${onOff(args.enabled)}.` } : {}),
      lastChange: before.changedBy ? { by: before.changedBy, at: before.changedAt } : null,
      note:
        "PREVIEW ONLY: the switch did not change. " +
        (args.enabled
          ? "On spends the OpenRouter balance the customer bot runs on (a fraction of a cent a chat). "
          : "Off stops the job from its next run (every 15 min), no restart. ") +
        "Call again with confirm:true once the owner approves.",
    };
  }
  const after = await deps.save(args.enabled, "mcp");
  return { applied: true as const, change: `${onOff(before.enabled)} → ${onOff(after.enabled)}`, changedAt: after.changedAt, changedBy: after.changedBy };
}

export function registerChatLabelTools(server: McpServer): void {
  server.registerTool(
    "list_chat_labels",
    {
      description:
        "What each finished Messenger chat was, newest first: conversationId, the customer's name, category, flags, the " +
        `camera asked about (productInterest), the last message (Tbilisi time) and the chat's order numbers. Categories: ${CATEGORIES} ` +
        `${SALES_RULE} Flags, several per chat: ${FLAGS}. ${TIMING} Filter by category, flag, since/until; limit ≤ 100 ` +
        "(default 30). get_conversation reads a chat's messages.",
      inputSchema: {
        category: z.enum(CHAT_CATEGORIES).optional(),
        flag: z.enum(CHAT_FLAGS).optional(),
        since: day("First"),
        until: day("Last"),
        limit: z.number().int().min(1).max(100).optional(),
      },
    },
    async (args) => {
      try {
        return textResult(await listChatLabels(args));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "summarize_chat_labels",
    {
      description:
        "How the finished Messenger chats of a period ended: counts by category and by flag, the 10 latest issues (the issue " +
        "category, or a buyer who reported a problem) and the 10 latest hot leads (wanted to buy, no order saved: worth a " +
        "follow-up), whether automatic labelling is switched on (labelling), and when the labels were last updated (lastRun). " +
        `Default: the last 30 Tbilisi days (days: N, or since/until). Categories: ${CATEGORIES} ${SALES_RULE} ${TIMING}`,
      inputSchema: {
        since: day("First"),
        until: day("Last"),
        days: z.number().int().min(1).max(730).optional().describe("Days back from until (or today), today included. Default 30."),
      },
    },
    async (args) => {
      try {
        return textResult(await summarizeChatLabels(args));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "set_chat_labeling",
    {
      description:
        "Switch the automatic chat labels on or off: the job that labels every finished Messenger chat with Jev every 15 " +
        "minutes, paid from the OpenRouter balance the customer bot runs on (a fraction of a cent a chat; it stops by itself " +
        "above the bot's credit floor). Off takes effect from the next run, no restart; labels already written stay. It runs only " +
        "on a server started with TNLU_CHAT_LABELS=1. Switch it on only when the owner asks. Previews first: confirm:true " +
        "applies; applied:true is the only proof it changed.",
      inputSchema: {
        enabled: z.boolean().describe("true = labelling on, false = off."),
        confirm: z.boolean().optional().describe("false/omitted = preview only (nothing changes). true = apply, after the owner approved."),
      },
    },
    async (args) => {
      try {
        return textResult(await setChatLabeling(args));
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}
