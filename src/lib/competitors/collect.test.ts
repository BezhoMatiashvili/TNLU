import { test } from "node:test";
import assert from "node:assert/strict";
import type { EchoCheck, LibraryAd, LibraryQuery, LibraryResult, MediaType } from "./adLibrary";
import { SPLIT_MEDIA, isExact, walkQuery, type WalkBase } from "./collect";

/**
 * A fake Ad Library with the behaviours the walk relies on (research_adlibrary.md): 30 ads per load,
 * newest-first groups, `start_date[max]` as "started before", media filters, collated siblings that
 * can be older than their group, ads the library counts but never lists, and dropped filters.
 */

type FakeMedia = "video" | "meme" | "image" | "none";
type Fake = { id: string; day: string; media: FakeMedia; hidden?: boolean; leader?: string };

const PAGE = 30;
const BASE: WalkBase = { kind: "page", pageId: "p1" };
// Noon UTC is the same Pacific day in summer and winter.
const at = (day: string) => new Date(`${day}T12:00:00Z`);
const OK: EchoCheck = { foreign: false, dropped: [], problems: [] };

function libraryAd(f: Fake): LibraryAd {
  return {
    adArchiveId: f.id,
    pageId: "p1",
    pageName: "Shop",
    profileUrl: null,
    pictureUrl: null,
    likeCount: null,
    pageCategories: [],
    collationId: null,
    collationCount: null,
    isActive: true,
    startDate: at(f.day),
    lastDeliveryDate: null,
    platforms: [],
    displayFormat: null,
    ctaType: null,
    ctaText: null,
    title: null,
    body: null,
    linkUrl: null,
    linkDescription: null,
    landingDomain: null,
    cards: [],
    flags: { isAaaEligible: null, stateMediaLabel: null, antiScamLimited: null, totalActiveTimeSec: null, extraTexts: [], extraLinks: [] },
    media: [],
    raw: null,
  };
}

/** `n` ads started on `day`, ids `${prefix}00`…, media cycling through `media`. */
function series(prefix: string, day: string, n: number, media: FakeMedia[] = ["video"]): Fake[] {
  return Array.from({ length: n }, (_, i) => ({ id: `${prefix}${String(i).padStart(2, "0")}`, day, media: media[i % media.length]! }));
}

const newestFirst = (a: Fake, b: Fake) => b.day.localeCompare(a.day) || a.id.localeCompare(b.id);

/** Groups newest first by their first ad; a sibling follows its leader whatever its own date. */
function listing(items: Fake[]): Fake[] {
  const ids = new Set(items.map((i) => i.id));
  const leaders = items.filter((i) => !i.leader || !ids.has(i.leader)).sort(newestFirst);
  return leaders.flatMap((l) => [l, ...items.filter((i) => i.leader === l.id)]);
}

type FakeOptions = {
  /** Reorders the media-"all" listing (relevance within a month, not date). */
  reorder?: (listed: Fake[]) => Fake[];
  /** Media types whose filter the server silently drops. */
  unsupported?: MediaType[];
  /** Overrides one load's result (by call number, 1-based). */
  tamper?: (call: number, result: LibraryResult) => LibraryResult;
};

function fakeLibrary(ads: Fake[], options: FakeOptions = {}) {
  const queries: LibraryQuery[] = [];
  const load = async (query: LibraryQuery): Promise<LibraryResult> => {
    queries.push(query);
    const asked = query.mediaType ?? "all";
    const unsupported = options.unsupported?.includes(asked) ?? false;
    const media = unsupported ? "all" : asked;
    const before = query.startDate?.max ?? null;
    if (query.startDate) assert.ok(query.startDate.min < query.startDate.max, "min must stay below max");
    const inMedia = (a: Fake) => media === "all" || a.media === media || (media === "image_and_meme" && (a.media === "image" || a.media === "meme"));
    const matching = ads.filter((a) => inMedia(a) && (before === null || a.day < before));
    let listed = listing(matching.filter((a) => !a.hidden));
    if (media === "all" && options.reorder) listed = options.reorder(listed);
    const page = listed.slice(0, PAGE);
    const last = page[page.length - 1];
    const lastLeader = last?.leader ? page.find((a) => a.id === last.leader) ?? last : last;
    const result: LibraryResult = {
      total: matching.length,
      hasMore: listed.length > PAGE,
      ads: page.map(libraryAd),
      lastGroupStart: lastLeader ? at(lastLeader.day) : null,
      dropped: 0,
      echo: null,
      echoMismatch: unsupported,
      echoCheck: unsupported ? { foreign: false, dropped: ["mediaType"], problems: [`media type all instead of ${asked}`] } : OK,
    };
    return options.tamper ? options.tamper(queries.length, result) : result;
  };
  return { load, queries };
}

const ids = (ads: LibraryAd[]) => ads.map((a) => a.adArchiveId).sort();

