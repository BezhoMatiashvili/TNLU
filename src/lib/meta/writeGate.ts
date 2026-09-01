import { prisma } from "@/lib/db";

const DB_TOGGLE_KEY = "ads_write_enabled";

export class WritesDisabledError extends Error {
  constructor(reason: string) {
    super(`Ads writes are disabled: ${reason}`);
    this.name = "WritesDisabledError";
  }
}

/**
 * Dual kill-switch: both the ADS_WRITE_ENABLED env var AND the
 * app_setting.ads_write_enabled DB toggle must independently be true.
 * Only called on the confirm=true path — a preview never needs writes armed.
 */
export async function assertWritesEnabled(): Promise<void> {
  if (process.env.ADS_WRITE_ENABLED !== "true") {
    throw new WritesDisabledError("ADS_WRITE_ENABLED env var is not \"true\".");
  }
  const row = await prisma.appSetting.findUnique({ where: { key: DB_TOGGLE_KEY } });
  if (row?.value !== true) {
    throw new WritesDisabledError(`app_setting.${DB_TOGGLE_KEY} is not enabled in the DB.`);
  }
}

type LogWriteInput = {
  actor: string;
  actionType: string;
  targetType: string;
  targetId: string;
  adAccountId: string;
  requestedPayload: unknown;
  previousValue?: unknown;
  newValue?: unknown;
  metaResponse?: unknown;
  status: "preview" | "success" | "error";
  dryRun: boolean;
  confirmed: boolean;
  errorMessage?: string;
};

export async function logWriteAction(entry: LogWriteInput) {
  await prisma.writeActionLog.create({
    data: {
      actor: entry.actor,
      actionType: entry.actionType,
      targetType: entry.targetType,
      targetId: entry.targetId,
      adAccountId: entry.adAccountId,
      requestedPayload: entry.requestedPayload as never,
      previousValue: (entry.previousValue ?? null) as never,
      newValue: (entry.newValue ?? null) as never,
      metaResponse: (entry.metaResponse ?? null) as never,
      status: entry.status,
      dryRun: entry.dryRun,
      confirmed: entry.confirmed,
      errorMessage: entry.errorMessage ?? null,
    },
  });
}
