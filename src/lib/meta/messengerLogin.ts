import { prisma } from "@/lib/db";
import { graphRequest, MetaApiError } from "@/lib/meta/client";
import { encryptToken } from "@/lib/meta/tokenCrypto";
import {
  MESSENGER_LOGIN_KEY,
  getPersonalMessengerPageToken,
  readMessengerLogin,
  type StoredMessengerLogin,
} from "@/lib/meta/messengerLoginStore";

/** A problem the owner can fix (wrong token pasted, page not ticked…) — shown verbatim in the UI. */
export class MessengerLoginError extends Error {}

type DebugTokenData = {
  app_id?: string;
  type?: string;
  is_valid?: boolean;
  expires_at?: number;
  data_access_expires_at?: number;
  scopes?: string[];
  profile_id?: string;
  error?: { message?: string };
};

function messengerAppConfig() {
  const appId = process.env.META_MESSENGER_APP_ID;
  const appSecret = process.env.META_MESSENGER_APP_SECRET;
  const pageId = process.env.META_PAGE_ID;
  if (!appId || !appSecret || !pageId) {
    throw new Error("META_MESSENGER_APP_ID, META_MESSENGER_APP_SECRET and META_PAGE_ID must all be set in .env.");
  }
  return { appId, appToken: `${appId}|${appSecret}`, appSecret, pageId };
}

async function debugToken(inputToken: string, appToken: string): Promise<DebugTokenData> {
  const result = await graphRequest<{ data: DebugTokenData }>("debug_token", {
    params: { input_token: inputToken },
    accessToken: appToken,
  });
  return result.data;
}

/** Unix seconds → ISO, with Meta's 0 meaning "never". */
function epochToIso(seconds: number | undefined): string | null {
  return seconds ? new Date(seconds * 1000).toISOString() : null;
}

/**
 * Turns the short-lived USER token the owner copies from Graph API Explorer (app TNLU Assistant,
 * permissions pages_show_list + business_management + pages_messaging + pages_manage_metadata)
 * into a non-expiring Page token and stores it encrypted. Every check runs before anything is
 * written, so a bad paste never replaces a working connection.
 */
export async function connectMessengerLogin(userToken: string): Promise<StoredMessengerLogin> {
  const { appId, appToken, appSecret, pageId } = messengerAppConfig();
  const pasted = userToken.trim();

  const pastedInfo = await debugToken(pasted, appToken);
  if (!pastedInfo.is_valid) {
    throw new MessengerLoginError("That token isn't valid any more — generate a fresh one in Graph API Explorer and paste it straight away.");
  }
  if (pastedInfo.app_id !== appId) {
    throw new MessengerLoginError("That token belongs to a different app — in Graph API Explorer set Meta App to TNLU Assistant.");
  }
  if (pastedInfo.type === "PAGE") {
    throw new MessengerLoginError("That's a Page token — in Graph API Explorer switch 'User or Page' back to 'User Token' and copy that one.");
  }
  if (pastedInfo.type !== "USER") {
    throw new MessengerLoginError(`Expected a User token, got a ${pastedInfo.type ?? "unknown"} token.`);
  }

  const longLived = await graphRequest<{ access_token: string }>("oauth/access_token", {
    params: {
      grant_type: "fb_exchange_token",
      client_id: appId,
      client_secret: appSecret,
      fb_exchange_token: pasted,
    },
    accessToken: appToken,
    maxRetries: 0,
  });

  // The page comes from me/accounts, not GET /{page-id}: the latter needs pages_read_engagement,
  // which the Messenger token doesn't carry (Meta answered #100 on 2026-10-26). me/accounts only
  // needs pages_show_list, plus business_management for a page reached through a portfolio.
  type AccountsPage = {
    data?: { id: string; name?: string; access_token?: string }[];
    paging?: { cursors?: { after?: string }; next?: string };
  };
  let page: { id: string; name?: string; access_token?: string } | undefined;
  let after: string | undefined;
  try {
    for (let i = 0; i < 10 && !page; i++) {
      const accounts: AccountsPage = await graphRequest<AccountsPage>("me/accounts", {
        params: { fields: "id,name,access_token", limit: 100, after },
        accessToken: longLived.access_token,
      });
      page = accounts.data?.find((p) => p.id === pageId);
      after = accounts.paging?.next ? accounts.paging.cursors?.after : undefined;
      if (!after) break;
    }
  } catch (err) {
    if (err instanceof MetaApiError) {
      throw new MessengerLoginError(`Couldn't list the pages your login manages (${err.message}).`);
    }
    throw err;
  }
  if (!page?.access_token) {
    throw new MessengerLoginError(
      "Your login doesn't list the TNLU page — when generating the token, add business_management and tick the TNLU page and its business.",
    );
  }

  const pageInfo = await debugToken(page.access_token, appToken);
  if (!pageInfo.is_valid || pageInfo.app_id !== appId || pageInfo.type !== "PAGE" || pageInfo.profile_id !== pageId) {
    throw new MessengerLoginError("Meta returned an unexpected Page token — nothing was saved. Try generating the token again.");
  }
  const scopes = pageInfo.scopes ?? [];
  if (!scopes.includes("pages_messaging")) {
    throw new MessengerLoginError("The token is missing pages_messaging — add it under Permissions in Graph API Explorer and generate again.");
  }

  const me = await graphRequest<{ name?: string }>("me", {
    params: { fields: "name" },
    accessToken: longLived.access_token,
  }).catch(() => ({ name: undefined }));

  const login: StoredMessengerLogin = {
    pageId,
    pageName: page.name ?? pageId,
    encryptedPageToken: encryptToken(page.access_token),
    connectedAt: new Date().toISOString(),
    connectedBy: me.name ?? null,
    expiresAt: epochToIso(pageInfo.expires_at),
    dataAccessExpiresAt: epochToIso(pageInfo.data_access_expires_at),
    scopes,
  };
  await prisma.appSetting.upsert({
    where: { key: MESSENGER_LOGIN_KEY },
    create: { key: MESSENGER_LOGIN_KEY, value: login },
    update: { value: login },
  });
  return login;
}

