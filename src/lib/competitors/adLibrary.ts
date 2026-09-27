import { z } from "zod";

/**
 * Reads ads from Meta's public Ad Library web page (facebook.com/ads/library) — the only source of
 * Georgian commercial ads. The official Ad Library API returns non-political ads only for EU/UK
 * delivery, so it has nothing for Georgia (see the competitor section of prisma/schema.prisma).
 *
 * What works without a browser (verified 2026-09-27 from the local box AND the droplet):
 * - The first GET answers 403 with a tiny JS challenge page that POSTs to `/__rd_verify_…`. Doing
 *   that POST yields an `rd_challenge` cookie; repeating the GET with it returns the real page.
 * - The real page embeds its first 30 results as Relay JSON (`search_results_connection`), with
 *   dates, duplicate counts, placements, creative text and CDN media URLs.
 *
 * What does not: the GraphQL pagination request (AdLibrarySearchPaginationQuery) answers "Rate
 * limit exceeded" (1675004) to anything but a real browser session, whatever tokens, cookies or
 * fingerprint params are sent. So every search here reads only its FIRST 30 results, and coverage
 * comes from many narrow searches instead — keywords, one search per advertiser, split by media
 * type (discover.ts). The `sort_data` URL parameter is ignored on this first page (desc, asc and
 * no sort returned identical orders), so a result's position carries no impression signal.
 *
 * This is Meta's undocumented page format and can change without notice. Every failure mode
 * surfaces as an AdLibraryError with a `kind`, so the dashboard can say "the collector broke"
 * instead of silently reporting zero competitors.
 */

const LIBRARY_URL = "https://www.facebook.com/ads/library/";
const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36";
const NAV_HEADERS = {
  "user-agent": USER_AGENT,
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "accept-language": "en-US,en;q=0.9",
  "sec-fetch-dest": "document",
  "sec-fetch-mode": "navigate",
  "sec-fetch-site": "none",
};
const REQUEST_TIMEOUT_MS = 30_000;

export type MediaType = "all" | "image" | "video";

export type LibraryQuery =
  | { kind: "keyword"; term: string; mediaType?: MediaType }
  | { kind: "page"; pageId: string; mediaType?: MediaType };

export type AdMedia = { kind: "image" | "video"; url: string; posterUrl?: string };

export type LibraryAd = {
  adArchiveId: string;
  pageId: string;
  pageName: string;
  profileUrl: string | null;
  pictureUrl: string | null;
  likeCount: number | null;
  pageCategories: string[];
  collationId: string | null;
  collationCount: number | null;
  isActive: boolean;
  startDate: Date;
  lastDeliveryDate: Date | null;
  platforms: string[];
  displayFormat: string | null;
  ctaType: string | null;
  ctaText: string | null;
  title: string | null;
  body: string | null;
  linkUrl: string | null;
  linkDescription: string | null;
  media: AdMedia[];
  raw: unknown;
};

export type LibraryResult = {
  /** Total matches the Ad Library reports — may exceed `ads.length` (first page only). */
  total: number | null;
  hasMore: boolean;
  ads: LibraryAd[];
};

export type AdLibraryErrorKind = "http" | "challenge" | "captcha" | "layout" | "timeout";

export class AdLibraryError extends Error {
  constructor(
    public readonly kind: AdLibraryErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "AdLibraryError";
  }
}

// Only the fields this app reads are declared; `.loose()` keeps whatever else Meta sends so the
// raw snapshot can still be stored. Everything is optional/nullable because Meta omits fields
// per ad format rather than sending nulls consistently.
const opt = <T extends z.ZodType>(schema: T) => schema.nullish();
const RawCard = z
  .object({
    body: opt(z.string()),
    title: opt(z.string()),
    link_url: opt(z.string()),
    link_description: opt(z.string()),
    cta_text: opt(z.string()),
    cta_type: opt(z.string()),
    original_image_url: opt(z.string()),
    resized_image_url: opt(z.string()),
    video_hd_url: opt(z.string()),
    video_sd_url: opt(z.string()),
    video_preview_image_url: opt(z.string()),
  })
  .loose();
const RawSnapshot = z
  .object({
    page_name: opt(z.string()),
    page_profile_uri: opt(z.string()),
    page_profile_picture_url: opt(z.string()),
    page_like_count: opt(z.number()),
    page_categories: opt(z.array(z.string())),
    body: opt(z.object({ text: opt(z.string()) }).loose()),
    title: opt(z.string()),
    cta_text: opt(z.string()),
    cta_type: opt(z.string()),
    display_format: opt(z.string()),
    link_url: opt(z.string()),
    link_description: opt(z.string()),
    images: opt(z.array(z.object({ original_image_url: opt(z.string()), resized_image_url: opt(z.string()) }).loose())),
    videos: opt(
      z.array(
        z
          .object({ video_hd_url: opt(z.string()), video_sd_url: opt(z.string()), video_preview_image_url: opt(z.string()) })
          .loose(),
      ),
    ),
    cards: opt(z.array(RawCard)),
  })
  .loose();
