import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { graphRequest, graphPaginate, getPageAccessToken, requireEnv } from "@/lib/meta/client";
import { getCampaignKeywords, matchesKeywords } from "./campaignScope";

type AdAccountFields = {
  id: string;
  name: string;
  currency: string;
  timezone_name: string;
  account_status: number;
  business?: { id: string; name: string };
};

type CampaignFields = {
  id: string;
  name: string;
  status: string;
  objective?: string;
  daily_budget?: string;
  lifetime_budget?: string;
  start_time?: string;
  stop_time?: string;
};

type AdSetFields = {
  id: string;
  name: string;
  status: string;
  daily_budget?: string;
  campaign_id: string;
};

type AdFields = {
  id: string;
  name: string;
  status: string;
  adset_id: string;
  campaign_id: string;
  creative?: { id?: string; effective_object_story_id?: string };
};

type PostFields = {
  id: string;
  message?: string;
  created_time?: string;
  permalink_url?: string;
  status_type?: string;
};

/**
 * effective_object_story_id is "{page_id}_{post_id}" — the Facebook Page an
 * ad's creative actually promotes. This is a far more reliable TNLU-scope
 * signal than name-keyword matching: in a shared personal ad account mixing
 * multiple businesses, many real TNLU campaigns are generic Georgian
 * "Post: ..." boosts with no matching keyword in the name at all, while the
 * underlying post is still verifiably tied to the TNLU Page.
 */
function extractPageId(effectiveObjectStoryId: string | null | undefined): string | null {
  if (!effectiveObjectStoryId) return null;
  const [pageId] = effectiveObjectStoryId.split("_");
  return pageId || null;
}

/**
 * Fetches and upserts the actual post content behind a postId — only ever
 * called for posts on the TNLU Page (fetched with the page token), so a
 * shared ad account's other-business posts are never attempted (we don't
 * manage those Pages and the call would just fail).
 */
async function syncPost(postId: string, pageId: string, pageToken: string): Promise<void> {
  const post = await graphRequest<PostFields>(postId, {
    accessToken: pageToken,
    params: { fields: "message,created_time,permalink_url,status_type" },
  });
  await prisma.post.upsert({
    where: { postId: post.id },
    create: {
      postId: post.id,
      pageId,
      message: post.message ?? null,
      createdTime: post.created_time ? new Date(post.created_time) : null,
      permalinkUrl: post.permalink_url ?? null,
      statusType: post.status_type ?? null,
      rawJson: post,
    },
    update: {
      message: post.message ?? null,
      createdTime: post.created_time ? new Date(post.created_time) : null,
      permalinkUrl: post.permalink_url ?? null,
      statusType: post.status_type ?? null,
      rawJson: post,
    },
  });
}

type InsightAction = { action_type: string; value: string };

type InsightFields = {
  ad_id: string;
  adset_id: string;
  campaign_id: string;
  date_start: string;
  spend?: string;
  impressions?: string;
  clicks?: string;
  reach?: string;
  cpc?: string;
  cpm?: string;
  ctr?: string;
  actions?: InsightAction[];
  age?: string;
  gender?: string;
  publisher_platform?: string;
};

const LEAD_ACTION_TYPES = new Set(["lead", "onsite_conversion.lead_grouped"]);

function toNumber(value: string | undefined): number | null {
  return value !== undefined ? Number(value) : null;
}

function dateOnly(dateStr: string): Date {
  return new Date(`${dateStr}T00:00:00.000Z`);
}

