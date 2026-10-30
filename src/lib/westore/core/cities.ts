/**
 * Which Westore city a free-text delivery address is in. TNLU orders hold whatever the customer
 * typed ("თბილისი, სანზონა, გლინკას ქ. 37", "ლისზე…", "batumi, gorgiladze 12"), while a Westore
 * order needs one id from Westore's own city list. This only SUGGESTS: the send panel shows why
 * ("from ‘თბილისში’") and the owner confirms or changes the city before anything is sent.
 *
 * In order of trust:
 *  1. a Westore city named in the address: one → exact, two different → ambiguous (owner picks);
 *  2. a place the owner taught (app_setting westore_city_aliases, e.g. ხულო → ბათუმი);
 *  3. a Tbilisi district (ვაკე, პლატო, ლისი…) → Tbilisi;
 *  4. nothing: the owner picks, and the place goes into the comment as "ადგილი: ხულო".
 *
 * Words match whole (Unicode letters), so გორგასლის never reads as გორი. Georgian case endings
 * come off first (თბილისში, თბილისის → თბილისი). A declined city word followed by a street word
 * names a street, not the city: "ქობულეთის ქ. 5, ბათუმი" is in Batumi. So does a Latin one with a
 * street word and a house number: "Kutaisi St. 15" (Latin keeps street names nominative).
 */

export const TBILISI_CITY_ID = "25";

/** A row of Westore's city list (client.ts's WestoreCity). */
export type WestoreCityLike = { id: string; name: string; nameEn: string | null };
/** Owner-taught places. `approximate`: the Westore city only stands in for a place it doesn't list. */
export type CityAlias = { cityId: string; approximate: boolean; addedAt?: string };
/** Keyed by the place as the owner taught it ("ხულო"). */
export type CityAliases = Record<string, CityAlias>;

export type CityConfidence = "exact" | "district" | "alias" | "ambiguous" | "none";
export type CitySuggestion = {
  cityId: string | null;
  confidence: CityConfidence;
  /** The address words the suggestion rests on, as written ("თბილისში", "პლატო"). */
  matchedText: string | null;
  /** Every Westore city id the address pointed at; several when ambiguous. */
  candidates: string[];
  /** The place as the customer named it, for "ადგილი: …" in the order comment. */
  locality: string | null;
  /** The chosen Westore city is only near the real place (a taught approximation, or nothing matched). */
  approximate: boolean;
};

// The districts and areas customers name instead of the city. Syncopated stems get their own
// entry because their genitive drops a vowel inside the word: ისანი → ისნის, დიღომი → დიღმის.
const TBILISI_HINTS = [
  "საბურთალო", "ვაკე", "გლდანი", "დიდუბე", "ისანი", "ისნი", "სამგორი", "ნაძალადევი", "ვარკეთილი",
  "დიღომი", "დიღმი", "დიდი დიღომი", "ნუცუბიძე", "პლატო", "სანზონა", "ვაშლიჯვარი", "ვაშლიჯვრი",
  "ბაგები", "ორთაჭალა", "ავლაბარი", "ავლაბრი", "მთაწმინდა", "ჩუღურეთი", "კრწანისი", "ლისი", "თემქა",
  "ვაზისუბანი", "ვაზისუბნი", "მუხიანი",
  "saburtalo", "vake", "gldani", "didube", "isani", "samgori", "nadzaladevi", "varketili", "dighomi",
  "digomi", "didi dighomi", "didi digomi", "nutsubidze", "nucubidze", "plato", "sanzona", "vashlijvari",
  "bagebi", "ortachala", "avlabari", "mtatsminda", "chughureti", "chugureti", "krtsanisi", "lisi", "temka",
  "vazisubani", "mukhiani", "muxiani",
];

// Latin spellings Westore's name_en may not cover (q reads as k already, see keyOf).
const LATIN_SPELLINGS: Record<string, string> = {
  tbilisi: "თბილისი", tiflis: "თბილისი", batumi: "ბათუმი", batum: "ბათუმი", kutaisi: "ქუთაისი",
  rustavi: "რუსთავი", kobuleti: "ქობულეთი", zugdidi: "ზუგდიდი", gori: "გორი", poti: "ფოთი", foti: "ფოთი",
  telavi: "თელავი", mtskheta: "მცხეთა", mtsxeta: "მცხეთა", mcxeta: "მცხეთა", zestaponi: "ზესტაფონი",
  zestafoni: "ზესტაფონი", khashuri: "ხაშური", xashuri: "ხაშური", akhaltsikhe: "ახალციხე",
  axalcixe: "ახალციხე", marneuli: "მარნეული", ozurgeti: "ოზურგეთი", senaki: "სენაკი",
  samtredia: "სამტრედია", borjomi: "ბორჯომი", shuakhevi: "შუახევი", shuaxevi: "შუახევი",
};

