import { randomUUID } from "node:crypto";
import { z } from "zod";
import { USER_AGENT, buildLibraryUrl, type LibrarySession } from "@/lib/competitors/adLibrary";

/**
 * Two GraphQL queries the Ad Library page runs for itself that also answer this app's session
 * (research_adlibrary.md §5-6; a port of the research harness adlib/gql.ts, which got a 200 on
 * 2026-09-27):
 *
 * - AdLibraryFilterContextProviderQuery — the "Advertiser" filter of a keyword search: every page
 *   with a matching live ad and a bucketed count (1, 10). One POST lists advertisers that a 30-ad
 *   page never shows ("კამერა": 95 advertisers, 59 of them unknown to both databases).
 * - useAdLibraryTypeaheadSuggestionDataSourceQuery — the search box's suggestions: page id,
 *   Instagram handle and followers, likes, verification, alias, category.
 *
 * Both send the session's cookies and the lsd/jazoest tokens of its latest library page, with the
 * browser's own body and headers. The pagination query is NOT one of them: it is rate-limited
 * (1675004) outside a real browser, and the same limiter may catch these two, so a rate limit
 * switches GraphQL off for the rest of the run (the shared `GraphqlGate`). Nothing here throws into
 * a scan: failures come back as { ok: false, reason }.
 */

const GRAPHQL_URL = "https://www.facebook.com/api/graphql/";
/** doc_ids are baked into the Ad Library's JS bundle; when Meta ships new ones, override them here. */
export const FILTER_CONTEXT_DOC_ID = () => process.env.ADLIB_FILTER_CONTEXT_DOC_ID || "29650582277919185";
export const TYPEAHEAD_DOC_ID = () => process.env.ADLIB_TYPEAHEAD_DOC_ID || "9755915494515334";
/** Filter lists seen so far top out around 100 entries: a list that long may be cut short. */
export const ADVERTISER_LIST_CAP = 100;

/** Shared by every session of one run: once Meta rate-limits GraphQL, the run stops asking. */
export type GraphqlGate = { disabled: string | null };
export type GraphqlResult<T> = { ok: true; value: T } | { ok: false; reason: string };

export type ListedAdvertiser = { pageId: string; name: string; count: number | null };
export type AdvertiserList = { advertisers: ListedAdvertiser[]; truncated: boolean };
export type TypeaheadPage = {
  pageId: string;
  name: string | null;
  category: string | null;
  likes: number | null;
  verification: string | null;
  igUsername: string | null;
  igFollowers: number | null;
  igVerified: boolean | null;
  pageAlias: string | null;
  isDeleted: boolean | null;
};

const id = z.union([z.string(), z.number()]).transform(String);
const text = z.string().nullish().catch(null);
const count = z
  .union([z.number(), z.string()])
  .nullish()
  .catch(null)
  .transform((v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v)));
const flag = z.boolean().nullish().catch(null);

const FilterContext = z.object({
  data: z.object({
    ad_library_main: z.object({
      dynamic_filter_options: z.object({
        pages: z.array(z.object({ key: id, display_name: text, count }).loose()).nullish(),
      }).loose(),
    }).loose(),
  }).loose(),
});

const Typeahead = z.object({
  data: z.object({
    ad_library_main: z.object({
      typeahead_suggestions: z.object({
        page_results: z
          .array(
            z
              .object({
                page_id: id,
                name: text,
                category: text,
                likes: count,
                verification: text,
                ig_username: text,
                ig_followers: count,
                ig_verification: flag,
                page_alias: text,
                page_is_deleted: flag,
              })
              .loose(),
          )
          .nullish(),
      }).loose(),
    }).loose(),
  }).loose(),
});

const RATE_LIMITED = /1675004|rate limit/i;

/** The first JSON line of a GraphQL answer, with or without the `for (;;);` guard. Exported for tests. */
export function firstJson(body: string): unknown {
  const line = body
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!line) return null;
  try {
    return JSON.parse(line.replace(/^for \(;;\);/, ""));
  } catch {
    return null;
  }
}

function errorOf(json: unknown): string | null {
  if (!json || typeof json !== "object") return null;
  const record = json as { errors?: { message?: unknown }[]; error?: unknown; errorSummary?: unknown };
  const first = record.errors?.[0]?.message;
  if (typeof first === "string") return first;
  if (typeof record.errorSummary === "string") return record.errorSummary;
  if (record.error !== undefined) return `error ${String(record.error)}`;
  return null;
}

