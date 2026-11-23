import { prisma } from "@/lib/db";

/**
 * The owner's two switches for learning from his replies, in app_setting so they flip from the
 * lessons page or by chat (the MCP tool set_bot_learning): no ssh, no restart. Same shape as the
 * chat-labels switch (lib/chatLabels/toggle.ts): who flipped it and when.
 *
 *   enabled    the job examines new owner replies and makes cards (scheduler.ts);
 *   autoApply  a card nothing risky was found in goes live without the owner, after a second
 *              model check (run.ts). Owner's decision of 6 Nov: safe lessons automatically, risky
 *              ones wait for his OK.
 *
 * Off when no row was ever written, unlike the chat labels: switching it on is the deliberate
 * start of a paid backfill over the last 14 days, and what it produces is told to customers. An
 * unreadable value is off, never on, for both switches. A server must also opt in with
 * TNLU_BOT_LEARNING=1 before anything runs.
 */
export const BOT_LEARNING_KEY = "bot_learning";

/** The app's Prisma client, or a transaction of it. */
export type ToggleClient = Pick<typeof prisma, "appSetting">;

export type BotLearningToggle = { enabled: boolean; autoApply: boolean; changedAt: string | null; changedBy: string | null };

const OFF: BotLearningToggle = { enabled: false, autoApply: false, changedAt: null, changedBy: null };

/** The stored value as the two switches. `undefined` = no row. Pure. */
export function readToggleValue(value: unknown): BotLearningToggle {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ...OFF };
  const v = value as Record<string, unknown>;
  return {
    enabled: v.enabled === true,
    autoApply: v.autoApply === true,
    changedAt: typeof v.changedAt === "string" ? v.changedAt : null,
    changedBy: typeof v.changedBy === "string" ? v.changedBy : null,
  };
}

/**
 * Whether a lesson may go live without the owner: both switches on. With learning itself off, a
 * run started by hand (scripts/learn-from-owner.ts) still only makes cards.
 */
export function autoApplyAllowed(toggle: Pick<BotLearningToggle, "enabled" | "autoApply">): boolean {
  return toggle.enabled && toggle.autoApply;
}

export async function readBotLearningToggle(client: ToggleClient = prisma): Promise<BotLearningToggle> {
  const row = await client.appSetting.findUnique({ where: { key: BOT_LEARNING_KEY } });
  return readToggleValue(row ? row.value : undefined);
}

export async function isBotLearningEnabled(): Promise<boolean> {
  return (await readBotLearningToggle()).enabled;
}

/** Sets one switch or both; the one not named keeps its value. */
export async function saveBotLearningToggle(
  change: { enabled?: boolean; autoApply?: boolean },
  actor: string,
  client: ToggleClient = prisma,
  now: Date = new Date(),
): Promise<BotLearningToggle> {
  const current = await readBotLearningToggle(client);
  const value = {
    enabled: change.enabled ?? current.enabled,
    autoApply: change.autoApply ?? current.autoApply,
    changedAt: now.toISOString(),
    changedBy: actor,
  };
  await client.appSetting.upsert({
    where: { key: BOT_LEARNING_KEY },
    create: { key: BOT_LEARNING_KEY, value },
    update: { value },
  });
  return readBotLearningToggle(client);
}
