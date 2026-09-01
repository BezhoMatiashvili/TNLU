import { prisma } from "@/lib/db";
import { graphRequest, requireEnv } from "@/lib/meta/client";

type PageFields = {
  id: string;
  name: string;
  category?: string;
  website?: string;
  about?: string;
  fan_count?: number;
  followers_count?: number;
};

function todayUtc(): Date {
  const date = new Date();
  date.setUTCHours(0, 0, 0, 0);
  return date;
}

export async function syncPage(): Promise<{ recordsSynced: number }> {
  const pageId = requireEnv("META_PAGE_ID");
  const page = await graphRequest<PageFields>(pageId, {
    params: { fields: "name,category,website,about,fan_count,followers_count" },
  });

  await prisma.fbPage.upsert({
    where: { pageId: page.id },
    create: {
      pageId: page.id,
      name: page.name,
      category: page.category ?? null,
      website: page.website ?? null,
      about: page.about ?? null,
      fanCount: page.fan_count ?? null,
      followersCount: page.followers_count ?? null,
      rawJson: page,
    },
    update: {
      name: page.name,
      category: page.category ?? null,
      website: page.website ?? null,
      about: page.about ?? null,
      fanCount: page.fan_count ?? null,
      followersCount: page.followers_count ?? null,
      rawJson: page,
    },
  });

  let recordsSynced = 1;

  // Daily page-insight metrics (impressions, engaged users, etc.) require the
  // account owner to have Two-Factor Authentication enabled — confirmed via a
  // live "(#200) insufficient administrative permission... Two Factor
  // Authentication" error during Milestone 4 verification. Skipped until that's
  // enabled on the account; the fan/follower snapshot below doesn't need it.
  // fan_count/followers_count are current-value-only on the Page node — there
  // is no surviving way to backfill history predating this app's first sync.
  // The one Insights metric that used to expose a daily fan-count time series
  // (page_fans) was deprecated by Meta ahead of this app's pinned
  // META_GRAPH_API_VERSION; re-check Page Insights "Available metrics" for
  // that version before assuming this is still true if it's ever upgraded.
  if (page.fan_count != null && page.followers_count != null) {
    const date = todayUtc();
    await prisma.pageSnapshot.upsert({
      where: { pageId_date: { pageId: page.id, date } },
      create: {
        pageId: page.id,
        date,
        fanCount: page.fan_count,
        followersCount: page.followers_count,
        rawJson: page,
      },
      update: {
        fanCount: page.fan_count,
        followersCount: page.followers_count,
        rawJson: page,
      },
    });
    recordsSynced += 1;
  }

  return { recordsSynced };
}
