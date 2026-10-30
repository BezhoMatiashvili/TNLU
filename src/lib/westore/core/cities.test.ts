import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { TBILISI_CITY_ID, aliasKeyFor, suggestWestoreCity, type CityAliases, type WestoreCityLike } from "./cities";

// Ids as Westore's own list has them (add-order.html, 2026-10-30).
const CITIES: WestoreCityLike[] = [
  { id: "25", name: "თბილისი", nameEn: "Tbilisi" },
  { id: "9", name: "ბათუმი", nameEn: "Batumi" },
  { id: "63", name: "ქობულეთი", nameEn: "Kobuleti" },
  { id: "64", name: "ქუთაისი", nameEn: "Kutaisi" },
  { id: "15", name: "გორი", nameEn: "Gori" },
  { id: "46", name: "რუსთავი", nameEn: "Rustavi" },
  { id: "93", name: "შუახევი", nameEn: "Shuakhevi" },
];

/** Westore's full city list as the cabinet's add-order form offers it (Georgian names only). */
function fixtureCities(): WestoreCityLike[] {
  const html = readFileSync(path.join(__dirname, "../cabinet/__fixtures__/add-order.html"), "utf8");
  const select = html.match(/<select[^>]*name="city"[^>]*>([\s\S]*?)<\/select>/)?.[1] ?? "";
  return [...select.matchAll(/<option\s+value="(\d+)"[^>]*>\s*([^<]*?)\s*<\/option>/g)].map((m) => ({
    id: m[1],
    name: m[2],
    nameEn: null,
  }));
}

const suggest = (address: string | null, aliases: CityAliases = {}, cities = CITIES) => suggestWestoreCity(address, cities, aliases);

test("a city named in the address is exact, district words agreeing", () => {
  const s = suggest("თბილისი, სანზონა, გლინკას ქ. 37");
  assert.equal(s.cityId, "25");
  assert.equal(s.confidence, "exact");
  assert.equal(s.matchedText, "თბილისი");
  assert.deepEqual(s.candidates, ["25"]);
  assert.equal(s.locality, null);
  assert.equal(s.approximate, false);
});

test("a Tbilisi district without the city name gives Tbilisi as 'district'", () => {
  const s = suggest("ნუცუბიძის 4 პლატო");
  assert.equal(s.cityId, TBILISI_CITY_ID);
  assert.equal(s.confidence, "district");
  assert.equal(s.matchedText, "ნუცუბიძის, პლატო");
});

test("ლისზე (on Lisi) is the Lisi district, case ending and all", () => {
  const s = suggest("ლისზე ცაცხვების მე-8 შესახვევი");
  assert.equal(s.cityId, "25");
  assert.equal(s.confidence, "district");
  assert.equal(s.matchedText, "ლისზე");
});

test("a place Westore doesn't list is 'none', with the place kept for the comment", () => {
  const s = suggest("ხულო");
  assert.equal(s.cityId, null);
  assert.equal(s.confidence, "none");
  assert.deepEqual(s.candidates, []);
  assert.equal(s.locality, "ხულო");
  assert.equal(s.approximate, true);
});

test("once the owner teaches ხულო → Batumi, ხულო (in any case) is an approximate alias", () => {
  const aliases: CityAliases = { ხულო: { cityId: "9", approximate: true, addedAt: "2026-10-30T10:00:00Z" } };
  for (const address of ["ხულო", "ხულოში, სოფ. დიოკნისი", "ხულოს მუნიციპალიტეტი"]) {
    const s = suggest(address, aliases);
    assert.equal(s.cityId, "9", address);
    assert.equal(s.confidence, "alias", address);
    assert.equal(s.locality, "ხულო", address);
    assert.equal(s.approximate, true, address);
  }
});

test("an exact alias (a spelling, not a stand-in) adds no locality", () => {
  const s = suggest("ტბილისი, ვაჟა-ფშაველას 10", { ტბილისი: { cityId: "25", approximate: false } });
  assert.equal(s.confidence, "alias");
  assert.equal(s.cityId, "25");
  assert.equal(s.locality, null);
  assert.equal(s.approximate, false);
});

test("Latin spellings: Westore's name_en, any case, q for k", () => {
  assert.equal(suggest("batumi, gorgiladze 12").cityId, "9");
  assert.equal(suggest("batumi, gorgiladze 12").confidence, "exact");
  assert.equal(suggest("QUTAISI, Tsereteli 5").cityId, "64");
  assert.equal(suggest("k'utaisi").cityId, "64");
  assert.equal(suggest("Rustavi").cityId, "46");
});

test("Latin spellings outside name_en come from the small table", () => {
  const noLatin = CITIES.map((c) => ({ ...c, nameEn: null }));
  assert.equal(suggest("Tbilisi, Vazha-Pshavela 10", {}, noLatin).cityId, "25");
  assert.equal(suggest("batum", {}, noLatin).cityId, "9");
});