export async function syncAds(datePreset: string = "last_30d"): Promise<{ recordsSynced: number }> {
  const adAccountIds = requireEnv("META_AD_ACCOUNT_IDS")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const dedicatedAccountId = requireEnv("META_DEDICATED_AD_ACCOUNT_ID");
  const tnluPageId = requireEnv("META_PAGE_ID");
  const pageToken = await getPageAccessToken(tnluPageId);
  const keywords = await getCampaignKeywords();
  const syncedPostIds = new Set<string>();

  let recordsSynced = 0;

  for (const adAccountId of adAccountIds) {
    let account: AdAccountFields;
    try {
      account = await graphRequest<AdAccountFields>(adAccountId, {
        params: { fields: "name,currency,timezone_name,account_status,business" },
      });
    } catch {
      // Not every configured ad account is necessarily a Business Asset this
      // System User can read (e.g. a shared/personal account never assigned to
      // the business) — skip it rather than fail the whole sync run.
      continue;
    }

    const isDedicated = adAccountId === dedicatedAccountId;

    await prisma.adAccount.upsert({
      where: { adAccountId: account.id },
      create: {
        adAccountId: account.id,
        businessId: account.business?.id ?? null,
        name: account.name,
        currency: account.currency,
        timezoneName: account.timezone_name,
        accountStatus: account.account_status,
        isDedicatedTnlu: isDedicated,
        rawJson: account,
      },
      update: {
        name: account.name,
        currency: account.currency,
        timezoneName: account.timezone_name,
        accountStatus: account.account_status,
        isDedicatedTnlu: isDedicated,
        rawJson: account,
      },
    });
    recordsSynced += 1;

    for await (const page of graphPaginate<CampaignFields>(`${adAccountId}/campaigns`, {
      params: {
        fields: "name,status,objective,daily_budget,lifetime_budget,start_time,stop_time",
      },
    })) {
      for (const campaign of page) {
        // Not `isDedicated ||` — the dedicated account can be a shared
        // personal account mixing other businesses' campaigns, so being
        // *in* it no longer implies being TNLU's. Name-keyword matching here
        // is only a first pass; the ads loop below upgrades autoMatched to
        // true via the more reliable Page-ownership signal where keyword
        // matching alone would under-match (e.g. generic "Post: ..." boosts).
        const autoMatched = matchesKeywords(campaign.name, keywords);
        const shared = {
          name: campaign.name,
          status: campaign.status,
          objective: campaign.objective ?? null,
          dailyBudget: toNumber(campaign.daily_budget),
          lifetimeBudget: toNumber(campaign.lifetime_budget),
          startTime: campaign.start_time ? new Date(campaign.start_time) : null,
          stopTime: campaign.stop_time ? new Date(campaign.stop_time) : null,
          autoMatched,
          rawJson: campaign,
        };
        await prisma.campaign.upsert({
          where: { campaignId: campaign.id },
          create: { campaignId: campaign.id, adAccountId: account.id, ...shared },
          update: shared,
        });
        recordsSynced += 1;
      }
    }

    for await (const page of graphPaginate<AdSetFields>(`${adAccountId}/adsets`, {
      params: { fields: "name,status,daily_budget,campaign_id" },
    })) {
      for (const adset of page) {
        const shared = {
          name: adset.name,
          status: adset.status,
          dailyBudget: toNumber(adset.daily_budget),
          rawJson: adset,
        };
        await prisma.adSet.upsert({
          where: { adsetId: adset.id },
          create: { adsetId: adset.id, campaignId: adset.campaign_id, ...shared },
          update: shared,
        });
        recordsSynced += 1;
      }
    }

    for await (const page of graphPaginate<AdFields>(`${adAccountId}/ads`, {
      params: { fields: "name,status,adset_id,campaign_id,creative{id,effective_object_story_id}" },
    })) {
      for (const ad of page) {
        const postId = ad.creative?.effective_object_story_id ?? null;
        const shared = {
          name: ad.name,
          status: ad.status,
          creativeId: ad.creative?.id ?? null,
          postId,
          rawJson: ad,
        };
        await prisma.ad.upsert({
          where: { adId: ad.id },
          create: { adId: ad.id, adsetId: ad.adset_id, campaignId: ad.campaign_id, ...shared },
          update: shared,
        });
        recordsSynced += 1;

        const adPageId = extractPageId(postId);
        if (adPageId === tnluPageId) {
          await prisma.campaign.updateMany({
            where: { campaignId: ad.campaign_id, autoMatched: false },
            data: { autoMatched: true },
          });

          if (postId && !syncedPostIds.has(postId)) {
            syncedPostIds.add(postId);
            try {
              await syncPost(postId, tnluPageId, pageToken);
              recordsSynced += 1;
            } catch {
              // Some object_story_ids reference a deleted/inaccessible post
              // (e.g. removed since the ad was created) — skip it rather
              // than fail the whole account's sync.
              continue;
            }
          }
        }
      }
    }

    // Attribution restatement window: Meta revises ad-level results up to ~28 days
    // back, so every sync re-fetches and UPSERTs the trailing 30-day window on
    // (adId, date) rather than appending — never treat this as append-only.
    for await (const page of graphPaginate<InsightFields>(`${adAccountId}/insights`, {
      params: {
        level: "ad",
        time_increment: "1",
        date_preset: datePreset,
        fields: "ad_id,adset_id,campaign_id,spend,impressions,clicks,actions,cpc,cpm,ctr,reach",
      },
    })) {
      for (const row of page) {
        const date = dateOnly(row.date_start);
        const leadsCount =
          row.actions
            ?.filter((a) => LEAD_ACTION_TYPES.has(a.action_type))
            .reduce((sum, a) => sum + Number(a.value), 0) ?? null;
        const spend = toNumber(row.spend) ?? 0;

        try {
          const shared = {
            impressions: toNumber(row.impressions) ?? 0,
            clicks: toNumber(row.clicks) ?? 0,
            spend,
            reach: toNumber(row.reach),
            cpc: toNumber(row.cpc),
            cpm: toNumber(row.cpm),
            ctr: toNumber(row.ctr),
            actionsJson: row.actions ?? Prisma.JsonNull,
            leadsCount,
            costPerLead: leadsCount && leadsCount > 0 ? spend / leadsCount : null,
            rawJson: row,
          };
          await prisma.adInsightDaily.upsert({
            where: { adId_date: { adId: row.ad_id, date } },
            create: {
              adId: row.ad_id,
              adsetId: row.adset_id,
              campaignId: row.campaign_id,
              adAccountId: account.id,
              date,
              ...shared,
            },
            update: shared,
          });
          recordsSynced += 1;
        } catch {
          // The insights edge can reference an ad no longer present in the /ads
          // edge (e.g. deleted after the fact) — skip that one row rather than
          // fail the whole account's insight sync.
          continue;
        }
      }
    }

    // Same edge, broken down by age/gender and separately by platform — Meta's
    // own aggregate demographic performance, for ad-optimization queries.
    // These two are fetched as SEPARATE calls, not one 3-way breakdown: Meta
    // rejects `breakdowns: "age,gender,publisher_platform"` combined with the
    // `actions` field as an invalid combination (confirmed empirically — error
    // #100 "Current combination of data breakdown columns (action_type, age,
    // gender, publisher_platform) is invalid"). A row not broken out on a given
    // axis carries "all" for it (distinct from "unknown", which means Meta
    // itself couldn't attribute that dimension for some impressions).
    // Wrapped in its own per-account try/catch (not per-row like above) since
    // a rejected/complex breakdown query must not take down the rest of this
    // account's sync or the other sync jobs.
    for (const breakdownParam of ["age,gender", "publisher_platform"]) {
      try {
        for await (const page of graphPaginate<InsightFields>(`${adAccountId}/insights`, {
          params: {
            level: "ad",
            time_increment: "1",
            date_preset: datePreset,
            breakdowns: breakdownParam,
            fields: "ad_id,adset_id,campaign_id,spend,impressions,clicks,actions,cpc,cpm,ctr,reach",
          },
        })) {
          for (const row of page) {
            const date = dateOnly(row.date_start);
            const leadsCount =
              row.actions
                ?.filter((a) => LEAD_ACTION_TYPES.has(a.action_type))
                .reduce((sum, a) => sum + Number(a.value), 0) ?? null;
            const spend = toNumber(row.spend) ?? 0;
            const ageRange = breakdownParam === "age,gender" ? row.age ?? "unknown" : "all";
            const gender = breakdownParam === "age,gender" ? row.gender ?? "unknown" : "all";
            const publisherPlatform = breakdownParam === "publisher_platform" ? row.publisher_platform ?? "unknown" : "all";

            try {
              const shared = {
                impressions: toNumber(row.impressions) ?? 0,
                clicks: toNumber(row.clicks) ?? 0,
                spend,
                reach: toNumber(row.reach),
                cpc: toNumber(row.cpc),
                cpm: toNumber(row.cpm),
                ctr: toNumber(row.ctr),
                actionsJson: row.actions ?? Prisma.JsonNull,
                leadsCount,
                costPerLead: leadsCount && leadsCount > 0 ? spend / leadsCount : null,
                rawJson: row,
              };
              await prisma.adInsightDemographic.upsert({
                where: {
                  adId_date_ageRange_gender_publisherPlatform: {
                    adId: row.ad_id,
                    date,
                    ageRange,
                    gender,
                    publisherPlatform,
                  },
                },
                create: {
                  adId: row.ad_id,
                  adsetId: row.adset_id,
                  campaignId: row.campaign_id,
                  adAccountId: account.id,
                  date,
                  ageRange,
                  gender,
                  publisherPlatform,
                  ...shared,
                },
                update: shared,
              });
              recordsSynced += 1;
            } catch {
              continue;
            }
          }
        }
      } catch (err) {
        console.error(`[adsSync] "${breakdownParam}" breakdown fetch failed for ${adAccountId}:`, err);
      }
    }
  }

  return { recordsSynced };
}