export type MessengerLoginStatus =
  | { connected: false }
  | {
      connected: true;
      pageName: string;
      connectedAt: string;
      connectedBy: string | null;
      expiresAt: string | null;
      dataAccessExpiresAt: string | null;
      scopes: string[];
      valid: boolean;
      problem: string | null;
    };

/** Status for the settings card. Re-validates the stored token live so a dead one is visible. */
export async function getMessengerLoginStatus(): Promise<MessengerLoginStatus> {
  const login = await readMessengerLogin();
  if (!login) return { connected: false };

  let valid = false;
  let problem: string | null = null;
  try {
    const { appToken } = messengerAppConfig();
    const token = await getPersonalMessengerPageToken(login.pageId);
    const info = token ? await debugToken(token, appToken) : null;
    valid = info?.is_valid === true;
    if (!valid) problem = info?.error?.message ?? "Meta reports this token as invalid — connect again.";
  } catch (err) {
    problem = err instanceof Error ? err.message : String(err);
  }

  return {
    connected: true,
    pageName: login.pageName,
    connectedAt: login.connectedAt,
    connectedBy: login.connectedBy,
    expiresAt: login.expiresAt,
    dataAccessExpiresAt: login.dataAccessExpiresAt,
    scopes: login.scopes,
    valid,
    problem,
  };
}

export async function disconnectMessengerLogin(): Promise<void> {
  await prisma.appSetting.deleteMany({ where: { key: MESSENGER_LOGIN_KEY } });
}

export type GateProbeResult = { passed: boolean; detail: string };

/**
 * Asks Meta whether a real customer can be messaged, without delivering anything: a typing_on
 * to a customer Meta has already refused as non-role (so a pass can't be an admin/tester
 * false positive) who has been quiet for 2+ days (outside the 24h window, so nothing shows).
 * Gated → code 10 with no subcode. Passed → code 10, subcode 2018278 ("outside allowed window").
 */
export async function probeMessengerGate(): Promise<GateProbeResult> {
  const login = await readMessengerLogin();
  if (!login) return { passed: false, detail: "Not connected." };
  const token = await getPersonalMessengerPageToken(login.pageId);
  if (!token) return { passed: false, detail: "Not connected." };

  const blocked = await prisma.botReplyAttempt.findMany({
    where: {
      channel: "messenger",
      status: "blocked_by_meta",
      errorMessage: { contains: "admins, developers or testers" },
      conversationId: { not: null },
    },
    orderBy: { createdAt: "desc" },
    select: { conversationId: true },
    take: 200,
  });
  const conversationIds = [...new Set(blocked.map((b) => b.conversationId!))];
  const quietSince = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);

  for (const conversationId of conversationIds) {
    const conversation = await prisma.conversation.findUnique({
      where: { conversationId },
      select: { participantPsid: true, pageId: true },
    });
    if (!conversation?.participantPsid || conversation.pageId !== login.pageId) continue;
    const recent = await prisma.message.findFirst({
      where: { conversationId, senderType: "customer", createdTime: { gte: quietSince } },
      select: { id: true },
    });
    if (recent) continue;

    try {
      await graphRequest("me/messages", {
        method: "POST",
        accessToken: token,
        maxRetries: 0,
        params: {
          recipient: JSON.stringify({ id: conversation.participantPsid }),
          sender_action: "typing_on",
        },
      });
      return { passed: true, detail: "Meta accepted the request — real customers can be messaged." };
    } catch (err) {
      if (err instanceof MetaApiError && err.code === 10 && err.subcode === 2018278) {
        return { passed: true, detail: "Passed — Meta only refused because that customer's 24h window is closed." };
      }
      if (err instanceof MetaApiError && err.code === 10) {
        return { passed: false, detail: `Still blocked by Meta: ${err.message}` };
      }
      return { passed: false, detail: err instanceof Error ? err.message : String(err) };
    }
  }
  return { passed: false, detail: "No suitable customer to test against (needs one Meta refused before, quiet for 2+ days)." };
}
