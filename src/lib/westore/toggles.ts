import { prisma } from "@/lib/db";

/**
 * The owner's kill switches for Westore automation, in app_setting so they flip from Settings
 * on a phone — no ssh, no restart.
 *
 *  - westore_send_enabled: orders may be sent to Westore (order page, MCP). A machine must also
 *    have WESTORE_CABINET=1 to talk to the cabinet at all; a send needs both. Off until switched on.
 *  - westore_sync_apply: the status sync may change TNLU orders (delivered, cancelled + stock
 *    back). Off, it only reads Westore and records what it would have done. Off until switched on.
 *  - setup_video_enabled: a delivered camera's buyer gets the setup video on Messenger
 *    (setupVideo.ts). On until switched off: the owner asked for it (2026-10-31), so the
 *    default is the behaviour they ordered, and this is only the way to stop it.
 */
export const WESTORE_SEND_ENABLED_KEY = "westore_send_enabled";
export const WESTORE_SYNC_APPLY_KEY = "westore_sync_apply";
export const SETUP_VIDEO_ENABLED_KEY = "setup_video_enabled";

export type WestoreToggleName = "sendEnabled" | "syncApply" | "setupVideo";

const KEYS: Record<WestoreToggleName, string> = {
  sendEnabled: WESTORE_SEND_ENABLED_KEY,
  syncApply: WESTORE_SYNC_APPLY_KEY,
  setupVideo: SETUP_VIDEO_ENABLED_KEY,
};

/** What a switch is when no row was ever written. */
const ON_WHEN_UNSET: Record<WestoreToggleName, boolean> = { sendEnabled: false, syncApply: false, setupVideo: true };

/** What is stored: who flipped it and when, so a surprise "off" can be traced. */
export type WestoreToggleState = { enabled: boolean; changedAt: string | null; changedBy: string | null };
export type WestoreToggles = Record<WestoreToggleName, WestoreToggleState>;

/** Lenient: a bare `true` counts as on; no row is the switch's default; anything unreadable is off, never on. */
function readState(value: unknown, onWhenUnset: boolean): WestoreToggleState {
  if (value === undefined) return { enabled: onWhenUnset, changedAt: null, changedBy: null };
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
    sendEnabled: readState(byKey.get(KEYS.sendEnabled), ON_WHEN_UNSET.sendEnabled),
    syncApply: readState(byKey.get(KEYS.syncApply), ON_WHEN_UNSET.syncApply),
    setupVideo: readState(byKey.get(KEYS.setupVideo), ON_WHEN_UNSET.setupVideo),
  };
}

export async function isWestoreSendEnabled(): Promise<boolean> {
  return (await readWestoreToggles()).sendEnabled.enabled;
}

export async function isWestoreSyncApplyEnabled(): Promise<boolean> {
  return (await readWestoreToggles()).syncApply.enabled;
}

export async function isSetupVideoEnabled(): Promise<boolean> {
  return (await readWestoreToggles()).setupVideo.enabled;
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
