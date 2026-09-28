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
 *   dates, duplicate counts, placements, creative text and CDN media URLs, plus `count` (every
 *   matching ad) and `page_info.has_next_page` — the ONLY reliable "this was everything" signal.
 * - The "Most recent" order (sort_data relevancy_monthly_grouped desc) and an exclusive
 *   `start_date[max]` are honored on that first page, so a search is read completely by walking
 *   back in time 30 ads per load (collect.ts). Photo ads with text on them are media type `meme`,
 *   not `image`.
 * - Every page echoes the filters the server actually applied (its SSR preloader variables). A
 *   filter it silently drops — start_date with min == max, for one — shows up there, and such a page
 *   must never be treated as the filtered search (`echoMismatch`).
 *
 * What does not: the GraphQL pagination request (AdLibrarySearchPaginationQuery) answers "Rate
 * limit exceeded" (1675004) to anything but a real browser session. Two other GraphQL queries do
 * answer this session (adLibraryGraphql.ts).
 *
 * This is Meta's undocumented page format and can change without notice. Every failure mode
 * surfaces as an AdLibraryError with a `kind`, so the dashboard can say "the collector broke"
 * instead of silently reporting zero competitors.
 */

const LIBRARY_URL = "https://www.facebook.com/ads/library/";
export const USER_AGENT =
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

/** `meme` = image with text on it (most product photos); `none` = text-only. */
export type MediaType = "all" | "video" | "meme" | "image" | "image_and_meme" | "none";
export type Platform = "facebook" | "instagram" | "audience_network" | "messenger" | "whatsapp" | "threads";

/** What is searched: a keyword (optionally one advertiser's ads for it) or one advertiser's page. */
export type LibraryTarget = { kind: "keyword"; term: string; advertiserId?: string } | { kind: "page"; pageId: string };
export type LibraryFilters = {
  mediaType?: MediaType;
  /** "recent" = the site's "Most recent" order, newest first. Default: Meta's own ranking. */
  sort?: "recent";
  /**
   * Delivery window as Pacific-time days (YYYY-MM-DD), `max` EXCLUSIVE. For live ads this means
   * "started before max". Never min == max: the server silently drops both and answers unfiltered.
   */
  startDate?: { min: string; max: string };
  platform?: Platform;
  /** content_languages[0], e.g. "ka". */
  language?: string;
};
export type LibraryQuery = LibraryTarget & LibraryFilters;

export type AdMedia = { kind: "image" | "video"; url: string; posterUrl?: string };
/** One carousel / catalogue card (snapshot.cards[i]). */
export type AdCard = { title: string | null; body: string | null; linkDescription: string | null; linkUrl: string | null; caption: string | null };
/** Library flags that are not columns (competitor_ad.flags). */
export type AdFlags = {
  /** True for multi-country / EU-delivered advertisers: a local-vs-foreign signal, not a filter. */
  isAaaEligible: boolean | null;
  /** e.g. "China state-controlled media" — noise the "CCTV" keyword pulls in. */
  stateMediaLabel: string | null;
  /** Meta limited delivery as a likely scam (regional_regulation_data.tw_anti_scam). */
  antiScamLimited: boolean | null;
  /** "Total active time" in seconds — only on brand-new or just-restarted ads. */
  totalActiveTimeSec: number | null;
  /** Lead-form / instant-experience copy. */
  extraTexts: string[];
  extraLinks: string[];
};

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
  /** Landing domain printed on the ad (snapshot.caption), e.g. smart-camera.sakartveloshop.com. */
  landingDomain: string | null;
  cards: AdCard[];
  flags: AdFlags;
  media: AdMedia[];
  raw: unknown;
};

/** The filters the server says it applied (SSR preloader variables). */
export type LibraryEcho = z.infer<typeof EchoVariables>;
export type EchoFilter = "echo" | "mediaType" | "startDate" | "sort" | "platform" | "language" | "advertiser";
export type EchoCheck = {
  /** The search itself (keyword / advertiser / country / status) was not honored: the ads belong to another search. */
  foreign: boolean;
  /** Requested filters the server dropped (or could not be verified: "echo"). */
  dropped: EchoFilter[];
  problems: string[];
};

