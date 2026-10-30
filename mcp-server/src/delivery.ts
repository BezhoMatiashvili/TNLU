import { prisma } from "../../src/lib/db";
import { graphRequest } from "../../src/lib/meta/client";
import { pauseAdTool } from "./writes.js";

/**
 * Live Meta reads for "what is actually on?" questions, plus the bulk ad pause built on them.
 *
 * The list_* tools read the synced DB mirror, which only catches up on the next ads sync and
 * stores each object's own on/off switch. That's how "pause every active ad" went wrong: the
 * campaigns were paused (so nothing delivered), but every ad kept its own status ACTIVE — Ads
 * Manager kept showing their toggles on, and nothing here could tell the two apart. These reads
 * go straight to the Graph API; they never write. Writes still go through the dashboard
 * (writes.ts), so the scope guard, kill-switches and audit log apply to every ad paused here.
 */

type LiveObject = {
  id: string;
  name: string;
  /** The object's own on/off switch — what the toggle in Ads Manager shows. */
  status: string;
  /** Whether it can actually deliver, e.g. CAMPAIGN_PAUSED for a switched-on ad in a paused campaign. */
  effective_status: string;
  campaign_id?: string;
  adset_id?: string;
  /** effective_object_story_id is "{pageId}_{postId}": the Page the ad runs for. */
  creative?: { effective_object_story_id?: string };
};

type Page = { data: LiveObject[]; paging?: { next?: string; cursors?: { after?: string } } };

const FIELDS = {
  campaigns: "id,name,status,effective_status",
  adsets: "id,name,status,effective_status,campaign_id",
  ads: "id,name,status,effective_status,campaign_id,adset_id,creative{effective_object_story_id}",
} as const;

type AdScope = "tnlu" | "other" | "unattributed";

/**
 * The ad account is shared with other businesses, so "all ads" means TNLU's — the same rule as
 * Home and get_ad_performance: a campaign's manualOverride is the owner's call; otherwise an ad is
 * TNLU's when it runs for TNLU's Page (META_PAGE_ID), another business's when it runs for another.
 */
async function liveScopeResolver() {
  const pageId = process.env.META_PAGE_ID?.trim() || null;
  const campaigns = await prisma.campaign.findMany({ select: { campaignId: true, manualOverride: true } });
  const override = new Map(campaigns.map((c) => [c.campaignId, c.manualOverride]));
  return (ad: LiveObject): AdScope => {
    const owner = ad.campaign_id ? override.get(ad.campaign_id) : undefined;
    if (owner === true) return "tnlu";
    if (owner === false) return "other";
    const story = ad.creative?.effective_object_story_id;
    if (!story || !pageId) return "unattributed";
    return story.split("_")[0] === pageId ? "tnlu" : "other";
  };
}

/** Why a switched-on ad isn't delivering: a paused parent is only one of several reasons. */
const PARENT_OFF = new Set(["CAMPAIGN_PAUSED", "ADSET_PAUSED"]);

function dedicatedAccountId(): string {
  const id = process.env.META_DEDICATED_AD_ACCOUNT_ID;
  if (!id) throw new Error("META_DEDICATED_AD_ACCOUNT_ID is not set in .env.");
  return id;
}

/** Every object on one edge of the dedicated account, following cursors — no page cap. */
async function listLive(edge: keyof typeof FIELDS): Promise<LiveObject[]> {
  const rows: LiveObject[] = [];
  let after: string | undefined;
  do {
    const page = await graphRequest<Page>(`${dedicatedAccountId()}/${edge}`, {
      params: { fields: FIELDS[edge], limit: 200, after },
    });
    rows.push(...page.data);
    after = page.paging?.next ? page.paging.cursors?.after : undefined;
  } while (after);
  return rows;
}

function countBy(rows: LiveObject[], key: "status" | "effective_status"): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of rows) counts[row[key]] = (counts[row[key]] ?? 0) + 1;
  return counts;
}

function brief(row: LiveObject) {
  return { id: row.id, name: row.name, status: row.status, effectiveStatus: row.effective_status };
}

/**
 * A campaign's own ads, live: resuming a campaign after pause_all_ads leaves every ad in it off,
 * so "the campaign is on" alone would read as "the ads are running" when nothing delivers.
 */
export async function campaignAdSwitches(campaignId: string) {
  const page = await graphRequest<Page>(`${campaignId}/ads`, { params: { fields: "id,status", limit: 200 } });
  const on = page.data.filter((ad) => ad.status === "ACTIVE").length;
  return { adsOn: on, adsOff: page.data.length - on };
}

/** One object's live status — used to confirm a single write actually landed on Meta. */
export async function readLiveStatus(objectId: string) {
  return graphRequest<{ id: string; status: string; effective_status: string }>(objectId, {
    params: { fields: "id,status,effective_status" },
  });
}

