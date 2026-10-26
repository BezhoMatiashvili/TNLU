import { prisma } from "@/lib/db";
import { decryptToken } from "@/lib/meta/tokenCrypto";

/**
 * The Page token derived from the owner's PERSONAL Facebook login, for DMs.
 *
 * Proven 2026-10-26 by an A/B probe (same app, page and customer, only the token changed): a
 * Page token derived from the System User is refused for non-role customers with code 10 ("Cannot
 * message users who are not admins, developers or testers"), while one derived from the owner's
 * own login gets past that gate (subcode 2018278, "outside of allowed window", for an old
 * customer). LuxBus reached real customers the same way, through Facebook Login.
 *
 * Kept apart from messengerLogin.ts so lib/meta/client.ts can read it without importing the
 * connect flow, which itself imports client.ts.
 */
export const MESSENGER_LOGIN_KEY = "messenger_login";

export type StoredMessengerLogin = {
  pageId: string;
  pageName: string;
  encryptedPageToken: string;
  connectedAt: string;
  connectedBy: string | null;
  /** null = the Page token never expires (expected: it is derived from a long-lived user token). */
  expiresAt: string | null;
  dataAccessExpiresAt: string | null;
  scopes: string[];
};

export async function readMessengerLogin(): Promise<StoredMessengerLogin | null> {
  const row = await prisma.appSetting.findUnique({ where: { key: MESSENGER_LOGIN_KEY } });
  return (row?.value as StoredMessengerLogin | undefined) ?? null;
}

/** The stored personal-login Page token for this page, or null when none is connected. */
export async function getPersonalMessengerPageToken(pageId: string): Promise<string | null> {
  const login = await readMessengerLogin();
  if (!login || login.pageId !== pageId) return null;
  return decryptToken(login.encryptedPageToken);
}