test("a search that fits on one page is complete after one load", async () => {
  const ads = [...series("a", "2026-09-20", 5), ...series("b", "2026-09-01", 7, ["meme"])];
  const lib = fakeLibrary(ads);
  const walk = await walkQuery(BASE, { load: lib.load, maxLoads: 10 });
  assert.equal(walk.loads, 1);
  assert.equal(walk.complete, true);
  assert.equal(walk.total, 12);
  assert.equal(walk.shortfall, 0);
  assert.ok(isExact(walk));
  assert.deepEqual(ids(walk.ads), ids(ads.map(libraryAd)));
  assert.equal(lib.queries[0]!.sort, "recent");
  assert.equal(lib.queries[0]!.startDate, undefined);
});

test("a long search is walked back in time with an inclusive date cursor", async () => {
  const days = ["2026-09-10", "2026-09-09", "2026-09-08", "2026-09-07", "2026-09-06", "2026-09-05", "2026-09-04", "2026-09-03", "2026-09-02", "2026-09-01"];
  const ads = days.flatMap((day, i) => series(`d${i}-`, day, 7, ["video", "meme"]));
  const lib = fakeLibrary(ads);
  const walk = await walkQuery(BASE, { load: lib.load, maxLoads: 10 });
  assert.equal(walk.complete, true);
  assert.equal(walk.ads.length, 70);
  assert.equal(walk.loads, 3);
  // Page 1 ends inside 09-06, so page 2 asks for ads started before 09-07 (09-06 included).
  assert.deepEqual(lib.queries[1]!.startDate, { min: "2020-01-01", max: "2026-09-07" });
  assert.deepEqual(lib.queries[2]!.startDate, { min: "2020-01-01", max: "2026-09-03" });
  assert.deepEqual(walk.problems, []);
});

test("an ad hidden past position 30 by relevance ordering is found by the media split", async () => {
  const ads = [
    ...series("a", "2026-09-20", 10),
    ...series("b", "2026-09-19", 10),
    ...series("c", "2026-09-18", 10),
    ...series("d", "2026-09-17", 10),
  ];
  ads[0]!.media = "meme"; // a00 — the one the ordering pushes back
  const lib = fakeLibrary(ads, {
    reorder: (listed) => {
      const late = listed.find((a) => a.id === "a00");
      if (!late) return listed;
      const rest = listed.filter((a) => a !== late);
      rest.splice(34, 0, late);
      return rest;
    },
  });
  const walk = await walkQuery(BASE, { load: lib.load, maxLoads: 10 });
  assert.equal(walk.complete, true, walk.problems.join("; "));
  assert.equal(walk.ads.length, 40);
  assert.ok(walk.ads.some((a) => a.adArchiveId === "a00"));
  // newest 30, the next window, then video / image_and_meme / none of the first window.
  assert.equal(walk.loads, 5);
  assert.deepEqual(lib.queries.slice(2).map((q) => q.mediaType), [...SPLIT_MEDIA]);
});

test("the boundary day is re-read without duplicating ads", async () => {
  const ads = [...series("a", "2026-09-10", 20), ...series("b", "2026-09-09", 20), ...series("c", "2026-09-08", 5)];
  const lib = fakeLibrary(ads);
  const walk = await walkQuery(BASE, { load: lib.load, maxLoads: 10 });
  assert.equal(walk.complete, true);
  assert.equal(walk.loads, 2);
  assert.equal(walk.ads.length, 45);
  assert.equal(new Set(walk.ads.map((a) => a.adArchiveId)).size, 45);
  assert.equal(lib.queries[1]!.startDate?.max, "2026-09-10");
});

test("the cursor is the last group's first ad, not an older collated sibling", async () => {
  const ads: Fake[] = [
    ...series("a", "2026-09-12", 10),
    ...series("b", "2026-09-11", 10),
    ...series("c", "2026-09-10", 14),
    { id: "s1", day: "2026-09-05", media: "video", leader: "c08" },
    ...series("d", "2026-09-09", 5),
  ];
  const lib = fakeLibrary(ads);
  const walk = await walkQuery(BASE, { load: lib.load, maxLoads: 10 });
  assert.equal(walk.complete, true, walk.problems.join("; "));
  assert.equal(walk.loads, 2);
  assert.equal(walk.ads.length, 40);
  assert.equal(lib.queries[1]!.startDate?.max, "2026-09-11");
});

test("more than 30 ads on one day are read per media type", async () => {
  const ads = [...series("a", "2026-09-15", 40, ["video", "meme"]), ...series("b", "2026-09-14", 10, ["video", "meme"])];
  const lib = fakeLibrary(ads, { unsupported: ["none"] });
  const walk = await walkQuery(BASE, { load: lib.load, maxLoads: 12 });
  assert.equal(walk.complete, true, walk.problems.join("; "));
  assert.equal(walk.ads.length, 50);
  assert.ok(isExact(walk));
  const media = lib.queries.map((q) => q.mediaType);
  assert.deepEqual(media.slice(-SPLIT_MEDIA.length), [...SPLIT_MEDIA]);
  assert.equal(walk.slices.find((s) => s.media === "none")?.note, "media type not supported");
});