export type LibraryResult = {
  /** `count`: every ad matching the search, including ones past this page (and ones Meta never lists). */
  total: number | null;
  /** `page_info.has_next_page` — false means this page listed everything the library will show. */
  hasMore: boolean;
  ads: LibraryAd[];
  /** Start of the FIRST ad of the last result group — a walk's cursor (collated siblings can be older). */
  lastGroupStart: Date | null;
  /** Raw results that failed to parse: a layout-drift signal (their ads are missing from `ads`). */
  dropped: number;
  echo: LibraryEcho | null;
  /** A requested filter did not come back in the echo — this page is NOT the search that was asked for. */
  echoMismatch: boolean;
  echoCheck: EchoCheck;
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

// ─── Ad Library days ─────────────────────────────────────────────────────────────────────

const PT_DAY = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" });
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The Ad Library's day for a moment: Pacific time (start dates sit at 07:00/08:00 UTC). Windows are
 * built from this, never from the server's local date — Tbilisi runs a day ahead 11 hours a day.
 */
export function ptDay(date: Date): string {
  const parts = Object.fromEntries(PT_DAY.formatToParts(date).map((p) => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function addDays(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// ─── URLs ────────────────────────────────────────────────────────────────────────────────

export function buildLibraryUrl(query: LibraryQuery): string {
  const params: [string, string][] = [
    ["active_status", "active"],
    ["ad_type", "all"],
    ["country", "GE"],
    ["is_targeted_country", "false"],
    ["media_type", query.mediaType ?? "all"],
  ];
  if (query.kind === "keyword") params.push(["q", query.term], ["search_type", "keyword_unordered"]);
  else params.push(["search_type", "page"], ["view_all_page_id", query.pageId]);
  if (query.sort === "recent") params.push(["sort_data[mode]", "relevancy_monthly_grouped"], ["sort_data[direction]", "desc"]);
  if (query.startDate) {
    const { min, max } = query.startDate;
    if (!DAY_RE.test(min) || !DAY_RE.test(max) || min >= max) {
      throw new RangeError(`Bad Ad Library window ${min}..${max}: max is exclusive and must be after min.`);
    }
    params.push(["start_date[min]", min], ["start_date[max]", max]);
  }
  if (query.platform) params.push(["publisher_platforms[0]", query.platform]);
  if (query.language) params.push(["content_languages[0]", query.language]);
  if (query.kind === "keyword" && query.advertiserId) params.push(["page_ids[0]", query.advertiserId]);
  // Keys keep literal [] like the site's own links (the form every parameter was verified in).
  return `${LIBRARY_URL}?${params.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&")}`;
}

/** Link to the same search on the real site, for the dashboard. */
export function publicLibraryUrl(query: LibraryQuery): string {
  return buildLibraryUrl(query);
}

// ─── the visitor session ─────────────────────────────────────────────────────────────────

class CookieJar {
  private readonly cookies = new Map<string, string>();
  absorb(res: Response) {
    for (const header of res.headers.getSetCookie()) {
      const pair = header.split(";", 1)[0]!;
      const eq = pair.indexOf("=");
      if (eq > 0) this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }
  has(name: string): boolean {
    return this.cookies.has(name);
  }
  header(extra: Record<string, string> = {}): string {
    return [...this.cookies, ...Object.entries(extra)].map(([k, v]) => `${k}=${v}`).join("; ");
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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Tokens a library page hands its own GraphQL client — what adLibraryGraphql.ts sends back. */
export type PageTokens = {
  lsd: string;
  jazoest: string;
  rev: string;
  spinT: string;
  hsi: string;
  hasteSession: string;
  jsDatr: string | null;
  sessionId: string | null;
  /** The page they came from (the GraphQL referer). */
  url: string;
};

function readTokens(html: string, url: string): PageTokens | null {
  const grab = (re: RegExp) => re.exec(html)?.[1] ?? null;
  const lsd = grab(/"LSD",\[\],\{"token":"([^"]+)"/);
  if (!lsd) return null;
  return {
    lsd,
    // What the page's own forms send: "2" + the sum of the lsd's character codes.
    jazoest: `2${[...lsd].reduce((sum, c) => sum + c.charCodeAt(0), 0)}`,
    rev: grab(/"server_revision":(\d+)/) ?? "",
    spinT: grab(/"__spin_t":(\d+)/) ?? "",
    hsi: grab(/"hsi":"(\d+)"/) ?? "",
    hasteSession: grab(/"haste_session":"([^"]+)"/) ?? "",
    jsDatr: grab(/"_js_datr":\{"value":"([^"]+)"/),
    sessionId: grab(/"sessionID":"([0-9a-f-]{36})"/),
    url,
  };
}

export type SessionOptions = {
  /**
   * After a refusal that survives the challenge, wait 45-75s and try once more with a clean jar
   * (default true). Verification runs turn it off: they stop at the first persistent 403.
   */
  freshJarRetry?: boolean;
  /** Pause between consecutive facebook.com requests, ms (default 5-9 s). */
  gapMs?: [number, number];
};

/**
 * One visitor session: the challenge cookie (and whatever else Meta sets) is kept and reused for every
 * search in a scan. Solving a fresh challenge for every request looked like many new visitors from one
 * IP, and Meta started refusing after ~7 of them (observed 2026-09-27); one session browsing several
 * searches is what a real visitor does. The session also paces its requests and counts them, so
 * every caller shares one polite rhythm and one request budget.
 */
export class LibrarySession {
  private jar = new CookieJar();
  private lastRequestAt = 0;
  private pageTokens: PageTokens | null = null;
  private readonly freshJarRetry: boolean;
  private readonly gapMs: [number, number];
  /** Library page loads made (a challenge solved inside a load is part of that load). */
  loads = 0;
  /** GraphQL POSTs made. */
  posts = 0;

  constructor(options: SessionOptions = {}) {
    this.freshJarRetry = options.freshJarRetry ?? true;
    this.gapMs = options.gapMs ?? [5_000, 9_000];
  }

  /** Every facebook.com request this session made. */
  get requests(): number {
    return this.loads + this.posts;
  }

  /** GraphQL tokens from the latest page this session loaded (null before the first page). */
  tokens(): PageTokens | null {
    return this.pageTokens;
  }

  private async pace() {
    if (!this.lastRequestAt) return;
    const [min, max] = this.gapMs;
    const wait = this.lastRequestAt + min + Math.random() * (max - min) - Date.now();
    if (wait > 0) await sleep(wait);
  }

  private async get(url: string): Promise<Response> {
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
      await this.pace();
      this.loads++;
      let status = 0;
      try {
        let res = await this.get(url);
        let html = await res.text();
        if (res.status === 403 && (await this.solve(html, url))) {
          res = await this.get(url);
          html = await res.text();
        }
        status = res.status;
        if (status === 200) {
          this.pageTokens = readTokens(html, url) ?? this.pageTokens;
          return html;
        }
      } finally {
        this.lastRequestAt = Date.now();
      }
      if (status !== 403) throw new AdLibraryError("http", `Ad Library answered HTTP ${status}.`);
      if (attempt === 2 || !this.freshJarRetry) break;
      // Refused even after the challenge: back off like a person would, then start over clean.
      await sleep(45_000 + Math.random() * 30_000);
      this.jar = new CookieJar();
    }
    throw new AdLibraryError("challenge", "Ad Library kept refusing after its challenge — scanning paused until the next run.");
  }

  /**
   * A same-origin form POST with this session's cookies (plus the `_js_datr` cookie the page's own
   * script would set). Throws AdLibraryError only for network failures and timeouts.
   */
  async postForm(url: string, body: URLSearchParams, headers: Record<string, string>): Promise<{ status: number; text: string }> {
    await this.pace();
    this.posts++;
    try {
      const jsDatr = this.pageTokens?.jsDatr;
      const cookie = this.jar.header(jsDatr && !this.jar.has("_js_datr") ? { _js_datr: jsDatr } : {});
      const res = await timedFetch(url, { method: "POST", body, headers: { ...headers, cookie } });
      this.jar.absorb(res);
      return { status: res.status, text: await res.text() };
    } finally {
      this.lastRequestAt = Date.now();
    }
  }
}

// ─── parsing ─────────────────────────────────────────────────────────────────────────────

// Only the fields this app reads are declared; `.loose()` keeps whatever else Meta sends so the
// raw snapshot can still be stored. Everything is optional/nullable because Meta omits fields
// per ad format rather than sending nulls consistently. Fields added for v2 also `.catch(null)`:
// an unexpected type there must blank that one field, never drop the whole ad.
const opt = <T extends z.ZodType>(schema: T) => schema.nullish();
const soft = <T extends z.ZodType>(schema: T) => schema.nullish().catch(null);
const RawCard = z
  .object({
    body: opt(z.string()),
    title: opt(z.string()),
    link_url: opt(z.string()),
    link_description: opt(z.string()),
    caption: soft(z.string()),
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
    caption: soft(z.string()),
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
    extra_texts: soft(z.array(z.object({ text: opt(z.string()) }).loose())),
    extra_links: soft(z.array(z.string())),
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
    is_aaa_eligible: soft(z.boolean()),
    state_media_run_label: soft(z.string()),
    total_active_time: soft(z.number()),
    regional_regulation_data: soft(z.object({ tw_anti_scam: soft(z.object({ is_limited_delivery: soft(z.boolean()) }).loose()) }).loose()),
    snapshot: RawSnapshot,
  })
  .loose();
const RawConnection = z.object({
  count: opt(z.number()),
  page_info: opt(z.object({ has_next_page: opt(z.boolean()) }).loose()),
  edges: z.array(z.object({ node: z.object({ collated_results: z.array(z.unknown()) }).loose() })),
});
const EchoVariables = z
  .object({
    activeStatus: z.string().nullish(),
    country: z.string().nullish(),
    mediaType: z.string().nullish(),
    searchType: z.string().nullish(),
    queryString: z.string().nullish(),
    viewAllPageID: z.string().nullish(),
    startDate: z.object({ min: z.string().nullish(), max: z.string().nullish() }).loose().nullish(),
    sortData: z.object({ mode: z.string().nullish(), direction: z.string().nullish() }).loose().nullish(),
    publisherPlatforms: z.array(z.string()).nullish(),
    contentLanguages: z.array(z.string()).nullish(),
    pageIDs: z.array(z.string()).nullish(),
  })
  .loose();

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

/** The JSON value starting at the first `{`/`[` after `marker` (string-aware bracket matching). */
function jsonAfter(text: string, marker: string, from: number): unknown {
  const at = text.indexOf(marker, from);
  if (at < 0) return undefined;
  let i = at + marker.length;
  while (i < text.length && text[i] !== "{" && text[i] !== "[") i++;
  const open = text[i];
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  for (let j = i; j < text.length; j++) {
    const c = text[j];
    if (inString) {
      if (c === "\\") j++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === open) depth++;
    else if (c === close && --depth === 0) {
      try {
        return JSON.parse(text.slice(i, j + 1));
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/** What the server parsed out of the URL: the SSR preloader's query variables. Exported for tests. */
export function readEcho(html: string): LibraryEcho | null {
  const at = html.indexOf('"preloaderID":"adp_AdLibraryFoundationRootQueryRelayPreloader_');
  if (at < 0) return null;
  const parsed = EchoVariables.safeParse(jsonAfter(html, '"variables":', at));
  return parsed.success ? parsed.data : null;
}

const normText = (s: string) => s.normalize("NFC").trim().toLowerCase().replace(/\s+/g, " ");

/** Compares the echo with the query. Exported for tests. */
export function checkEcho(query: LibraryQuery, echo: LibraryEcho | null): EchoCheck {
  if (!echo) return { foreign: false, dropped: ["echo"], problems: ["the page did not echo its filters"] };
  const problems: string[] = [];
  const dropped = new Set<EchoFilter>();
  let foreign = false;
  // A base field that is missing cannot be verified (incomplete); one with the wrong value means
  // the page answers a different search (foreign).
  const base = (name: string, actual: string | null | undefined, expected: string, same = (a: string) => a === expected) => {
    if (actual === null || actual === undefined) {
      dropped.add("echo");
      problems.push(`no ${name} in the echo`);
    } else if (!same(actual)) {
      foreign = true;
      problems.push(`${name} is "${actual}", not "${expected}"`);
    }
  };
  const filter = (ok: boolean, name: EchoFilter, message: string) => {
    if (ok) return;
    dropped.add(name);
    problems.push(message);
  };

  if (echo.activeStatus && echo.activeStatus !== "active") base("status", echo.activeStatus, "active");
  if (echo.country && echo.country !== "GE") base("country", echo.country, "GE");
  if (query.kind === "keyword") {
    base("search type", echo.searchType, "keyword_unordered");
    base("query", echo.queryString, query.term, (a) => normText(a) === normText(query.term));
  } else {
    base("search type", echo.searchType, "page");
    base("advertiser page", echo.viewAllPageID, query.pageId);
  }
  const media = query.mediaType ?? "all";
  filter((echo.mediaType ?? "all") === media, "mediaType", `media type ${echo.mediaType ?? "all"} instead of ${media}`);
  const window = echo.startDate;
  if (query.startDate) {
    filter(
      window?.min === query.startDate.min && window?.max === query.startDate.max,
      "startDate",
      `date window ${window?.min ?? "none"}..${window?.max ?? "none"} instead of ${query.startDate.min}..${query.startDate.max}`,
    );
  } else {
    filter(!window?.min && !window?.max, "startDate", `an unrequested date window ${window?.min}..${window?.max}`);
  }
  if (query.sort === "recent") {
    filter(
      echo.sortData?.mode === "SORT_BY_RELEVANCY_MONTHLY_GROUPED" && echo.sortData?.direction === "DESCENDING",
      "sort",
      `sort ${echo.sortData ? `${echo.sortData.mode}/${echo.sortData.direction}` : "default"} instead of most recent`,
    );
  }
  if (query.platform) {
    const platform = query.platform;
    filter((echo.publisherPlatforms ?? []).some((p) => p.toLowerCase() === platform), "platform", `platform filter ${platform} dropped`);
  }
  if (query.language) {
    const language = query.language.toLowerCase();
    filter((echo.contentLanguages ?? []).some((l) => l.toLowerCase() === language), "language", `language filter ${language} dropped`);
  }
  if (query.kind === "keyword" && query.advertiserId) {
    filter((echo.pageIDs ?? []).includes(query.advertiserId), "advertiser", `advertiser filter ${query.advertiserId} dropped`);
  }
  return { foreign, dropped: [...dropped], problems };
}

const NO_ECHO_CHECK: EchoCheck = { foreign: false, dropped: [], problems: [] };

function rawStart(item: unknown): Date | null {
  const start = item && typeof item === "object" ? (item as { start_date?: unknown }).start_date : undefined;
  return typeof start === "number" && start > 0 ? new Date(start * 1000) : null;
}

/**
 * Extracts the embedded first page of results from the library HTML. With `query`, also checks the
 * server's echo of the filters against it (searchAdLibrary always passes it). Exported for tests.
 */
export function parseLibraryHtml(html: string, query?: LibraryQuery): LibraryResult {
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
    let dropped = 0;
    for (const edge of conn.data.edges) {
      for (const item of edge.node.collated_results) {
        const parsed = RawAd.safeParse(item);
        if (parsed.success) ads.push(normalizeAd(parsed.data, item));
        else dropped++;
      }
    }
    const total = conn.data.count ?? null;
    const lastEdge = conn.data.edges[conn.data.edges.length - 1];
    const echo = readEcho(html);
    const echoCheck = query ? checkEcho(query, echo) : NO_ECHO_CHECK;
    return {
      total,
      // Without page_info, only count arithmetic can say the page held everything.
      hasMore: conn.data.page_info?.has_next_page ?? (total === null || total > ads.length),
      ads,
      lastGroupStart: rawStart(lastEdge?.node.collated_results[0]),
      dropped,
      echo,
      echoMismatch: echoCheck.foreign || echoCheck.dropped.length > 0,
      echoCheck,
    };
  }
  // A page with no results still embeds an (empty) connection, so reaching here means the page
  // layout changed (or one of the occasional result-less shells — searchAdLibrary retries those).
  const title = /<title[^>]*>([^<]{0,80})/.exec(html)?.[1]?.trim();
  throw new AdLibraryError(
    "layout",
    `Ad Library page no longer embeds search results (${html.length} bytes${title ? `, "${title}"` : ""}) — the collector needs updating.`,
  );
}

const PLACEHOLDER = /\{\{[^}]+\}\}/;
const clean = (text: string | null | undefined) => {
  const trimmed = text?.trim();
  return trimmed && !PLACEHOLDER.test(trimmed) ? trimmed : null;
};
const fromUnix = (seconds: number | null | undefined) => (seconds ? new Date(seconds * 1000) : null);

/** "https://www.Shop.ge/x" or "shop.ge" → "shop.ge"; anything that is not a host → null. */
export function domainOf(text: string | null | undefined): string | null {
  const lowered = text?.trim().toLowerCase();
  if (!lowered) return null;
  const host = lowered.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").split(/[/?#\s]/, 1)[0]!.replace(/^www\./, "");
  return /^[^\s./:@]+(\.[^\s./:@]+)+$/.test(host) ? host : null;
}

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
  const cards: AdCard[] = (s.cards ?? [])
    .map((card) => ({
      title: clean(card.title),
      body: clean(card.body),
      linkDescription: clean(card.link_description),
      linkUrl: card.link_url ?? null,
      caption: clean(card.caption),
    }))
    .filter((card) => card.title || card.body || card.linkDescription || card.linkUrl || card.caption);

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
    landingDomain: domainOf(s.caption) ?? domainOf(firstCard?.caption),
    cards,
    flags: {
      isAaaEligible: ad.is_aaa_eligible ?? null,
      stateMediaLabel: clean(ad.state_media_run_label),
      antiScamLimited: ad.regional_regulation_data?.tw_anti_scam?.is_limited_delivery ?? null,
      totalActiveTimeSec: ad.total_active_time ?? null,
      extraTexts: (s.extra_texts ?? []).map((t) => clean(t.text)).filter((t): t is string => t !== null),
      extraLinks: (s.extra_links ?? []).filter((l) => l.trim().length > 0),
    },
    media: media.slice(0, 10),
    raw,
  };
}

/** Re-reads a stored raw result (competitor_ad.rawSnapshot), e.g. to fill fields added after it was stored. */
export function libraryAdFromRaw(raw: unknown): LibraryAd | null {
  const parsed = RawAd.safeParse(raw);
  return parsed.success ? normalizeAd(parsed.data, raw) : null;
}

/** One Ad Library search (its first 30 results). Pass the scan's session to reuse its cookies. */
export async function searchAdLibrary(query: LibraryQuery, session = new LibrarySession()): Promise<LibraryResult> {
  const url = buildLibraryUrl(query);
  try {
    return parseLibraryHtml(await session.fetchHtml(url), query);
  } catch (err) {
    // Meta now and then answers 200 with a shell that has no results in it (2026-09-28: the first
    // load of a fresh session; the same URL was fine a few seconds later). A real layout change
    // fails twice. The retry is a real request: the session counts it and paces it.
    if (!(err instanceof AdLibraryError) || err.kind !== "layout") throw err;
    return parseLibraryHtml(await session.fetchHtml(url), query);
  }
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