test("a declined city word followed by a street word is a street in another city", () => {
  for (const address of ["ქობულეთის ქ. 5, ბათუმი", "ქობულეთის ქუჩა 5, ბათუმი", "ქობულეთის მე-2 შესახვევი, ბათუმი", "kobuletis st. 5, batumi"]) {
    const s = suggest(address);
    assert.equal(s.cityId, "9", address);
    assert.equal(s.confidence, "exact", address);
  }
});

test("in Latin, where street names stay nominative, a city name + street word + number is a street", () => {
  for (const address of ["Kutaisi str. 15", "kutaisi street 15", "Batumi ave 3", "gori st 4", "Kutaisi St. N5", "qutaisi qucha 7"]) {
    const s = suggest(address);
    assert.equal(s.confidence, "none", address);
    assert.equal(s.cityId, null, address);
  }
  assert.equal(suggest("Kutaisi st, Tbilisi").cityId, "25");
  assert.equal(suggest("Rustavi 2nd lane 4, Tbilisi").cityId, "25");
  // Still the city: a house number with no street word, "k." (which can mean "city", like ქ.), and a
  // street word that opens a name, "Tbilisi str. Kutaisi" (two cities: the owner picks).
  assert.equal(suggest("Kutaisi 15").cityId, "64");
  assert.equal(suggest("kutaisi k. 15").cityId, "64");
  assert.deepEqual(suggest("Tbilisi str. Kutaisi 5").candidates, ["25", "64"]);
});

test("a declined city word followed by a street word, and no city: falls back to the district or none", () => {
  const s = suggest("ვაკე, ბათუმის ქ. 5");
  assert.equal(s.confidence, "district");
  assert.equal(s.cityId, "25");
  const street = suggest("ქუთაისის ქ. 12");
  assert.equal(street.confidence, "none");
  assert.equal(street.locality, null, "a street is not a locality");
});

test("a genitive city name with a house number is the street named after it", () => {
  const kutaisiStreet = suggest("ქუთაისის 15");
  assert.equal(kutaisiStreet.confidence, "none");
  assert.equal(kutaisiStreet.locality, null);
  assert.equal(suggest("ქუთაისის №15").confidence, "none");
  const inBatumi = suggest("ქობულეთის 5, ბათუმი");
  assert.equal(inBatumi.confidence, "exact");
  assert.equal(inBatumi.cityId, "9");
  const inVake = suggest("ბათუმის 4, ვაკე");
  assert.equal(inVake.confidence, "district");
  assert.equal(inVake.cityId, "25");
  // Not a street: no number after it, a locative, or a comma in between.
  assert.equal(suggest("გორის რაიონი").cityId, "15");
  assert.equal(suggest("ზუგდიდში, რუსთაველის 5", {}, [...CITIES, { id: "24", name: "ზუგდიდი", nameEn: "Zugdidi" }]).cityId, "24");
  assert.equal(suggest("ქუთაისის, 15").cityId, "64");
});

test("ქ. before the city means ქალაქი (city), and a comma breaks a street", () => {
  assert.equal(suggest("ქ. თბილისი").cityId, "25");
  assert.equal(suggest("ქ.თბილისი, ვაკე").cityId, "25");
  assert.equal(suggest("ბათუმი, ქ. გორგასლის 10").cityId, "9");
  assert.equal(suggest("ბათუმი ქ. გორგილაძის 12").cityId, "9");
});

test("whole words only: გორგასლის is not გორი, რუსთაველის is not რუსთავი", () => {
  for (const address of ["გორგასლის 10", "რუსთაველის გამზ. 12", "რუსთაველის 12"]) {
    const s = suggest(address);
    assert.equal(s.cityId, null, address);
    assert.equal(s.confidence, "none", address);
    assert.deepEqual(s.candidates, [], address);
  }
});

test("Georgian case endings come off: locative, genitive, ablative, terminative", () => {
  for (const [address, id] of [
    ["ქუთაისში", "64"],
    ["თბილისში", "25"],
    ["თბილისის", "25"],
    ["ბათუმიდან", "9"],
    ["ბათუმამდე", "9"],
    ["ქობულეთთან", "63"],
    ["გორის რაიონი", "15"],
    ["შუახევში", "93"],
  ] as const) {
    const s = suggest(address);
    assert.equal(s.cityId, id, address);
    assert.equal(s.confidence, "exact", address);
    assert.equal(s.matchedText, address.split(" ")[0], address);
  }
});

test("Mtavruli capitals read as ordinary letters", () => {
  assert.equal(suggest("ᲗᲑᲘᲚᲘᲡᲘ, ᲕᲐᲙᲔ").cityId, "25");
});

test("two different cities are ambiguous: no pick, both listed", () => {
  const s = suggest("ბათუმი, ქობულეთი");
  assert.equal(s.cityId, null);
  assert.equal(s.confidence, "ambiguous");
  assert.deepEqual(s.candidates, ["9", "63"]);
  assert.equal(s.matchedText, "ბათუმი, ქობულეთი");
});

test("the same city twice is still exact", () => {
  const s = suggest("ქ. ბათუმი, ბათუმის შემოსასვლელთან");
  assert.equal(s.confidence, "exact");
  assert.equal(s.cityId, "9");
});

