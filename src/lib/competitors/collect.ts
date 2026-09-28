import {
  addDays,
  ptDay,
  type LibraryAd,
  type LibraryFilters,
  type LibraryQuery,
  type LibraryResult,
  type LibraryTarget,
  type MediaType,
} from "@/lib/competitors/adLibrary";

/**
 * Reads EVERY live ad of one Ad Library search — an advertiser's page or a keyword — with plain page
 * loads of 30 ads each (research_adlibrary.md §5):
 *
 *   newest 30 ("Most recent" order) → cursor c = the Pacific-time start day of the LAST result
 *   group's first ad → reload with start_date[max] = c + 1 (live ads that started on or before c)
 *   → repeat until has_next_page is false.
 *
 * - `has_next_page` is the only completeness signal; `count` only detects gaps. After each step,
 *   (previous count − this count) ads started after c, and every one of them must already be read.
 *   "Most recent" is relevance within a month, so a newer ad can sit past position 30: on a gap the
 *   window is re-read ONCE per media type (SPLIT_MEDIA).
 * - More than 30 ads on one day cannot be narrowed by date: that window is walked per media type,
 *   and a media type with more than 30 on one day stays partial.
 * - Media types only prove anything when their counts add up to the window's count: measured
 *   2026-09-28 on "კამერა", video 50 + image_and_meme 27 + none 0 = 77 of 79, while `image` (1) and
 *   `meme` (0) missed the 20 plain IMAGE ads that `meme` holds on a page search.
 * - A load whose echo shows a dropped filter ends the walk incomplete (its ads still count as
 *   sightings unless the page answered a different search altogether).
 * - `count` can exceed what the library will ever list (hidden ads): the difference is `shortfall`.
 *
 * The loader is injected so this is unit-testable (collect.test.ts); it never touches the database.
 */

export type WalkBase = LibraryTarget & Pick<LibraryFilters, "platform" | "language">;

/** One load of the walk: which window and media type, and what it held. */
export type WalkSlice = {
  media: MediaType;
  /** Exclusive Pacific-time start-day bound, or null for the unwindowed first load. */
  before: string | null;
  total: number | null;
  read: number;
  hasMore: boolean;
  note?: string;
};

export type WalkResult = {
  /** Distinct ads read (all verified to belong to this search). */
  ads: LibraryAd[];
  /** Ended with has_next_page=false everywhere, with every gap read or proven hidden. */
  complete: boolean;
  /** `count` of the first load: every live ad the library says matches. */
  total: number | null;
  /** Loads this call made (a pre-loaded `first` page is not counted). */
  loads: number;
  /** Ads the library counts but the walk could not read. */
  shortfall: number;
  slices: WalkSlice[];
  /** Why the walk is not complete (or what it noticed), for the scan log. */
  problems: string[];
  /** The error that stopped a load, if one did. */
  error: unknown;
};

export type WalkOptions = {
  load: (query: LibraryQuery) => Promise<LibraryResult>;
  /** Loads this walk may make. */
  maxLoads: number;
  /** An already-loaded first page (same search, "Most recent", media all, no window) to continue from. */
  first?: LibraryResult;
};

/** Complete AND every counted ad read: the only walks that may mark unseen ads as switched off. */
export function isExact(walk: Pick<WalkResult, "complete" | "shortfall">): boolean {
  return walk.complete && walk.shortfall === 0;
}

/** The window floor: live ads deliver after any past date, so it only has to precede the cursor. */
const EARLIEST = "2020-01-01";
/** The media types a window is split into: image_and_meme also covers plain images on keyword searches. */
export const SPLIT_MEDIA: readonly MediaType[] = ["video", "image_and_meme", "none"];

export async function walkQuery(base: WalkBase, options: WalkOptions): Promise<WalkResult> {
  const walk = new Walk(base, options);
  await walk.run();
  return walk.result();
}