const RawAd = z
  .object({
    ad_archive_id: z.string(),
    page_id: z.string(),
    page_name: opt(z.string()),
    collation_id: opt(z.string()),
    collation_count: opt(z.number()),
    is_active: opt(z.boolean()),
    start_date: opt(z.number()),
    end_date: opt(z.number()),
    publisher_platform: opt(z.array(z.string())),
    snapshot: RawSnapshot,
  })
  .loose();
const RawConnection = z.object({
  count: opt(z.number()),
  page_info: opt(z.object({ has_next_page: opt(z.boolean()) }).loose()),
  edges: z.array(z.object({ node: z.object({ collated_results: z.array(z.unknown()) }).loose() })),
});

export function buildLibraryUrl(query: LibraryQuery): string {
  const params = new URLSearchParams({
    active_status: "active",
    ad_type: "all",
    country: "GE",
    is_targeted_country: "false",
    media_type: query.mediaType ?? "all",
  });
  if (query.kind === "keyword") {
    params.set("q", query.term);
    params.set("search_type", "keyword_unordered");
  } else {
    params.set("search_type", "page");
    params.set("view_all_page_id", query.pageId);
  }
  return `${LIBRARY_URL}?${params.toString()}`;
}

/** Link to the same search on the real site, for the dashboard. */
export function publicLibraryUrl(query: LibraryQuery): string {
  return buildLibraryUrl(query);
}