async function query(
  session: LibrarySession,
  gate: GraphqlGate,
  name: string,
  docId: string,
  variables: Record<string, unknown>,
  referer?: string,
): Promise<GraphqlResult<unknown>> {
  if (gate.disabled) return { ok: false, reason: gate.disabled };
  const tokens = session.tokens();
  if (!tokens) return { ok: false, reason: "no Ad Library page has been loaded in this session yet" };
  const body = new URLSearchParams({
    av: "0",
    __aaid: "0",
    __user: "0",
    __a: "1",
    __req: (session.posts + 2).toString(36),
    __hs: tokens.hasteSession,
    dpr: "1",
    __ccg: "EXCELLENT",
    __rev: tokens.rev,
    __hsi: tokens.hsi,
    __comet_req: "94",
    lsd: tokens.lsd,
    jazoest: tokens.jazoest,
    __spin_r: tokens.rev,
    __spin_b: "trunk",
    __spin_t: tokens.spinT,
    __jssesw: "1",
    fb_api_caller_class: "RelayModern",
    fb_api_req_friendly_name: name,
    server_timestamps: "true",
    variables: JSON.stringify(variables),
    doc_id: docId,
  });
  let res: { status: number; text: string };
  try {
    res = await session.postForm(GRAPHQL_URL, body, {
      "user-agent": USER_AGENT,
      "content-type": "application/x-www-form-urlencoded",
      accept: "*/*",
      "accept-language": "en-US,en;q=0.9",
      "x-fb-lsd": tokens.lsd,
      "x-fb-friendly-name": name,
      "x-asbd-id": "359341",
      origin: "https://www.facebook.com",
      referer: referer ?? tokens.url,
      "sec-fetch-site": "same-origin",
      "sec-fetch-mode": "cors",
      "sec-fetch-dest": "empty",
    });
  } catch (err) {
    return { ok: false, reason: `${name}: ${err instanceof Error ? err.message : String(err)}` };
  }
  const json = firstJson(res.text);
  const error = errorOf(json);
  if (RATE_LIMITED.test(error ?? "") || (json === null && RATE_LIMITED.test(res.text.slice(0, 2_000)))) {
    gate.disabled = "Meta rate-limited the Ad Library's GraphQL (1675004) — advertiser lists and details paused for this run.";
    return { ok: false, reason: gate.disabled };
  }
  if (res.status !== 200 || json === null) {
    // A refusal or a login/challenge page instead of JSON: asking again this run only adds risk.
    gate.disabled = `The Ad Library's GraphQL answered ${res.status === 200 ? "with a non-JSON page" : `HTTP ${res.status}`} — paused for this run.`;
    return { ok: false, reason: gate.disabled };
  }
  if (error) return { ok: false, reason: `${name}: ${error}` };
  return { ok: true, value: json };
}

/** Every advertiser with a live ad matching `term` in Georgia (the search page's advertiser filter). */
export async function listAdvertisers(session: LibrarySession, term: string, gate: GraphqlGate): Promise<GraphqlResult<AdvertiserList>> {
  const res = await query(
    session,
    gate,
    "AdLibraryFilterContextProviderQuery",
    FILTER_CONTEXT_DOC_ID(),
    {
      adType: "ALL",
      country: "GE",
      searchType: "KEYWORD_UNORDERED",
      location: null,
      queryString: term,
      source: null,
      sessionId: session.tokens()?.sessionId ?? randomUUID(),
      viewAllPageId: null,
    },
    buildLibraryUrl({ kind: "keyword", term }),
  );
  if (!res.ok) return res;
  const list = readAdvertiserList(res.value);
  return list ? { ok: true, value: list } : { ok: false, reason: "advertiser list: unexpected answer shape (the query may have changed)" };
}

/** Parses an AdLibraryFilterContextProviderQuery answer. Exported for tests. */
export function readAdvertiserList(json: unknown): AdvertiserList | null {
  const parsed = FilterContext.safeParse(json);
  if (!parsed.success) return null;
  const pages = parsed.data.data.ad_library_main.dynamic_filter_options.pages ?? [];
  const advertisers = pages.map((p) => ({ pageId: p.key, name: p.display_name?.trim() || p.key, count: p.count }));
  return { advertisers, truncated: advertisers.length >= ADVERTISER_LIST_CAP };
}

/** The search box's page suggestions for `text` (match the wanted page by id, never by name). */
export async function typeahead(session: LibrarySession, text: string, gate: GraphqlGate): Promise<GraphqlResult<TypeaheadPage[]>> {
  const res = await query(session, gate, "useAdLibraryTypeaheadSuggestionDataSourceQuery", TYPEAHEAD_DOC_ID(), {
    queryString: text,
    isMobile: false,
    country: "GE",
    adType: "ALL",
  });
  if (!res.ok) return res;
  const pages = readTypeahead(res.value);
  return pages ? { ok: true, value: pages } : { ok: false, reason: "typeahead: unexpected answer shape (the query may have changed)" };
}

/** Parses a useAdLibraryTypeaheadSuggestionDataSourceQuery answer. Exported for tests. */
export function readTypeahead(json: unknown): TypeaheadPage[] | null {
  const parsed = Typeahead.safeParse(json);
  if (!parsed.success) return null;
  return (parsed.data.data.ad_library_main.typeahead_suggestions.page_results ?? []).map((p) => ({
    pageId: p.page_id,
    name: p.name ?? null,
    category: p.category ?? null,
    likes: p.likes,
    verification: p.verification ?? null,
    igUsername: p.ig_username ?? null,
    igFollowers: p.ig_followers,
    igVerified: p.ig_verification ?? null,
    pageAlias: p.page_alias ?? null,
    isDeleted: p.page_is_deleted ?? null,
  }));
}
