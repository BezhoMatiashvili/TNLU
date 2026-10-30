import { prisma } from "@/lib/db";

/**
 * The owner's two kill switches for Westore automation, in app_setting so they flip from Settings
 * on a phone — no ssh, no restart. Both are off until switched on.
 *
 *  - westore_send_enabled: orders may be sent to Westore (order page, MCP). A machine must also
 *    have WESTORE_CABINET=1 to talk to the cabinet at all; a send needs both.
 *  - westore_sync_apply: the status sync may change TNLU orders (delivered, cancelled + stock
 *    back). Off, it only reads Westore and records what it would have done.
 */
export const WESTORE_SEND_ENABLED_KEY = "westore_send_enabled";
export const WESTORE_SYNC_APPLY_KEY = "westore_sync_apply";

export type WestoreToggleName = "sendEnabled" | "syncApply";

const KEYS: Record<WestoreToggleName, string> = {
  sendEnabled: WESTORE_SEND_ENABLED_KEY,
  syncApply: WESTORE_SYNC_APPLY_KEY,
};

/** What is stored: who flipped it and when, so a surprise "off" can be traced. */
export type WestoreToggleState = { enabled: boolean; changedAt: string | null; changedBy: string | null };
export type WestoreToggles = Record<WestoreToggleName, WestoreToggleState>;

/** Lenient: a bare `true` counts as on; anything unreadable is off, never on. */
function readState(value: unknown): WestoreToggleState {
  if (value === true) return { enabled: true, changedAt: null, changedBy: null };
  if (!value || typeof value !== "object" || Array.isArray(value)) return { enabled: false, changedAt: null, changedBy: null };
  const v = value as Record<string, unknown>;
  return {
    enabled: v.enabled === true,
    changedAt: typeof v.changedAt === "string" ? v.changedAt : null,
    changedBy: typeof v.changedBy === "string" ? v.changedBy : null,
  };
}

export async function readWestoreToggles(): Promise<WestoreToggles> {
  const rows = await prisma.appSetting.findMany({ where: { key: { in: Object.values(KEYS) } } });
  const byKey = new Map(rows.map((row) => [row.key, row.value]));
  return {
    sendEnabled: readState(byKey.get(KEYS.sendEnabled)),
    syncApply: readState(byKey.get(KEYS.syncApply)),
  };
}

export async function isWestoreSendEnabled(): Promise<boolean> {
  return (await readWestoreToggles()).sendEnabled.enabled;
}

export async function isWestoreSyncApplyEnabled(): Promise<boolean> {
  return (await readWestoreToggles()).syncApply.enabled;
}

export async function saveWestoreToggle(name: WestoreToggleName, enabled: boolean, actor: string): Promise<WestoreToggles> {
  if (!(name in KEYS)) throw new Error(`Unknown Westore toggle "${name}".`);
  const value = { enabled, changedAt: new Date().toISOString(), changedBy: actor };
  await prisma.appSetting.upsert({
    where: { key: KEYS[name] },
    create: { key: KEYS[name], value },
    update: { value },
  });
  return readWestoreToggles();
}