class CookieJar {
  private readonly cookies = new Map<string, string>();
  absorb(res: Response) {
    for (const header of res.headers.getSetCookie()) {
      const pair = header.split(";", 1)[0]!;
      const eq = pair.indexOf("=");
      if (eq > 0) this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }
  header(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

async function timedFetch(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch (err) {
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
      throw new AdLibraryError("timeout", `Ad Library did not answer within ${REQUEST_TIMEOUT_MS / 1000}s.`);
    }
    throw new AdLibraryError("http", `Ad Library request failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * One visitor session: the challenge cookie (and whatever else Meta sets) is kept and reused for every
 * search in a scan. Solving a fresh challenge for every request looked like many new visitors from one
 * IP, and Meta started refusing after ~7 of them (observed 2026-09-27); one session browsing several
 * searches is what a real visitor does.
 */
export class LibrarySession {
  private jar = new CookieJar();

  private async load(url: string): Promise<Response> {
    const cookie = this.jar.header();
    const res = await timedFetch(url, { headers: cookie ? { ...NAV_HEADERS, cookie } : NAV_HEADERS });
    this.jar.absorb(res);
    return res;
  }

  private async solve(html: string, referer: string): Promise<boolean> {
    const verifyPath = /fetch\('(\/__rd_verify_[^']+)'/.exec(html)?.[1];
    if (!verifyPath) return false;
    const verify = await timedFetch(`https://www.facebook.com${verifyPath}`, {
      method: "POST",
      headers: { "user-agent": USER_AGENT, origin: "https://www.facebook.com", referer, cookie: this.jar.header() },
    });
    this.jar.absorb(verify);
    return true;
  }

  /** GETs a library URL, solving the rd_challenge interstitial when Meta serves it. */
  async fetchHtml(url: string): Promise<string> {
    for (let attempt = 1; attempt <= 2; attempt++) {
      let res = await this.load(url);
      let html = await res.text();
      if (res.status === 403 && (await this.solve(html, url))) {
        res = await this.load(url);
        html = await res.text();
      }
      if (res.status === 200) return html;
      if (res.status !== 403) throw new AdLibraryError("http", `Ad Library answered HTTP ${res.status}.`);
      if (attempt === 1) {
        // Refused even after the challenge: back off like a person would, then start over clean.
        await new Promise((resolve) => setTimeout(resolve, 45_000 + Math.random() * 30_000));
        this.jar = new CookieJar();
      }
    }
    throw new AdLibraryError("challenge", "Ad Library kept refusing after its challenge — scanning paused until the next run.");
  }
}

function findConnection(value: unknown): unknown {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if ("search_results_connection" in record) return record.search_results_connection;
  for (const child of Object.values(record)) {
    const found = findConnection(child);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Extracts the embedded first page of results from the library HTML. Exported for tests. */
export function parseLibraryHtml(html: string): LibraryResult {
  if (/"xfb_ad_library_is_captcha_required":true/.test(html)) {
    throw new AdLibraryError("captcha", "Ad Library is asking for a captcha — scanning paused.");
  }
  const blocks = html.matchAll(/<script type="application\/json"[^>]*>([\s\S]*?)<\/script>/g);
  for (const [, block] of blocks) {
    if (!block || !block.includes("search_results_connection")) continue;
    let json: unknown;
    try {
      json = JSON.parse(block);
    } catch {
      continue;
    }
    const conn = RawConnection.safeParse(findConnection(json));
    if (!conn.success) continue;
    const ads: LibraryAd[] = [];
    for (const edge of conn.data.edges) {
      for (const item of edge.node.collated_results) {
        const parsed = RawAd.safeParse(item);
        if (parsed.success) ads.push(normalizeAd(parsed.data, item));
      }
    }
    return { total: conn.data.count ?? null, hasMore: conn.data.page_info?.has_next_page ?? false, ads };
  }
  // A page with no results still embeds an (empty) connection, so reaching here means the page
  // layout changed — the one failure that needs a code fix rather than a retry.
  throw new AdLibraryError("layout", "Ad Library page no longer embeds search results — the collector needs updating.");
}

const PLACEHOLDER = /\{\{[^}]+\}\}/;
const clean = (text: string | null | undefined) => {
  const trimmed = text?.trim();
  return trimmed && !PLACEHOLDER.test(trimmed) ? trimmed : null;
};
const fromUnix = (seconds: number | null | undefined) => (seconds ? new Date(seconds * 1000) : null);

function normalizeAd(ad: z.infer<typeof RawAd>, raw: unknown): LibraryAd {
  const s = ad.snapshot;
  const firstCard = s.cards?.[0];
  const media: AdMedia[] = [];
  for (const video of s.videos ?? []) {
    const url = video.video_sd_url ?? video.video_hd_url;
    if (url) media.push({ kind: "video", url, posterUrl: video.video_preview_image_url ?? undefined });
  }
  for (const image of s.images ?? []) {
    const url = image.original_image_url ?? image.resized_image_url;
    if (url) media.push({ kind: "image", url });
  }
  for (const card of s.cards ?? []) {
    const video = card.video_sd_url ?? card.video_hd_url;
    if (video) media.push({ kind: "video", url: video, posterUrl: card.video_preview_image_url ?? undefined });
    else {
      const image = card.original_image_url ?? card.resized_image_url;
      if (image) media.push({ kind: "image", url: image });
    }
  }

  // Dynamic-product and dynamic-creative ads keep `{{product.name}}` templates at the top level
  // and the real copy on their cards.
  return {
    adArchiveId: ad.ad_archive_id,
    pageId: ad.page_id,
    pageName: s.page_name ?? ad.page_name ?? ad.page_id,
    profileUrl: s.page_profile_uri ?? null,
    pictureUrl: s.page_profile_picture_url ?? null,
    likeCount: s.page_like_count ?? null,
    pageCategories: s.page_categories ?? [],
    collationId: ad.collation_id ?? null,
    collationCount: ad.collation_count ?? null,
    isActive: ad.is_active ?? true,
    startDate: fromUnix(ad.start_date) ?? new Date(),
    lastDeliveryDate: fromUnix(ad.end_date),
    platforms: ad.publisher_platform ?? [],
    displayFormat: s.display_format ?? null,
    ctaType: s.cta_type ?? firstCard?.cta_type ?? null,
    ctaText: s.cta_text ?? firstCard?.cta_text ?? null,
    title: clean(s.title) ?? clean(firstCard?.title),
    body: clean(s.body?.text) ?? clean(firstCard?.body),
    linkUrl: s.link_url ?? firstCard?.link_url ?? null,
    linkDescription: clean(s.link_description) ?? clean(firstCard?.link_description),
    media: media.slice(0, 10),
    raw,
  };
}

/** One Ad Library search (first 30 results). Pass the scan's session to reuse its cookies. */
export async function searchAdLibrary(query: LibraryQuery, session = new LibrarySession()): Promise<LibraryResult> {
  return parseLibraryHtml(await session.fetchHtml(buildLibraryUrl(query)));
}

/**
 * Downloads a CDN asset (thumbnail or video) from an Ad Library media URL. Returns null instead of
 * throwing: a missing thumbnail must never fail a scan.
 */
export async function downloadAdAsset(url: string, maxBytes: number): Promise<{ bytes: Buffer; mimeType: string } | null> {
  try {
    const res = await fetch(url, { headers: { "user-agent": USER_AGENT }, signal: AbortSignal.timeout(60_000) });
    if (!res.ok) return null;
    const declared = Number(res.headers.get("content-length") ?? 0);
    if (declared > maxBytes) return null;
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.byteLength > maxBytes) return null;
    return { bytes, mimeType: res.headers.get("content-type")?.split(";")[0] ?? "application/octet-stream" };
  } catch {
    return null;
  }
}