test("precedence: a named city beats an alias, an alias beats a district", () => {
  const aliases: CityAliases = { ხულო: { cityId: "9", approximate: true } };
  const cityWins = suggest("ხულო, ქობულეთი", aliases);
  assert.equal(cityWins.confidence, "exact");
  assert.equal(cityWins.cityId, "63");
  const aliasWins = suggest("ხულო, ვაკე", aliases);
  assert.equal(aliasWins.confidence, "alias");
  assert.equal(aliasWins.cityId, "9");
});

test("two aliases to different cities are ambiguous; a stale alias is ignored", () => {
  const aliases: CityAliases = {
    ხულო: { cityId: "9", approximate: true },
    დიოკნისი: { cityId: "93", approximate: true },
    ბახმარო: { cityId: "999", approximate: true }, // Westore no longer lists 999
  };
  const both = suggest("ხულო, დიოკნისი", aliases);
  assert.equal(both.confidence, "ambiguous");
  assert.deepEqual(both.candidates, ["9", "93"]);
  const stale = suggest("ბახმარო", aliases);
  assert.equal(stale.confidence, "none");
  assert.equal(stale.locality, "ბახმარო");
});

test("syncopated district stems and Latin districts", () => {
  for (const address of ["ისნის მეტროსთან", "დიღმის მასივი", "ავლაბრის მოედანი", "ვაკის პარკთან", "saburtalo, kazbegi 5", "Didi Dighomi"]) {
    const s = suggest(address);
    assert.equal(s.cityId, "25", address);
    assert.equal(s.confidence, "district", address);
  }
});

test("no address, or nothing place-like in it, is 'none' with no locality", () => {
  for (const address of [null, "", "  ", "12/3", "ბინა 5, სართ. 3"]) {
    const s = suggest(address);
    assert.equal(s.confidence, "none", String(address));
    assert.equal(s.locality, null, String(address));
    assert.equal(s.approximate, false, String(address));
  }
});

test("locality skips kind-of-place words and keeps qualifiers: სოფ. ზემო ალვანი → ზემო ალვანი", () => {
  assert.equal(suggest("სოფ. ზემო ალვანი, მე-3 ქუჩა").locality, "ზემო ალვანი");
  assert.equal(suggest("სოფელ დიოკნისში").locality, "დიოკნისი");
  assert.equal(suggest("ხულოს მუნიციპალიტეტი, სოფ. დიოკნისი").locality, "ხულო");
});

test("the full Westore list: Tbilisi addresses name no other city", () => {
  const all = fixtureCities();
  assert.ok(all.length > 90, `parsed ${all.length} cities from the fixture`);
  assert.ok(all.some((c) => c.id === "25" && c.name === "თბილისი"));
  for (const address of [
    "თბილისი, სანზონა, გლინკას ქ. 37",
    "ნუცუბიძის 4 პლატო",
    "ლისზე ცაცხვების მე-8 შესახვევი",
    "ვაკე, ჭავჭავაძის გამზ. 12",
    "საბურთალო, ვაჟა-ფშაველას 45, ბინა 12",
    "გლდანი, მე-3 მიკრორაიონი, კორპ. 12",
    "ისნის მეტროსთან, ქეთევან დედოფლის გამზ. 50",
    "დიდი დიღომი, ქავთარაძის ქ. 3",
    "ქ. თბილისი, რუსთაველის გამზ. 12",
    "თბილისში, აღმაშენებლის 100",
    "ვარკეთილი, ქუთაისის ქ. 2",
    "ავლაბარი, მცხეთის ქ. 5",
    "დიღმის მასივი, ბათუმის ქუჩა 7",
    "თბილისი, წყნეთის გზატკეცილი 20",
    "მთაწმინდა, ზესტაფონის ქ. 3",
    "ირაკლი აბაშიძის ქ. 4, ვაკე",
    "საბურთალო, ქუთაისის 15",
    "თბილისი, ბათუმის 4",
  ]) {
    const s = suggestWestoreCity(address, all, {});
    assert.equal(s.cityId, "25", address);
    assert.deepEqual(s.candidates, ["25"], address);
  }
});

test("the full Westore list: multi-word names and regional towns", () => {
  const all = fixtureCities();
  assert.equal(suggestWestoreCity("დიდი ლილო, მე-2 ქუჩა", all, {}).cityId, "19");
  assert.equal(suggestWestoreCity("დიდ ლილოში", all, {}).cityId, "19");
  assert.equal(suggestWestoreCity("მცხეთის რაიონი, სოფ. წეროვანი", all, {}).cityId, "40");
  assert.equal(suggestWestoreCity("ზუგდიდში, რუსთაველის 5", all, {}).cityId, "24");
  assert.equal(suggestWestoreCity("ხულო", all, {}).confidence, "none");
});

test("aliasKeyFor stores a taught place the way addresses are read", () => {
  assert.equal(aliasKeyFor("  ხულო "), "ხულო");
  assert.equal(aliasKeyFor("ზემო  ალვანი"), "ზემო ალვანი");
  assert.equal(aliasKeyFor("Qeda"), "keda");
  assert.equal(aliasKeyFor("12"), null);
});
