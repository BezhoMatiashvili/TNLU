import { prisma } from "@/lib/db";

/**
 * The owner's switch for the automatic chat labels (scheduler.ts), in app_setting so it flips
 * by chat with the MCP tool set_chat_labeling: no ssh, no restart. Same shape as the Westore
 * switches (lib/westore/toggles.ts): who flipped it and when, so a surprise "off" can be traced.
 *
 * On when no row was ever written: the owner asked for every chat to be labelled, and a server
 * must still opt in with TNLU_CHAT_LABELS=1 before anything runs. An unreadable value is off,
 * never on: the job spends the OpenRouter balance the customer bot runs on.
 */
export const CHAT_LABELS_ENABLED_KEY = "chat_labels_enabled";

/** The app's Prisma client, or a transaction of it. */
export type ToggleClient = Pick<typeof prisma, "appSetting">;

export type ChatLabelsToggle = { enabled: boolean; changedAt: string | null; changedBy: string | null };

/** The stored value as a switch. `undefined` = no row. Pure. */
export function readToggleValue(value: unknown): ChatLabelsToggle {
  if (value === undefined) return { enabled: true, changedAt: null, changedBy: null };
  if (value === true) return { enabled: true, changedAt: null, changedBy: null };
  if (!value || typeof value !== "object" || Array.isArray(value)) return { enabled: false, changedAt: null, changedBy: null };
  const v = value as Record<string, unknown>;
  return {
    enabled: v.enabled === true,
    changedAt: typeof v.changedAt === "string" ? v.changedAt : null,
    changedBy: typeof v.changedBy === "string" ? v.changedBy : null,
  };
}

export async function readChatLabelsToggle(client: ToggleClient = prisma): Promise<ChatLabelsToggle> {
  const row = await client.appSetting.findUnique({ where: { key: CHAT_LABELS_ENABLED_KEY } });
  return readToggleValue(row ? row.value : undefined);
}

export async function isChatLabelsEnabled(): Promise<boolean> {
  return (await readChatLabelsToggle()).enabled;
}

export async function saveChatLabelsToggle(enabled: boolean, actor: string, client: ToggleClient = prisma): Promise<ChatLabelsToggle> {
  const value = { enabled, changedAt: new Date().toISOString(), changedBy: actor };
  await client.appSetting.upsert({
    where: { key: CHAT_LABELS_ENABLED_KEY },
    create: { key: CHAT_LABELS_ENABLED_KEY, value },
    update: { value },
  });
  return readChatLabelsToggle(client);
}