export async function getDeliveryStatus() {
  const [campaigns, adSets, allAds, scopeOf] = await Promise.all([
    listLive("campaigns"),
    listLive("adsets"),
    listLive("ads"),
    liveScopeResolver(),
  ]);
  const ads = allAds.filter((ad) => scopeOf(ad) === "tnlu");
  const others = allAds.filter((ad) => scopeOf(ad) !== "tnlu");
  const delivering = ads.filter((ad) => ad.effective_status === "ACTIVE");
  const switchedOn = ads.filter((ad) => ad.status === "ACTIVE");
  const heldBack = switchedOn.filter((ad) => ad.effective_status !== "ACTIVE");
  const byParent = heldBack.filter((ad) => PARENT_OFF.has(ad.effective_status));
  const otherReasons = countBy(heldBack.filter((ad) => !PARENT_OFF.has(ad.effective_status)), "effective_status");
  const activeCampaigns = campaigns.filter((campaign) => campaign.status === "ACTIVE");

  return {
    adAccountId: dedicatedAccountId(),
    source: "live Meta Graph API (not the synced DB mirror)",
    summary:
      `TNLU: ${delivering.length} of ${ads.length} ads are delivering right now. ${switchedOn.length} have their ` +
      `own status ACTIVE, so their toggle shows ON in Ads Manager` +
      (heldBack.length > 0
        ? ` — ${heldBack.length} of those aren't delivering: ${byParent.length} because their campaign or ad set ` +
          `is off` +
          (Object.keys(otherReasons).length > 0
            ? `, the rest for: ${Object.entries(otherReasons).map(([reason, n]) => `${reason} ${n}`).join(", ")} ` +
              "(review, rejection, issues or billing — not a parent switch)"
            : "") +
          ". To turn the ads themselves off, use pause_all_ads."
        : ".") +
      ` ${activeCampaigns.length} of ${campaigns.length} campaigns in the account are switched on.` +
      (others.length > 0
        ? ` The account also has ${others.length} ads of other businesses (or not attributable), ` +
          `${others.filter((ad) => ad.effective_status === "ACTIVE").length} delivering — see otherBusinesses.`
        : ""),
    ads: {
      total: ads.length,
      byStatus: countBy(ads, "status"),
      byEffectiveStatus: countBy(ads, "effective_status"),
      delivering: delivering.map(brief),
      switchedOnButNotDelivering: heldBack.map(brief),
    },
    otherBusinesses: {
      total: others.length,
      delivering: others.filter((ad) => ad.effective_status === "ACTIVE").map(brief),
      switchedOn: others.filter((ad) => ad.status === "ACTIVE").length,
    },
    adSets: { total: adSets.length, byStatus: countBy(adSets, "status"), byEffectiveStatus: countBy(adSets, "effective_status") },
    campaigns: {
      total: campaigns.length,
      byStatus: countBy(campaigns, "status"),
      byEffectiveStatus: countBy(campaigns, "effective_status"),
      switchedOn: activeCampaigns.map(brief),
    },
  };
}

// Leaves headroom under hostmcp.py's 120s per-call timeout for the verification re-read. Any ad
// not reached is picked up by simply calling again: targets are re-read live every time.
const WRITE_BUDGET_MS = 80_000;
const WRITE_CONCURRENCY = 3;

// Failures that will hit every remaining ad identically — stop instead of repeating them 40 times.
// Meta throttling counts too: once the ad account is rate-limited, every further write just burns
// its retry backoff, and a re-run later picks up whatever is still on.
const SYSTEMIC_FAILURE =
  /Ads writes are disabled|Unauthorized|Could not reach the dashboard|INTERNAL_API_TOKEN|META_DEDICATED_AD_ACCOUNT_ID|restricted to the dedicated|too many calls|request limit|rate limit/i;

/**
 * Turns off every ad in the dedicated account whose own status is ACTIVE. Targets are chosen by
 * `status`, never `effective_status`: an ad in a paused campaign is effective CAMPAIGN_PAUSED yet
 * still shows ON in Ads Manager, and that is exactly the ad the owner means by "still active".
 * Success is decided by re-reading Meta afterwards, not by counting this loop's own calls.
 */