test("one media type with more than 30 ads on one day stays partial", async () => {
  const ads = [...series("a", "2026-09-15", 35, ["video"]), ...series("m", "2026-09-15", 5, ["meme"])];
  const lib = fakeLibrary(ads);
  const walk = await walkQuery(BASE, { load: lib.load, maxLoads: 12 });
  assert.equal(walk.complete, false);
  assert.ok(walk.problems.some((p) => p.includes("more than a page of video ads")));
  assert.equal(isExact(walk), false);
});

test("ads the library counts but never lists are a shortfall, not a failure", async () => {
  const ads: Fake[] = [...series("a", "2026-09-20", 20), { id: "h1", day: "2026-09-19", media: "video", hidden: true }, { id: "h2", day: "2026-09-02", media: "meme", hidden: true }];
  const lib = fakeLibrary(ads);
  const walk = await walkQuery(BASE, { load: lib.load, maxLoads: 10 });
  assert.equal(walk.complete, true);
  assert.equal(walk.total, 22);
  assert.equal(walk.ads.length, 20);
  assert.equal(walk.shortfall, 2);
  assert.equal(isExact(walk), false);
});

test("a hidden ad inside a walked window is proven hidden by the media split", async () => {
  const ads: Fake[] = [
    ...series("a", "2026-09-20", 10, ["video", "meme"]),
    ...series("b", "2026-09-19", 10, ["video", "meme"]),
    ...series("c", "2026-09-18", 10, ["video", "meme"]),
    ...series("d", "2026-09-17", 10, ["video", "meme"]),
    { id: "h1", day: "2026-09-20", media: "video", hidden: true },
  ];
  const lib = fakeLibrary(ads);
  const walk = await walkQuery(BASE, { load: lib.load, maxLoads: 10 });
  assert.equal(walk.complete, true, walk.problems.join("; "));
  assert.equal(walk.ads.length, 40);
  assert.equal(walk.shortfall, 1);
  assert.equal(walk.loads, 5);
});

test("running out of budget leaves the walk incomplete", async () => {
  const days = Array.from({ length: 10 }, (_, i) => `2026-08-${String(20 - i).padStart(2, "0")}`);
  const ads = days.flatMap((day, i) => series(`d${i}-`, day, 10));
  const lib = fakeLibrary(ads);
  const walk = await walkQuery(BASE, { load: lib.load, maxLoads: 2 });
  assert.equal(walk.complete, false);
  assert.equal(walk.loads, 2);
  assert.equal(walk.total, 100);
  assert.ok(walk.problems.includes("request budget used up"));
});

test("a page whose echo dropped the date filter ends the walk incomplete but keeps its sightings", async () => {
  const days = ["2026-09-10", "2026-09-09", "2026-09-08", "2026-09-07", "2026-09-06"];
  const ads = days.flatMap((day, i) => series(`d${i}-`, day, 10));
  const lib = fakeLibrary(ads, {
    tamper: (call, result) =>
      call === 2
        ? { ...result, echoMismatch: true, echoCheck: { foreign: false, dropped: ["startDate"], problems: ["date window none..none"] } }
        : result,
  });
  const walk = await walkQuery(BASE, { load: lib.load, maxLoads: 10 });
  assert.equal(walk.complete, false);
  assert.equal(walk.loads, 2);
  assert.ok(walk.problems[0]!.includes("filter not applied"));
  // Its 20 new ads still count as sightings of this search; only its completeness is untrusted.
  assert.equal(walk.ads.length, 50);
});

test("a page that answered a different search contributes no ads", async () => {
  const ads = series("a", "2026-09-10", 12);
  const lib = fakeLibrary(ads, {
    tamper: (_call, result) => ({ ...result, echoMismatch: true, echoCheck: { foreign: true, dropped: [], problems: ["query is x"] } }),
  });
  const walk = await walkQuery(BASE, { load: lib.load, maxLoads: 10 });
  assert.equal(walk.complete, false);
  assert.equal(walk.ads.length, 0);
});

test("a first page loaded by the caller is continued, not reloaded", async () => {
  const ads = [...series("a", "2026-09-10", 20), ...series("b", "2026-09-09", 20)];
  const lib = fakeLibrary(ads);
  const first = await lib.load({ ...BASE, sort: "recent", mediaType: "all" });
  const daily = await walkQuery(BASE, { load: lib.load, maxLoads: 0, first });
  assert.equal(daily.loads, 0);
  assert.equal(daily.complete, false);
  assert.equal(daily.ads.length, 30);
  const full = await walkQuery(BASE, { load: lib.load, maxLoads: 5, first });
  assert.equal(full.loads, 1);
  assert.equal(full.complete, true);
  assert.equal(full.ads.length, 40);
});
