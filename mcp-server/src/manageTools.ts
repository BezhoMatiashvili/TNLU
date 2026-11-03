import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import * as ads from "../../src/lib/meta/adsManage";
import * as shop from "./shopManage.js";
import { readLiveStatus } from "./delivery.js";
import { errorResult, textResult } from "./result.js";

/**
 * Tools for running TNLU's ads and shop by chat, beyond the original pause/resume/budget set:
 * build and edit whole Messenger campaigns, message customers, answer comments, personal prices,
 * product photos and the Page's details. Ad writes call src/lib/meta/adsManage.ts directly (same
 * scope guard, kill-switches and write_action_log as the dashboard), so they need no app rebuild.
 */

const ACTOR = { actor: "mcp" };
const PREVIEW_NOTE = "PREVIEW ONLY — nothing was changed. Show the owner what will happen, then call again with confirm:true to apply it.";

function shaped(data: unknown, extra: Record<string, unknown> = {}) {
  const status = (data as { status?: string } | null)?.status;
  if (status === "preview") return textResult({ applied: false, note: PREVIEW_NOTE, ...(data as object), ...extra });
  if (status === "success") return textResult({ applied: true, ...(data as object), ...extra });
  return textResult({ ...(data as object), ...extra });
}

function run<A>(fn: (args: A) => Promise<unknown>) {
  return async (args: A) => {
    try {
      return shaped(await fn(args));
    } catch (err) {
      return errorResult(err);
    }
  };
}

const confirm = z.boolean().optional().describe("false/omitted = preview only (nothing changes). true = apply, after the owner approved the preview.");
const cents = (what: string) =>
  z.number().int().positive().describe(`${what} in US cents (the ad account bills in USD, not lari): 300 = $3.00.`);
const level = z.enum(["campaign", "adset", "ad"]);

const audience = {
  countries: z.array(z.string().length(2)).optional().describe('ISO country codes; default ["GE"] when no cities/regions are given.'),
  cities: z
    .array(z.object({ key: z.string(), radiusKm: z.number().int().min(10).max(80).optional() }))
    .optional()
    .describe("City keys from search_ad_targeting (e.g. Tbilisi), optional radius in km. Replaces the whole location list."),
  regions: z.array(z.string()).optional().describe("Region keys from search_ad_targeting. Replaces the whole location list."),
  ageMin: z.number().int().min(18).max(65).optional(),
  ageMax: z.number().int().min(18).max(65).optional(),
  gender: z.enum(["all", "men", "women"]).optional(),
  placements: z
    .enum(["advantage", "facebook_only"])
    .optional()
    .describe("facebook_only = Facebook feed, reels, stories, marketplace (Instagram brought TNLU no chats). advantage = everywhere Meta chooses."),
  advantageAudience: z
    .boolean()
    .optional()
    .describe("true = Meta's Advantage+ audience: ages/gender become suggestions Meta may go beyond. false (default for new) = hard limits."),
};

const adCopy = {
  bodyText: z.string().max(5000).optional().describe("The ad's main text. TNLU's phone is 592 221 684; old numbers are refused."),
  headline: z.string().max(255).optional(),
  linkDescription: z.string().max(255).optional(),
  videoId: z.string().optional().describe("A Page video/reel id (list_ad_media) or an uploaded ad video (upload_ad_media)."),
  thumbnailImageHash: z.string().optional().describe("Video cover from upload_ad_media kind image; default: the video's own cover."),
  greeting: z.string().max(1000).optional().describe("Messenger greeting when the chat opens; {{user_first_name}} becomes their name."),
  questions: z
    .array(z.string().max(80))
    .min(1)
    .max(4)
    .optional()
    .describe("Question buttons under the greeting (1-4; Meta allows no fewer than 1). The bot answers them; no automated replies."),
};