export async function pauseAllAds(confirm: boolean, scope: "tnlu" | "all" = "tnlu") {
  const adAccountId = dedicatedAccountId();
  const startedAt = Date.now();
  let targets: LiveObject[];
  let leftAlone: LiveObject[] = [];
  let scopeOf: (ad: LiveObject) => AdScope;
  try {
    const switchedOn = (await listLive("ads")).filter((ad) => ad.status === "ACTIVE");
    scopeOf = await liveScopeResolver();
    targets = scope === "all" ? switchedOn : switchedOn.filter((ad) => scopeOf(ad) === "tnlu");
    leftAlone = scope === "all" ? [] : switchedOn.filter((ad) => scopeOf(ad) !== "tnlu");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Nothing was changed — could not read the ad list from Meta: ${message}` +
        (SYSTEMIC_FAILURE.test(message) ? " (Meta rate limit: wait a few minutes, then call pause_all_ads again.)" : ""),
    );
  }

  if (!confirm) {
    return {
      status: "preview",
      applied: false,
      note: "PREVIEW ONLY — nothing was changed on Meta. Call pause_all_ads again with confirm:true to pause these ads.",
      adAccountId,
      scope,
      wouldPause: targets.length,
      ads: targets.map(brief),
      ...(leftAlone.length > 0
        ? {
            leftAlone: leftAlone.map((ad) => ({ ...brief(ad), owner: scopeOf(ad) })),
            leftAloneNote: "Switched-on ads of other businesses (or not attributable) are left on; scope all pauses them too.",
          }
        : {}),
    };
  }

  const paused: string[] = [];
  const failed: { id: string; name: string; error: string }[] = [];
  const notAttempted: string[] = [];
  let abortReason: string | undefined;

  // A few workers, not one: each gated, audited dashboard write takes ~2.6s (measured), so one at a
  // time got through only 30 of 43 ads inside the budget. A systemic failure (kill-switch off,
  // dashboard down, throttling) still stops every worker before its next ad.
  const queue = [...targets];
  async function worker() {
    for (let ad = queue.shift(); ad; ad = queue.shift()) {
      if (abortReason || Date.now() - startedAt > WRITE_BUDGET_MS) {
        notAttempted.push(ad.id);
        continue;
      }
      try {
        const result = (await pauseAdTool(ad.id, adAccountId, true)) as { status?: string };
        if (result.status === "success") {
          paused.push(ad.id);
        } else {
          failed.push({ id: ad.id, name: ad.name, error: `Unexpected dashboard result: ${JSON.stringify(result)}` });
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        failed.push({ id: ad.id, name: ad.name, error: message });
        if (SYSTEMIC_FAILURE.test(message)) abortReason = message;
      }
    }
  }
  await Promise.all(Array.from({ length: WRITE_CONCURRENCY }, worker));

  // A throw here must not swallow the writes that already landed — the model would report
  // "nothing happened" while those ads really are off.
  let after: LiveObject[];
  try {
    after = await listLive("ads");
  } catch (err) {
    const verifyError = err instanceof Error ? err.message : String(err);
    return {
      status: "unverified",
      applied: paused.length > 0,
      verified: false,
      summary:
        `UNVERIFIED — Meta accepted the pause for ${paused.length} ads (${failed.length} failed, ` +
        `${notAttempted.length} not attempted), but re-reading Meta afterwards failed (${verifyError}), so the ` +
        "final state is unknown. Do not tell the owner nothing changed, and do not say all ads are off: call " +
        "get_delivery_status and report what it shows.",
      adAccountId,
      pausedNow: paused.length,
      pausedIds: paused,
      failed,
      notAttempted: notAttempted.length,
      ...(abortReason ? { abortReason } : {}),
      verifyError,
    };
  }
  const inScope = scope === "all" ? after : after.filter((ad) => scopeOf(ad) === "tnlu");
  const stillOn = inScope.filter((ad) => ad.status === "ACTIVE");
  const delivering = inScope.filter((ad) => ad.effective_status === "ACTIVE");
  const verified = stillOn.length === 0;

  return {
    status: verified ? "success" : "incomplete",
    applied: paused.length > 0,
    verified,
    summary: verified
      ? `Verified live on Meta: none of the ${inScope.length} ${scope === "all" ? "" : "TNLU "}ads has status ACTIVE ` +
        `any more (${paused.length} switched off just now), and ${delivering.length} are delivering.` +
        (leftAlone.length > 0 ? ` ${leftAlone.length} ads of other businesses were left on.` : "")
      : `NOT DONE — verified live on Meta: ${stillOn.length} ads still have status ACTIVE and show ON in ` +
        `Ads Manager. Do not tell the owner the ads are off. ` +
        (abortReason
          ? `Stopped early: ${abortReason}`
          : notAttempted.length
            ? "Ran out of time for this call; call pause_all_ads again with confirm:true to finish the rest."
            : "See failed for the reason each one was not paused."),
    adAccountId,
    pausedNow: paused.length,
    failed,
    notAttempted: notAttempted.length,
    scope,
    liveAfter: {
      adsTotal: inScope.length,
      byStatus: countBy(after, "status"),
      delivering: delivering.length,
      stillSwitchedOn: stillOn.map(brief),
    },
  };
}