/** A load's outcome: the page, a media filter the server does not support, or null = walk halted. */
type Outcome = LibraryResult | "unavailable" | null;

const describe = (media: MediaType, before: string | null) =>
  `${media === "all" ? "ads" : `${media} ads`}${before ? ` started before ${before}` : ""}`;

class Walk {
  private readonly seen = new Map<string, LibraryAd>();
  private readonly days = new Map<string, string>();
  private readonly slices: WalkSlice[] = [];
  private readonly problems: string[] = [];
  private loads = 0;
  private total: number | null = null;
  private incomplete = false;
  private halted = false;
  private splitUsed = false;
  private error: unknown = null;

  constructor(
    private readonly base: WalkBase,
    private readonly options: WalkOptions,
  ) {}

  result(): WalkResult {
    const ads = [...this.seen.values()];
    return {
      ads,
      complete: !this.incomplete,
      total: this.total,
      loads: this.loads,
      shortfall: this.total === null ? 0 : Math.max(0, this.total - ads.length),
      slices: this.slices,
      problems: this.problems,
      error: this.error,
    };
  }

  async run(): Promise<void> {
    const first = this.options.first ? this.take(this.options.first, "all", null) : await this.fetch("all", null);
    if (!first || first === "unavailable") {
      this.incomplete = true;
      return;
    }
    this.total = first.total;
    await this.walkSlice("all", first, null);
  }

  private fail(message: string) {
    this.incomplete = true;
    this.problems.push(message);
  }

  private halt(message: string) {
    this.fail(message);
    this.halted = true;
  }

  private query(media: MediaType, before: string | null): LibraryQuery {
    const query: LibraryQuery = { ...this.base, mediaType: media, sort: "recent" };
    // min must stay below max (min == max makes the server drop the window without a word).
    if (before) query.startDate = { min: before > EARLIEST ? EARLIEST : addDays(before, -1), max: before };
    return query;
  }