export function registerManageTools(server: McpServer) {
  // --- Reading what is live -------------------------------------------------------------------

  server.registerTool(
    "inspect_campaign",
    {
      description:
        "Live read from Meta of one campaign, as it is right now: budget, objective, status; each ad set's audience " +
        "(where, ages, gender, placements), optimisation and dates; each ad's status, review problems, text, video, " +
        "Messenger greeting and question buttons, and a preview link the owner can open. Use it before changing anything.",
      inputSchema: { campaignId: z.string() },
    },
    async ({ campaignId }) => {
      try {
        return textResult(await ads.inspectCampaign(campaignId));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "get_live_ad_results",
    {
      description:
        "Live ad results straight from Meta (not the synced mirror, which lags up to ~15 min): spend (USD), impressions, " +
        "reach, clicks, CTR, CPM, chats started and cost per chat. Default: today, per TNLU campaign. objectId narrows to " +
        "one campaign/ad set/ad; level splits it (adset, ad); breakdown splits by age, gender, age_gender or " +
        "publisher_platform; daily gives one row per day. Reads up to 2,000 rows: total.truncated means Meta had more " +
        "and the total is too low (narrow the query). A chat is not a sale: orders are in list_orders.",
      inputSchema: {
        objectId: z.string().optional(),
        level: level.optional(),
        datePreset: z
          .enum(["today", "yesterday", "last_3d", "last_7d", "last_14d", "last_30d", "this_month", "last_month", "maximum"])
          .optional(),
        breakdown: z.enum(["age", "gender", "age_gender", "publisher_platform"]).optional(),
        daily: z.boolean().optional(),
      },
    },
    async (args) => {
      try {
        return textResult(await ads.liveInsights(args));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "search_ad_targeting",
    {
      description:
        "Find the keys Meta needs for ad locations: kind city (e.g. Tbilisi, Batumi, Kutaisi), region or country; " +
        "countryCode defaults to GE. kind interest lists interests (research only). Read-only.",
      inputSchema: {
        kind: z.enum(["city", "region", "country", "interest"]),
        query: z.string().min(2),
        countryCode: z.string().length(2).optional(),
      },
    },
    async (args) => {
      try {
        return textResult(await ads.searchTargeting(args));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "list_ad_media",
    {
      description:
        "Videos and reels on the TNLU Facebook Page that an ad can use (videoId), newest first, with views and which ads " +
        "already used each one. The solar winner is video 1741378856792438. A brand-new video must first be posted on the " +
        "Page (or uploaded with upload_ad_media from a link).",
      inputSchema: { limit: z.number().int().min(1).max(100).optional() },
    },
    async ({ limit }) => {
      try {
        return textResult(await ads.listAdMedia(limit));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // --- Building campaigns ---------------------------------------------------------------------

  server.registerTool(
    "create_ad_set",
    {
      description:
        "Add a Messenger ad set to a TNLU campaign: optimised for conversations, ads open a Messenger chat with the TNLU " +
        "Page (always TNLU's own Page). Sets who sees it (location, ages, gender, placements) and, only when the campaign " +
        "has no campaign budget, its own dailyBudget. Created PAUSED. The preview is checked by Meta itself " +
        "(validatedByMeta) without creating anything. Next: create_ad, then set_ads_status ACTIVE on the ad set, its " +
        "ad and resume_campaign — each only with the owner's OK, because that starts spend.",
      inputSchema: {
        campaignId: z.string(),
        name: z.string().min(1),
        dailyBudget: cents("Ad-set daily budget (only for a campaign without its own budget)").optional(),
        lifetimeBudget: cents("Ad-set lifetime budget (needs endTime)").optional(),
        startTime: z.string().optional().describe("ISO date-time; default now."),
        endTime: z.string().optional().describe("ISO date-time; optional end date."),
        ...audience,
        confirm,
      },
    },
    run((args: ads.CreateAdSetInput & { confirm?: boolean }) => ads.createAdSet(args, { ...ACTOR, confirm: args.confirm ?? false })),
  );

  server.registerTool(
    "update_ad_set",
    {
      description:
        "Change an ad set: name, its own daily/lifetime budget (campaign-budget campaigns: use update_budget on the " +
        "campaign), start/end time, or its audience (location, ages, gender, placements, Advantage+ audience). Only the " +
        "fields passed change; the rest of the live audience is kept. Meta checks the change in the preview. Changing the " +
        "audience of a running ad set restarts learning. Meta allows about 1 ad-set edit per 30 s (the tool waits).",
      inputSchema: {
        adSetId: z.string(),
        name: z.string().optional(),
        dailyBudget: cents("New ad-set daily budget").optional(),
        lifetimeBudget: cents("New ad-set lifetime budget").optional(),
        startTime: z.string().optional(),
        endTime: z.string().optional(),
        ...audience,
        confirm,
      },
    },
    run((args: ads.UpdateAdSetInput & { confirm?: boolean }) => ads.updateAdSet(args, { ...ACTOR, confirm: args.confirm ?? false })),
  );

  server.registerTool(
    "create_ad",
    {
      description:
        "Make a new click-to-Messenger ad in an ad set: a video (videoId) with the ad text, headline, Messenger greeting " +
        "and question buttons. templateAdId reuses another ad's video, texts and greeting (e.g. the live solar ad " +
        "120250395129430098) with only the fields passed changed. Meta's text improvements are switched off. Created " +
        "PAUSED; the preview is checked by Meta (validatedByMeta) and shows exactly what customers will read. Make sure " +
        "the bot knows any price/gift/free delivery the ad promises (update_product / offers / FAQs).",
      inputSchema: {
        adSetId: z.string(),
        name: z.string().min(1),
        templateAdId: z.string().optional(),
        ...adCopy,
        confirm,
      },
    },
    run((args: ads.CreateAdInput & { confirm?: boolean }) => ads.createAd(args, { ...ACTOR, confirm: args.confirm ?? false })),
  );

  server.registerTool(
    "update_ad_copy",
    {
      description:
        "Change what an existing ad says or shows: bodyText, headline, linkDescription, videoId, Messenger greeting or " +
        "question buttons (only the fields passed change). Meta can't edit an ad's creative in place, so this makes a new " +
        "creative and points the ad at it: Meta re-reviews the ad (it keeps delivering the old version meanwhile), and the " +
        "new post starts without the old one's likes/comments. Tell the owner that before confirming on a running ad.",
      inputSchema: { adId: z.string(), ...adCopy, confirm },
    },
    run((args: ads.UpdateAdCopyInput & { confirm?: boolean }) => ads.updateAdCopy(args, { ...ACTOR, confirm: args.confirm ?? false })),
  );

  server.registerTool(
    "copy_campaign",
    {
      description:
        "Copy a whole TNLU campaign — budget, objective, every live ad set with its audience, every live ad with its video, " +
        "text and Messenger greeting — as a new campaign, everything PAUSED. The fastest way to launch a new product or " +
        "offer from the setup that already sells: copy, then update_ad_copy / update_ad_set / update_budget, then switch " +
        "on. adSetId copies just that ad set. Meta checks every part in the preview; nothing is created until confirm:true.",
      inputSchema: {
        campaignId: z.string(),
        name: z.string().optional().describe('New campaign name; default "<old name> (copy)".'),
        adSetId: z.string().optional(),
        confirm,
      },
    },
    run((args: ads.CopyCampaignInput & { confirm?: boolean }) => ads.copyCampaign(args, { ...ACTOR, confirm: args.confirm ?? false })),
  );

  server.registerTool(
    "copy_ad_set",
    {
      description:
        "Copy one ad set with its live ads, PAUSED, into the same campaign (default) or another TNLU campaign — e.g. to " +
        "test a second audience. The target campaign and the ad set can't both have a budget. Meta checks it in the preview.",
      inputSchema: { adSetId: z.string(), campaignId: z.string().optional(), name: z.string().optional(), confirm },
    },
    run((args: ads.CopyAdSetInput & { confirm?: boolean }) => ads.copyAdSet(args, { ...ACTOR, confirm: args.confirm ?? false })),
  );

  server.registerTool(
    "update_campaign",
    {
      description:
        "Rename a campaign or set its spend cap (spendCapCents, US cents: the most it may ever spend in total). Budgets: " +
        "update_budget / update_lifetime_budget. On/off: pause_campaign / resume_campaign.",
      inputSchema: { campaignId: z.string(), name: z.string().optional(), spendCapCents: z.number().int().positive().optional(), confirm },
    },
    run((args: ads.UpdateCampaignInput & { confirm?: boolean }) => ads.updateCampaign(args, { ...ACTOR, confirm: args.confirm ?? false })),
  );

  server.registerTool(
    "set_ads_status",
    {
      description:
        "Switch any TNLU campaign, ad set or ad: PAUSED (off), ACTIVE (on — can start real spend within seconds, only with " +
        "the owner's explicit OK for this object), ARCHIVED (put away, keeps history) or DELETED (gone from Ads Manager, " +
        "can't be undone). This is the tool for ad-set on/off. Other businesses' campaigns in the shared account are " +
        "refused. After a confirmed change the result re-reads Meta: report it only when verified is true.",
      inputSchema: {
        level,
        id: z.string(),
        status: z.enum(["PAUSED", "ACTIVE", "ARCHIVED", "DELETED"]),
        confirm,
      },
    },
    async ({ level: lvl, id, status, confirm: ok }) => {
      try {
        const result = await ads.setStatus(lvl, id, status, { ...ACTOR, confirm: ok ?? false });
        if (result.status !== "success") return shaped(result);
        try {
          const live = await readLiveStatus(id);
          return shaped(result, { verified: live.status === status, liveAfter: { status: live.status, effectiveStatus: live.effective_status } });
        } catch (err) {
          return shaped(result, { verified: false, liveAfter: { error: err instanceof Error ? err.message : String(err) } });
        }
      } catch (err) {
        // A confirmed switch that timed out may still have landed: say which, from Meta itself.
        if (err instanceof ads.MetaTimeout && ok && (status === "PAUSED" || status === "ACTIVE")) {
          try {
            const live = await readLiveStatus(id);
            const landed = live.status === status;
            return textResult({
              applied: landed ? true : "unknown",
              verified: landed,
              liveAfter: { status: live.status, effectiveStatus: live.effective_status },
              note: landed
                ? "Meta's answer was lost (slow or broken connection), but the change landed."
                : `Meta's answer was lost (slow or broken connection) and it still shows ${live.status}: the change has not landed, so calling again is safe.`,
            });
          } catch {
            // fall through to the timeout error itself
          }
        }
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "rename_ads_object",
    {
      description: "Rename a TNLU campaign, ad set or ad (names are internal; customers never see them).",
      inputSchema: { level, id: z.string(), name: z.string().min(1), confirm },
    },
    async ({ level: lvl, id, name, confirm: ok }) => {
      try {
        return shaped(await ads.rename(lvl, id, name, { ...ACTOR, confirm: ok ?? false }));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "upload_ad_media",
    {
      description:
        "Add a video or image to the ad account's library from a public https link (e.g. a direct download link), so an ad " +
        "can use it: a video gives a videoId for create_ad, an image gives a thumbnailImageHash (video cover). Files " +
        "attached in the chat can't reach this tool — post the video on the TNLU Page instead and pick it with list_ad_media. " +
        "Uploading shows nothing to anyone.",
      inputSchema: { kind: z.enum(["video", "image"]), url: z.string().url(), name: z.string().optional(), confirm },
    },
    async ({ kind, url, name, confirm: ok }) => {
      try {
        return shaped(await ads.uploadMedia({ kind, url, name }, { ...ACTOR, confirm: ok ?? false }));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // --- Customers ------------------------------------------------------------------------------

  server.registerTool(
    "list_open_chats",
    {
      description:
        "Messenger chats the Page may message right now: the customer wrote in the last 24 hours (Meta's rule), ordered by " +
        "hours left. Shows each chat's last customer message, last message overall, orders, analysis outcome and whether the " +
        "bot is on. Chats with an order are hidden unless includeWithOrders. Use it to pick who to send an offer to.",
      inputSchema: { includeWithOrders: z.boolean().optional(), limit: z.number().int().min(1).max(200).optional() },
    },
    async (args) => {
      try {
        return textResult(await shop.listOpenChatsTool(args));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "send_message",
    {
      description:
        "Send the owner's Messenger message (optionally with product photos) to chosen chats, as the Page. Only chats " +
        "inside Meta's 24-hour window get it; the preview lists each recipient as will-send or skipped (outside the " +
        "window, already ordered, already got this message). Write it in the customer's language (Georgian). Every " +
        "send has a tag (pass one like \"today-220-1031\", or one is made from the text) so nobody gets the same " +
        "message twice. A big send stops after ~150 s with status partial and notReached: call again with the same " +
        "text and tag. Never re-send after an error without checking get_conversation. Personal prices the message " +
        "offers must be set with update_special_offers first, or the bot will quote the normal price.",
      inputSchema: {
        conversationIds: z.array(z.string()).min(1).max(40),
        text: z.string().min(1).max(2000),
        photosSku: z.string().optional().describe("Also send this product's photos (first maxPhotos, default 1)."),
        maxPhotos: z.number().int().min(1).max(8).optional(),
        tag: z.string().max(60).optional(),
        includeWithOrders: z.boolean().optional(),
        confirm,
      },
    },
    run(shop.sendMessageTool),
  );

  server.registerTool(
    "reply_to_comment",
    {
      description:
        "Answer a Facebook comment (commentId from list_comments): mode public replies under the comment; mode private " +
        "sends the commenter one Messenger message (Meta allows one per comment, within 7 days — the only way to DM someone " +
        "who only commented). The bot then leaves that comment alone. Previews first.",
      inputSchema: { commentId: z.string(), text: z.string().min(1).max(2000), mode: z.enum(["public", "private"]), confirm },
    },
    run(shop.replyToCommentTool),
  );

  server.registerTool(
    "hide_comment",
    {
      description: "Hide (or unhide) a comment on a TNLU post, e.g. spam or a competitor's link. Previews first.",
      inputSchema: { commentId: z.string(), hidden: z.boolean(), confirm },
    },
    run(shop.hideCommentTool),
  );

  // --- Bot pricing and catalog ----------------------------------------------------------------

  server.registerTool(
    "list_special_offers",
    {
      description:
        "Personal prices: an offer (sku) the bot sells cheaper to a named list of chats until a deadline, e.g. the 220₾ " +
        "solar kit for people who hesitated. Lists each one with its chats and whether it is still active.",
      inputSchema: {},
    },
    async () => {
      try {
        return textResult(await shop.listSpecialOffersTool());
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "update_special_offers",
    {
      description:
        "Add or change a personal price (upsert by name: sku, priceGel in lari, until ISO time, untilLabel = how the " +
        "deadline is worded to customers in Georgian, and the chats: conversationIds replaces, add/removeConversationIds " +
        "edit), remove offers by name, or removeExpired. The bot quotes AND books that price only in those chats until " +
        "then. Other offers are kept. Previews first.",
      inputSchema: {
        upsert: z
          .object({
            name: z.string().min(1).describe('A short label, e.g. "today-220-1031"; older entries are "offer-1", "offer-2"…'),
            note: z.string().optional().describe("Why/when this offer was made, for the owner."),
            sku: z.string().optional(),
            priceGel: z.number().positive().optional(),
            until: z.string().optional(),
            untilLabel: z.string().optional(),
            conversationIds: z.array(z.string()).optional(),
            addConversationIds: z.array(z.string()).optional(),
            removeConversationIds: z.array(z.string()).optional(),
          })
          .optional(),
        remove: z.array(z.string()).optional(),
        removeExpired: z.boolean().optional(),
        confirm,
      },
    },
    run(shop.updateSpecialOffersTool),
  );

  server.registerTool(
    "product_photos",
    {
      description:
        "The photos the bot sends customers for a product (sku): list them; add one from an https imageUrl or a TNLU " +
        "Facebook photo (facebookPhotoId); remove one (imageId); or make one primary (sent with the first price answer). " +
        "At most 8 per product. A photo must show exactly the model sold. add/remove/make_primary preview first.",
      inputSchema: {
        sku: z.string(),
        action: z.enum(["list", "add", "remove", "make_primary"]),
        imageUrl: z.string().url().optional(),
        facebookPhotoId: z.string().optional(),
        imageId: z.string().optional(),
        confirm,
      },
    },
    run(shop.productPhotosTool),
  );

  server.registerTool(
    "update_page_info",
    {
      description:
        "Change the TNLU Facebook Page's public phone, website or about text. The phone can only be TNLU's number " +
        "592 221 684; the website is https://tnlu.duckdns.org/ (tnlusecurity.com is dead). Previews first. Editing old posts " +
        "is not possible from here (Meta permission missing): the owner edits those in the Facebook app.",
      inputSchema: { phone: z.string().optional(), website: z.string().url().optional(), about: z.string().max(255).optional(), confirm },
    },
    run(shop.updatePageInfoTool),
  );

  server.registerTool(
    "sync_ads_now",
    {
      description:
        "Refresh the synced ads data now (campaign/ad set/ad names, statuses, budgets and the last 30 days of results), " +
        "instead of waiting for the next scheduled ads sync (about every 15 min) — e.g. after creating or changing ads, before using list_* tools or " +
        "get_ad_performance. Live answers don't need it: inspect_campaign, get_live_ad_results, get_delivery_status.",
      inputSchema: {},
    },
    async () => {
      try {
        return textResult(await shop.syncAdsNowTool());
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}