const LETTERS = /[\p{L}\p{M}]+/gu;
const GEORGIAN = /[ა-ჿ]/;
// Every case ending that fits is tried, so the order doesn't matter.
const GEORGIAN_ENDINGS = ["იდან", "ამდე", "დან", "მდე", "თან", "ში", "ზე", "ის", "ს"];
const LATIN_ENDINGS = ["idan", "amde", "dan", "mde", "tan", "shi", "ze", "is", "s"];

// Right after a declined city word, these make it a street name: "ქობულეთის ქ.", "ქუთაისის ქუჩა",
// "წყნეთის გზატკეცილი", "ქობულეთის მე-2 შესახვევი". A comma in between breaks the link.
const STREET_AFTER = /^[\s.]*(?:მე[\s-]*\d+[\s-]*)?(?:ქ(?!\p{L})|ქუჩ|გამზ|შესახ|ჩიხ|გზატკ|ხეივ|აღმართ|დაღმართ)/u;
const LATIN_STREET_AFTER =
  /^[\s.]*(?:\d+(?:st|nd|rd|th)?[\s-]*)?(?:k(?!\p{L})|st(?!\p{L})|str(?!\p{L})|street|ave(?!\p{L})|avenue|kuch|gamz|lane|shesakh|highway)/u;
// Latin addresses keep the street's name in the nominative ("Kutaisi St. 15"), so there a bare city
// name, a street word, then a house number, comma or the end is a street. Not "k."/"q.", which
// like ქ. can mean "city", and not "Tbilisi str. Kutaisi 5", where the street word opens a name.
const LATIN_NOMINATIVE_STREET =
  /^[\s.]*(?:\d+(?:st|nd|rd|th)?[\s-]*)?(?:st|str|street|ave|avenue|lane|highway|kucha|gamziri|gamz|shesakhvevi|shesakh)(?!\p{L})[\s.]*(?:(?:no?\.?|№|#)?\s*\d|[,;]|$)/u;
const STREET_WORD = /^(?:ქ$|ქუჩ|გამზ|შესახ|ჩიხ|გზატკ|ხეივ|აღმართ|დაღმართ|street$|str$|st$|avenue$|ave$|kucha)/u;

// Words that say what kind of place follows, not which one.
const NOT_A_PLACE = new Set([
  "სოფ", "სოფელი", "ქ", "ქალაქი", "დაბა", "მუნიციპალიტეტი", "მუნ", "რაიონი", "რნ", "მხარე", "საქართველო",
  "მე", "ბინა", "კორპ", "კორპუსი", "სართ", "სართული", "სადარბაზო", "მისამართი",
  "village", "city", "town", "georgia", "region", "district", "municipality", "apt", "flat", "floor",
]);
const QUALIFIERS = new Set(["ზემო", "ქვემო", "შუა", "ახალი", "ძველი", "დიდი", "პატარა", "zemo", "kvemo", "akhali", "didi"]);

type Token = { text: string; key: string; forms: string[]; start: number; end: number };
type Entry = { words: string[]; kind: "city" | "alias" | "hint"; cityId: string; approximate: boolean; label: string };
type Hit = { entry: Entry; text: string; end: number; declined: boolean };

/** Lower-case; Latin q → k so "qutaisi" meets "Kutaisi". Mtavruli lower-cases to Mkhedruli. */
function keyOf(word: string): string {
  const lower = word.toLowerCase();
  return GEORGIAN.test(lower) ? lower : lower.replace(/q/g, "k");
}

/** The word plus every base form its case ending allows: თბილისში → თბილის, თბილისი. */
function formsOf(key: string): string[] {
  const georgian = GEORGIAN.test(key);
  const endings = georgian ? GEORGIAN_ENDINGS : LATIN_ENDINGS;
  const [i, a, e, genitive] = georgian ? ["ი", "ა", "ე", "ის"] : ["i", "a", "e", "is"];
  const forms = new Set([key]);
  for (const ending of endings) {
    if (!key.endsWith(ending)) continue;
    const stem = key.slice(0, -ending.length);
    if (stem.length < 2) continue;
    forms.add(stem);
    forms.add(stem + i); // a consonant stem gets its -ი back
    if (ending === genitive) {
      // The genitive also swallows a final ა/ე: მცხეთა → მცხეთის, ვაკე → ვაკის.
      forms.add(stem + a);
      forms.add(stem + e);
    }
  }
  return [...forms];
}

function prepare(address: string): string {
  // "k'utaisi": ejective marks in Latin spellings must not split a word.
  return address.normalize("NFC").replace(/(?<=\p{L})['’ʼ`](?=\p{L})/gu, "");
}

function tokenize(text: string): Token[] {
  return [...text.matchAll(LETTERS)].map((m) => {
    const key = keyOf(m[0]);
    return { text: m[0], key, forms: formsOf(key), start: m.index, end: m.index + m[0].length };
  });
}

function wordsOf(text: string): string[] {
  return [...prepare(text).matchAll(LETTERS)].map((m) => keyOf(m[0]));
}

/** How an owner-taught place is stored, so "ხულო " and "ხულო" are one key. */
export function aliasKeyFor(text: string): string | null {
  const words = wordsOf(text);
  return words.length > 0 ? words.join(" ") : null;
}

function buildEntries(cities: WestoreCityLike[], aliases: CityAliases): Entry[] {
  const entries: Entry[] = [];
  const add = (text: string, kind: Entry["kind"], cityId: string, approximate = false) => {
    const words = wordsOf(text);
    if (words.length > 0) entries.push({ words, kind, cityId, approximate, label: text.trim() });
  };
  const byName = new Map(cities.map((c) => [c.name.trim(), c.id]));
  for (const city of cities) {
    add(city.name, "city", city.id);
    if (city.nameEn) add(city.nameEn, "city", city.id);
  }
  for (const [latin, name] of Object.entries(LATIN_SPELLINGS)) {
    const id = byName.get(name);
    if (id) add(latin, "city", id);
  }
  // An alias pointing at a city Westore no longer lists is stale: ignore it.
  for (const [place, alias] of Object.entries(aliases)) {
    if (cities.some((c) => c.id === alias.cityId)) add(place, "alias", alias.cityId, alias.approximate);
  }
  if (cities.some((c) => c.id === TBILISI_CITY_ID)) for (const hint of TBILISI_HINTS) add(hint, "hint", TBILISI_CITY_ID);
  return entries;
}

/** The entry's words at token i, adjacent (spaces or a hyphen between); only the last may be declined. */
function matchAt(text: string, tokens: Token[], i: number, entry: Entry): Hit | null {
  const { words } = entry;
  if (i + words.length > tokens.length) return null;
  let declined = false;
  for (let j = 0; j < words.length; j++) {
    const token = tokens[i + j];
    if (j > 0 && !/^[\s-]*$/.test(text.slice(tokens[i + j - 1].end, token.start))) return null;
    if (token.key === words[j]) continue;
    // Before the last word, an adjective may lose its -ი ("დიდ ლილოში").
    const ok = j === words.length - 1 ? token.forms.includes(words[j]) : token.key + (GEORGIAN.test(token.key) ? "ი" : "i") === words[j];
    if (!ok) return null;
    declined = true;
  }
  const last = tokens[i + words.length - 1];
  return { entry, text: text.slice(tokens[i].start, last.end), end: last.end, declined };
}

/** Longest match first at each position; a matched phrase's words aren't matched again on their own. */
function findHits(text: string, tokens: Token[], entries: Entry[]): Hit[] {
  const hits: Hit[] = [];
  for (let i = 0; i < tokens.length; ) {
    const here = entries.map((entry) => matchAt(text, tokens, i, entry)).filter((h): h is Hit => h !== null);
    const longest = Math.max(0, ...here.map((h) => h.entry.words.length));
    hits.push(...here.filter((h) => h.entry.words.length === longest));
    i += Math.max(1, longest);
  }
  return hits;
}

function followedByStreetWord(text: string, end: number): boolean {
  const after = text.slice(end, end + 40).toLowerCase();
  return STREET_AFTER.test(after) || LATIN_STREET_AFTER.test(after.replace(/q/g, "k"));
}

/**
 * "ქობულეთის ქ." and "ქუთაისის 15" (Kutaisi St. 15, the street word left out) are streets; the bare
 * nominative "ბათუმი ქ. …" is still the city ("ქ." is also ქალაქი). In Latin, where street names
 * stay nominative, "Kutaisi St. 15" is a street too.
 */
function namesAStreet(text: string, hit: Hit): boolean {
  if (!hit.declined) {
    return !GEORGIAN.test(hit.text) && LATIN_NOMINATIVE_STREET.test(text.slice(hit.end).toLowerCase().replace(/q/g, "k"));
  }
  const genitive = /[სs]$/.test(hit.text.toLowerCase());
  return followedByStreetWord(text, hit.end) || (genitive && /^\s*(?:№\s*)?\d/.test(text.slice(hit.end, hit.end + 12)));
}

/** A best guess at the nominative, for the comment: ხულოში → ხულო, დიოკნისში → დიოკნისი. */
function nominative(token: Token): string {
  const key = token.key;
  if (!GEORGIAN.test(key)) return token.text;
  for (const ending of ["იდან", "ამდე", "დან", "მდე", "თან", "ში", "ზე"]) {
    const stem = key.slice(0, -ending.length);
    if (key.endsWith(ending) && stem.length >= 2) return /[აეიოუ]$/.test(stem) ? stem : `${stem}ი`;
  }
  if (key.endsWith("ის") && key.length >= 4) return `${key.slice(0, -2)}ი`;
  if (/[აეოუ]ს$/.test(key) && key.length >= 3) return key.slice(0, -1);
  return key;
}

/**
 * The place the customer named, when no Westore city matched: the first word that isn't a kind of
 * place ("სოფ.", "მუნიციპალიტეტი"), a street ("გორგასლის 10", "X ქუჩა") or a street word itself.
 */
function localityOf(text: string, tokens: Token[]): string | null {
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    // key + ი: the bare stem before a noun, as in "სოფელ დიოკნისში".
    const kindOfPlace = token.forms.some((f) => NOT_A_PLACE.has(f)) || NOT_A_PLACE.has(`${token.key}ი`);
    if (token.key.length < 2 || STREET_WORD.test(token.key) || kindOfPlace) continue;
    const genitive = /[სs]$/.test(token.key);
    const after = text.slice(token.end, token.end + 40);
    if (followedByStreetWord(text, token.end) || (genitive && /^[\s,.]*\d/.test(after))) continue;
    const next = tokens[i + 1];
    if (QUALIFIERS.has(token.key) && next && /^\s+$/.test(text.slice(token.end, next.start))) {
      return `${token.text} ${nominative(next)}`;
    }
    return nominative(token);
  }
  return null;
}

const unique = <T>(values: T[]) => [...new Set(values)];

function fromHits(hits: Hit[], confidence: "exact" | "alias" | "district"): CitySuggestion {
  const candidates = unique(hits.map((h) => h.entry.cityId));
  const matchedText = unique(hits.map((h) => h.text)).join(", ");
  if (candidates.length > 1) {
    return { cityId: null, confidence: "ambiguous", matchedText, candidates, locality: null, approximate: false };
  }
  const approximate = confidence === "alias" && hits.some((h) => h.entry.approximate);
  const locality = approximate ? hits.find((h) => h.entry.approximate)!.entry.label : null;
  return { cityId: candidates[0], confidence, matchedText, candidates, locality, approximate };
}

export function suggestWestoreCity(
  address: string | null | undefined,
  cities: WestoreCityLike[],
  aliases: CityAliases = {},
): CitySuggestion {
  const text = prepare(address ?? "");
  const tokens = tokenize(text);
  const hits = findHits(text, tokens, buildEntries(cities, aliases)).filter(
    // District words name Tbilisi even as a street ("საბურთალოს ქ." is in Tbilisi).
    (h) => h.entry.kind === "hint" || !namesAStreet(text, h),
  );

  for (const [kind, confidence] of [["city", "exact"], ["alias", "alias"], ["hint", "district"]] as const) {
    const ofKind = hits.filter((h) => h.entry.kind === kind);
    if (ofKind.length > 0) return fromHits(ofKind, confidence);
  }
  const locality = localityOf(text, tokens);
  return { cityId: null, confidence: "none", matchedText: null, candidates: [], locality, approximate: locality !== null };
}