  private async fetch(media: MediaType, before: string | null): Promise<Outcome> {
    if (this.halted) return null;
    if (this.loads >= this.options.maxLoads) {
      this.halt("request budget used up");
      return null;
    }
    this.loads++;
    let page: LibraryResult;
    try {
      page = await this.options.load(this.query(media, before));
    } catch (err) {
      this.error = err;
      this.halt(`load failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
    return this.take(page, media, before);
  }

  /** Bookkeeping every page shares: echo checks, sightings, the slice record. */
  private take(page: LibraryResult, media: MediaType, before: string | null): Outcome {
    const slice: WalkSlice = { media, before, total: page.total, read: page.ads.length, hasMore: page.hasMore };
    this.slices.push(slice);
    if (page.echoCheck.foreign) {
      slice.note = "answered a different search";
      this.halt(`${describe(media, before)}: the library answered a different search (${page.echoCheck.problems.join("; ")})`);
      return null;
    }
    // The search itself was honored, so these are real sightings even if a filter was dropped.
    for (const ad of page.ads) this.seen.set(ad.adArchiveId, ad);
    if (page.dropped > 0) this.fail(`${describe(media, before)}: ${page.dropped} ads could not be parsed`);
    if (page.echoMismatch) {
      if (media !== "all" && page.echoCheck.dropped.length === 1 && page.echoCheck.dropped[0] === "mediaType") {
        slice.note = "media type not supported";
        return "unavailable";
      }
      slice.note = "filter not applied";
      this.halt(`${describe(media, before)}: filter not applied (${page.echoCheck.problems.join("; ")})`);
      return null;
    }
    return page;
  }

  private dayOf(ad: LibraryAd): string {
    let day = this.days.get(ad.adArchiveId);
    if (!day) {
      day = ptDay(ad.startDate);
      this.days.set(ad.adArchiveId, day);
    }
    return day;
  }

  /** Ads read so far that started after `low` and before `high` (null = no upper bound). */
  private readBetween(low: string, high: string | null): number {
    let n = 0;
    for (const ad of this.seen.values()) {
      const day = this.dayOf(ad);
      if (day > low && (high === null || day < high)) n++;
    }
    return n;
  }

  /** Walks one media slice back in time from `page`: the newest ads that started before `top`. */
  private async walkSlice(media: MediaType, page: LibraryResult, top: string | null): Promise<void> {
    let current = page;
    let windowTop = top;
    while (current.hasMore) {
      // The LAST group's first ad, not the oldest ad on the page: collated siblings can be older.
      const cursor = current.lastGroupStart ? ptDay(current.lastGroupStart) : null;
      if (!cursor) {
        this.fail(`${describe(media, windowTop)}: no start date to continue from`);
        return;
      }
      const next = addDays(cursor, 1);
      if (windowTop !== null && next >= windowTop) {
        // Every listed ad started on the window's last day: a date window cannot narrow it further.
        if (media === "all") await this.splitStuck(current, windowTop, cursor);
        else this.fail(`more than a page of ${media} ads started on ${cursor}`);
        return;
      }
      const older = await this.fetch(media, next);
      if (older === null) return;
      if (older === "unavailable") {
        this.fail(`${describe(media, next)}: the media filter stopped working mid-walk`);
        return;
      }
      if ((await this.checkGap(media, current, older, cursor, windowTop)) === "covered") return;
      if (this.halted) return;
      current = older;
      windowTop = next;
    }
  }

  /**
   * (newer count − older count) ads started after `cursor` and before `top`; all must be read by now.
   * Returns "covered" when a media split proved every ad of the window has been read.
   */
  private async checkGap(
    media: MediaType,
    newer: LibraryResult,
    older: LibraryResult,
    cursor: string,
    top: string | null,
  ): Promise<"ok" | "covered"> {
    if (newer.total === null || older.total === null) {
      this.fail(`${describe(media, top)}: the library did not report how many ads match`);
      return "ok";
    }
    const expected = newer.total - older.total;
    if (this.readBetween(cursor, top) >= expected) return "ok";
    if (media === "all" && !this.splitUsed) {
      this.splitUsed = true;
      if ((await this.splitWindow(top, newer.total)) === "covered") return "covered";
      if (this.halted) return "ok";
      if (this.readBetween(cursor, top) >= expected) return "ok";
    }
    const missing = expected - this.readBetween(cursor, top);
    this.fail(`${missing} ${media === "all" ? "" : `${media} `}ads that started after ${cursor} could not be read`);
    return "ok";
  }

  /**
   * The window before `top`, once per media type. "covered" when the media counts add up to the
   * window's count and every slice was listed to the end — every readable ad of the window is read,
   * and whatever is still missing is hidden by the library itself.
   */
  private async splitWindow(top: string | null, windowTotal: number): Promise<"covered" | "partial"> {
    let sum = 0;
    let settled = true;
    for (const media of SPLIT_MEDIA) {
      const slice = await this.fetch(media, top);
      if (slice === null) return "partial";
      if (slice === "unavailable") continue;
      if (slice.total === null || slice.hasMore) settled = false;
      sum += slice.total ?? 0;
    }
    return settled && sum === windowTotal ? "covered" : "partial";
  }

  /** More than a page of ads on one day: walk the stuck window once per media type instead. */
  private async splitStuck(page: LibraryResult, top: string, cursor: string): Promise<void> {
    let sum = 0;
    let counted = true;
    for (const media of SPLIT_MEDIA) {
      const first = await this.fetch(media, top);
      if (first === null) return;
      if (first === "unavailable") continue;
      if (first.total === null) counted = false;
      sum += first.total ?? 0;
      await this.walkSlice(media, first, top);
      if (this.halted) return;
    }
    if (!counted || page.total === null || sum !== page.total) {
      this.fail(`media types hold ${sum} of the ${page.total ?? "?"} ads that started up to ${cursor}`);
    }
  }
}
