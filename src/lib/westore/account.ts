import { prisma } from "@/lib/db";
import { decryptToken, encryptToken } from "@/lib/meta/tokenCrypto";
import { WestoreError, login, type WestoreSession } from "@/lib/westore/client";

/**
 * The Westore cabinet login, kept in app_setting so the owner can enter it from Settings rather
 * than over SSH. app_setting is readable through the MCP's query_table, so the password is
 * stored as AES-GCM ciphertext (same key as the Meta tokens) and the API token is never stored
 * at all — it lives only in this process's memory and is re-fetched by logging in.
 */
export const WESTORE_ACCOUNT_KEY = "westore_account";

export type StoredWestoreAccount = {
  /** Company ID number (საიდენტიფიკაციო კოდი) used as the login name. */
  idnumber: string;
  encryptedPassword: string;
  /** Westore's own ID for the company, returned by login; sent as user_id on every call. */
  westoreId: string;
  connectedAt: string;
};

/** A problem the owner can fix (wrong password, empty field…) — shown verbatim in the UI. */
export class WestoreAccountError extends Error {}

export async function readWestoreAccount(): Promise<StoredWestoreAccount | null> {
  const row = await prisma.appSetting.findUnique({ where: { key: WESTORE_ACCOUNT_KEY } });
  return (row?.value as StoredWestoreAccount | undefined) ?? null;
}

/**
 * The stored login with its password decrypted, for the cabinet session (cabinet/session.ts) to
 * log in with. The password goes nowhere else: not to a log, an error or a client.
 */
export async function readCabinetCredentials(): Promise<{ idnumber: string; password: string; connectedAt: string } | null> {
  const account = await readWestoreAccount();
  if (!account) return null;
  return { idnumber: account.idnumber, password: decryptToken(account.encryptedPassword), connectedAt: account.connectedAt };
}

type CachedSession = WestoreSession & { forAccount: string; expiresAt: number };
let cachedSession: CachedSession | null = null;

/** When a token without `exp` is assumed stale; a refused token is replaced sooner anyway. */
const FALLBACK_TOKEN_TTL_MS = 30 * 60_000;

function cacheSession(account: StoredWestoreAccount, session: WestoreSession, expiresAt: number | null) {
  cachedSession = {
    ...session,
    // Keyed on the stored row so a reconnect with other credentials never reuses the old token.
    forAccount: `${account.idnumber}|${account.connectedAt}`,
    expiresAt: expiresAt ? expiresAt - 60_000 : Date.now() + FALLBACK_TOKEN_TTL_MS,
  };
}

async function freshSession(account: StoredWestoreAccount): Promise<WestoreSession> {
  const result = await login(account.idnumber, decryptToken(account.encryptedPassword));
  cacheSession(account, result, result.expiresAt);
  return result;
}

/**
 * Runs `call` with a logged-in session, logging in again once if Westore refuses the cached
 * token. Throws WestoreAccountError when no account is connected.
 */
export async function withWestoreSession<T>(call: (session: WestoreSession) => Promise<T>): Promise<T> {
  const account = await readWestoreAccount();
  if (!account) throw new WestoreAccountError("Westore isn't connected yet — enter the cabinet login in Settings.");

  const cached = cachedSession;
  const reusable =
    cached && cached.forAccount === `${account.idnumber}|${account.connectedAt}` && cached.expiresAt > Date.now();
  const session = reusable ? cached : await freshSession(account);
  try {
    return await call(session);
  } catch (err) {
    if (!(err instanceof WestoreError && err.kind === "auth")) throw err;
    cachedSession = null;
    return call(await freshSession(account));
  }
}

/**
 * Checks the login against Westore BEFORE writing anything, so a mistyped password never
 * replaces a working connection.
 */
export async function connectWestore(idnumber: string, password: string): Promise<StoredWestoreAccount> {
  const id = idnumber.trim();
  if (!id) throw new WestoreAccountError("Enter the ID number you log in to the Westore cabinet with.");
  if (!password) throw new WestoreAccountError("Enter the Westore cabinet password.");

  let result: Awaited<ReturnType<typeof login>>;
  try {
    result = await login(id, password);
  } catch (err) {
    // Westore's message for wrong credentials is Georgian ("მონაცემები არ არის სწორი!") and
    // carries no secret, so it is passed through as-is.
    if (err instanceof WestoreError && err.kind !== "network") {
      throw new WestoreAccountError(`Westore refused the login: ${err.message}`);
    }
    throw err;
  }

  const account: StoredWestoreAccount = {
    idnumber: id,
    encryptedPassword: encryptToken(password),
    westoreId: result.westoreId,
    connectedAt: new Date().toISOString(),
  };
  await prisma.appSetting.upsert({
    where: { key: WESTORE_ACCOUNT_KEY },
    create: { key: WESTORE_ACCOUNT_KEY, value: account },
    update: { value: account },
  });
  cacheSession(account, result, result.expiresAt);
  return account;
}

export async function disconnectWestore(): Promise<void> {
  cachedSession = null;
  await prisma.appSetting.deleteMany({ where: { key: WESTORE_ACCOUNT_KEY } });
}
