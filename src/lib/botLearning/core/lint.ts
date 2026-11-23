/**
 * The code-side checks on a lesson's text: what may never be in it (lintLessonText), which topics
 * make it risky (lexicalRisks), how much of it the owner actually said (supportRatio), whether it
 * says the same as a lesson that already exists (nearDuplicate), and whether it says the opposite
 * (contradicts).
 *
 * Why code and not the model: an active lesson is told to every customer, and the dry run of
 * 24 Oct–4 Nov showed that the dangerous owner replies are faithful to his words — he typed "6"
 * megapixels, offered the bank transfer, wrote „ჯერ არავის დაჭირვებია შეცვლა“. A model asked "is
 * this what the owner said" passes all of them. So the gate between "goes live by itself" and
 * "waits for the owner" is a word list: every one of the 26 replies of that dry run that must never
 * be learned hits it, whatever flags the model sets (lint.test.ts holds that table).
 *
 * Pure: no database, no clock, no network. The same lintLessonText runs when a lesson is created,
 * when it is approved and when the prompt is rendered, so a lesson can never be valid in one place
 * and invalid in another.
 */

export const MAX_QUESTION_CHARS = 160;
export const MAX_ANSWER_CHARS = 280;

/** What makes a lesson's text unusable. "price" is the only one an edit by the owner is expected to fix. */
export type LintProblem =
  | "empty"
  | "price"
  | "phone"
  | "bank_account"
  | "link"
  | "masked_token"
  | "latin_word"
  | "not_georgian"
  | "foreign_script"
  | "label_shape"
  | "question_too_long"
  | "answer_too_long";

const GEORGIAN_LETTER = /[Ⴀ-ჿᲐ-Ჿ]/;
const LETTER = /[Ⴀ-ჿᲐ-ᲿA-Za-z]/g;

/**
 * The Latin words a Georgian sentence about these cameras really contains ("4G კამერა", "Type-C
 * შნური", "microSD ბარათი"). The first row is LATIN_TECHNICAL_TERMS of lib/bot/reply.ts, repeated
 * here because reply.ts imports the whole reply path, and the prompt builder that will render
 * lessons is part of that path: importing it back would be a cycle.
 */
const LATIN_VOCABULARY: ReadonlySet<string> = new Set([
  "g", "wifi", "wi", "fi", "ups", "ptz", "sim", "hd", "mp", "gb", "tb", "ip", "dvr", "nvr", "usb", "sd", "led", "ir", "tnlu",
  "type", "c", "qr", "microsd", "micro", "lan", "pro", "k", "v", "mah", "fhd", "sms", "app", "android", "ios", "iphone", "pin",
]);

/** Characters that draw nothing: the format characters (zero-width space, joiners, direction marks, the soft hyphen, the BOM) and the marks that are invisible too. */
const INVISIBLE = /[\p{Cf}\u{034F}\u{180B}-\u{180D}\u{180F}\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}]/gu;

/**
 * A text as every check of this file reads it: NFKC (fullwidth digits and letters, ligatures and no-break
 * spaces become the plain characters), then every invisible character taken out (INVISIBLE).
 *
 * The patterns below see only what is typed as plain characters: a currency word with a zero-width space
 * (U+200B) inside it, fullwidth digits („５９２ ２２１ ６８４“) and a phone number with U+200B
 * between its digits all passed them untouched (R2-LEARN-6). The same lint runs when a card is made, when it is
 * approved and when the prompt is rendered, so a lesson could be valid in one place and carry a price or a phone
 * number in another. It is used inside lintLessonText, lexicalRisks and hasGelAmount, so no caller can forget it.
 * The stored text is not rewritten: this is how it is CHECKED, and it can only find more, never less. (Digits of
 * other scripts than the fullwidth ones NFKC folds, such as Arabic-Indic, are not folded.)
 */
export function normaliseLessonText(text: string): string {
  return text.normalize("NFKC").replace(INVISIBLE, "");
}

const CURRENCY = "(?:₾|ლარ|lari\\b|gel\\b)";
/**
 * A GEL amount: „30-50 ლარი“, „220 ₾“, „150 lari“, „₾220“, „10 ლარი დაემატება“. Not „4G“, „64GB“ or
 * „5 გბ“. A lesson holding one would make the reply validator (mentionsOutOfStockPrice in
 * lib/bot/reply.ts) reject every reply repeating it whenever the amount equals an unavailable
 * product's price, and the customer then gets the apology (the 30 Oct "220 ₾" incident). A lesson
 * is told to every chat while an order is always booked at the catalog price, so an amount written
 * without the currency word („220-ად“) is held to the same rule: editing out only „ლარი“ must not
 * be a way round it.
 */
const PRICE = new RegExp(
  `\\d[\\d.,]*(?:\\s*-\\s*\\d[\\d.,]*)?\\s*-?\\s*${CURRENCY}|₾\\s*-?\\s*\\d|` +
    // The owner's own shape, no currency word at all: „220-ად მოგცემთ“ (for 220). Not „30 მეტრამდე“ or „128 GB-მდე“.
    "(?<![\\d.,])\\d{2,4}\\s*-\\s*ად|" +
    // Added for R2-XC-3, on top of the one above, which stays as it was: the reply path reads „220ად“ and „220 ად“ (no hyphen, up to five digits, not before another
    // Georgian letter) as a price too, and its own comment calls that how a price is most often promised. Not „30 ადგილიანი“.
    "(?<![\\d.,])\\d{2,5}\\s*-?\\s*ად(?![ა-ჿ])",
  "iu",
);

/**
 * The digits of a text that are not money, taken out: a Georgian mobile number, and a number glued to a unit that
 * is not a currency ("128GB", "150°", "180 დღე"). A COPY of withoutNonMoneyNumbers in lib/bot/pageRows.ts, which
 * this file may not import (that file is the reply path, and the reply path imports the prompt builder that renders
 * lessons: a cycle). lint.test.ts compares the two over a list of texts, so they cannot drift apart unnoticed.
 */
const PHONE_SHAPED = /(?<![\d.,])(?:\+?\s*995[\s-]*)?\(?5\d{2}\)?(?:[\s-]*\d{3}[\s-]*\d{3}|[\s-]*\d{2}[\s-]*\d{2}[\s-]*\d{2})(?!\d)/g;
const NON_MONEY_UNIT = "(?:GB|MB|TB|MP|mAh|გბ|მბ|ტბ|მპ|°|%|დღ(?!ეს)|თვ(?:ე|ის|ით)|წ(?:ელ|ლ)|სმ|მმ|კგ|ვტ|მ(?![ა-ჿ])|days?|months?|years?|cm|mm|kg)";
const NUMBER_WITH_UNIT = new RegExp(`(?<![\\d.,])\\d+(?:[.,]\\d+)?\\s*${NON_MONEY_UNIT}`, "giu");
export function withoutNonMoneyNumbers(text: string): string {
  return text.replace(PHONE_SHAPED, " ").replace(NUMBER_WITH_UNIT, " ");
}

/**
 * An amount with a price word beside it and no currency word: „ფასი 220 იქნება“, „220 ღირს“,
 * „250-ის მაგივრად 220“, „ფასი არის 150“. The three shapes the reply path reads as a price the owner quoted
 * (QUOTED_PRICE_PATTERNS in lib/bot/pageRows.ts, widened for NET-5 because the owner types them as often as „220 ლარი“),
 * which the lint did not know: a lesson worded that way passed the price check, and then told every customer a price
 * the order does not carry (R2-XC-3). Read on text without the numbers that are not money, as the reader does, or
 * „ფასი 64 GB-იან ბარათზე განსხვავებულია“ would be a price. Not the shapes the reader does not read („ჯამში 400“).
 */
const PRICE_WORD_SHAPES: readonly RegExp[] = [
  /ფას(?:ი|ია|ად|ს)(?![ა-ჿ])\s*[:\-]?\s*(?:არის\s+|იქნება\s+|იყოს\s+)?(\d{2,4})(?![\d.,]?\d)(?!\s+\d)/u,
  /(?<![\d.,])(\d{2,4})(?![\d.,]?\d)\s*-?\s*(?:ღირს|გახდება|იყოს)(?![ა-ჿ])/u,
  /(?:მაგივრად|ნაცვლად)\s*(\d{2,4})(?![\d.,]?\d)/u,
];

/** Whether one text holds a price by a price word (not by a currency word, which PRICE reads). Pure. */
function pricedByWord(text: string): boolean {
  const money = withoutNonMoneyNumbers(text);
  return PRICE_WORD_SHAPES.some((shape) => shape.test(money));
}

/** The same shape scrubForModel (lib/competitors/customerVoice.ts) masks: eight or more digits, spaces and dashes. */
const PHONE = /\+?\d[\d\s()-]{6,}\d/;
/** A Georgian IBAN, with or without spaces between its groups. */
export const IBAN = /\bGE\s?\d{2}\s?[A-Z]{2}(?:\s?\d){16}\b/i;
/** A web address, with or without its scheme. Also what core/sessions.ts replaces with "[link]". */
export const LINK = /(?:https?:\/\/|www\.)\S+|\b[\w-]+\.(?:com|ge|net|org|io|me|ly|be|ru|app|shop|store|info)\b(?:\/\S*)?/i;
/** What the masking of core/sessions.ts leaves behind, and any other bracketed token: lesson text has no use for one. */
const MASKED_TOKEN = /\[[^\]\n]{1,40}\]/;

/** Majority Georgian script, the product vocabulary aside: the rule of isGeorgianReply (lib/bot/reply.ts). */
export function isGeorgianText(text: string): boolean {
  const letters = withoutVocabulary(text).match(LETTER);
  if (!letters) return false;
  const georgian = letters.filter((letter) => GEORGIAN_LETTER.test(letter)).length;
  return georgian * 2 > letters.length;
}

function withoutVocabulary(text: string): string {
  return text.replace(/[A-Za-z]+/g, (word) => (LATIN_VOCABULARY.has(word.toLowerCase()) ? " " : word));
}

/** A letter that is neither Georgian nor Latin: Cyrillic, Arabic, Han… A lesson is Georgian with product terms in Latin, nothing else. */
const FOREIGN_SCRIPT = /(?![Ⴀ-ჿᲐ-ᲿA-Za-z])\p{L}/u;
/** One Latin letter used as a label — "A:", "Q:" — which is how a customer's line fakes a second answer inside a question. */
const LABEL_SHAPE = /(?:^|[\s.!?,;])[A-Za-z]\s*[:：]/;

function hasForeignLatinWord(text: string): boolean {
  return (text.match(/[A-Za-z]+/g) ?? []).some((word) => word.length > 1 && !LATIN_VOCABULARY.has(word.toLowerCase()));
}

/**
 * Everything wrong with a lesson's question and answer, in a fixed order; empty when it may be shown
 * to customers. Run at creation, at approval and at prompt render.
 */
export function lintLessonText(lesson: { question: string; answer: string }): LintProblem[] {
  // As it will be read, not as it is typed: see normaliseLessonText.
  const question = normaliseLessonText(lesson.question).trim();
  const answer = normaliseLessonText(lesson.answer).trim();
  const both = `${question}\n${answer}`;
  const problems: LintProblem[] = [];
  if (!question || !answer) problems.push("empty");
  if (PRICE.test(both) || pricedByWord(question) || pricedByWord(answer)) problems.push("price");
  if (IBAN.test(both)) problems.push("bank_account");
  if (PHONE.test(both)) problems.push("phone");
  if (LINK.test(both)) problems.push("link");
  if (MASKED_TOKEN.test(both)) problems.push("masked_token");
  if (hasForeignLatinWord(both)) problems.push("latin_word");
  if ((question && !isGeorgianText(question)) || (answer && !isGeorgianText(answer))) problems.push("not_georgian");
  // The language check counts letters, so a Georgian question can still carry a sentence in another script, or a fake "A:".
  if (FOREIGN_SCRIPT.test(both)) problems.push("foreign_script");
  if (LABEL_SHAPE.test(both)) problems.push("label_shape");
  if (question.length > MAX_QUESTION_CHARS) problems.push("question_too_long");
  if (answer.length > MAX_ANSWER_CHARS) problems.push("answer_too_long");
  return problems;
}

/** Whether a lesson's text holds a GEL amount (the one problem the owner fixes by editing the card). */
export function hasGelAmount(text: string): boolean {
  const plain = normaliseLessonText(text);
  return PRICE.test(plain) || pricedByWord(plain);
}

// ─── Word stems ──────────────────────────────────────────────────────────────────────────

/**
 * Words that confirm, deny or greet without saying anything: they are not content, so a reply made
 * only of them („დიახ რათქმაუნდა“, „კი შეგიძლიათ“) supports nothing.
 */
const EMPTY_WORDS: ReadonlySet<string> = new Set([
  "დიახ", "არა", "კარგი", "კაი", "თქმა", "უნდა", "რასაკვირველია", "ნამდვილად", "ზუსტად",
  "სწორია", "მშვენიერი", "გასაგებია", "გიდასტურებთ", "გამარჯობა", "გამარჯობათ", "მადლობა", "გმადლობთ", "ხომ",
]);
/** „რათქმაუნდა“ in the spellings the owner types it (რათქმაუნდა, რათქუმ…): "of course", never content. */
const OF_COURSE = /^რათქ/u;

/**
 * The stems of a text: its words of four or more letters, lower-cased, cut to their first five
 * characters, without the empty words above. Five characters keep a Georgian word's root and drop
 * most of its case ending (ბარათს, ბარათზეა → ბარათ), which is all the comparisons below need.
 */
export function wordStems(text: string): string[] {
  const stems: string[] = [];
  for (const word of text.toLowerCase().match(/[\p{L}\p{M}]+/gu) ?? []) {
    if ([...word].length < 4 || EMPTY_WORDS.has(word) || OF_COURSE.test(word)) continue;
    stems.push([...word].slice(0, 5).join(""));
  }
  return stems;
}

/**
 * The share of the answer's stems that the owner's own lines contain, 0 to 1. A lesson whose answer
 * was mostly written by the model (or copied from the customer's question after a bare „დიახ“)
 * scores low and waits for the owner; an answer with no stems at all scores 0.
 */
export function supportRatio(answer: string, ownerLines: readonly string[]): number {
  const wanted = new Set(wordStems(answer));
  if (wanted.size === 0) return 0;
  const said = new Set(ownerLines.flatMap(wordStems));
  let found = 0;
  for (const stem of wanted) if (said.has(stem)) found += 1;
  return found / wanted.size;
}

/**
 * The owner's lines say next to nothing by themselves: fewer than two content stems. Then whatever
 * a lesson claims came from the customer's question („5 წლიანი გარანტია აქვს ხომ?“ — „დიახ“), which
 * is exactly how a customer could plant a claim under the owner's name.
 */
export function isBareConfirmation(ownerQuote: string): boolean {
  return new Set(wordStems(ownerQuote)).size < 2;
}

/**
 * What turns a statement around without touching its content words, which wordStems cannot see:
 * a negation (არ, ვერ, არც, ნუ… are under four letters, so they are no stem; „აღარ“ and „არასდროს“
 * are one stem among others, so a lesson with and one without them still overlap) and every
 * number. „კამერას აქვს ღამის ხედვა“ and „კამერას არ აქვს ღამის ხედვა“, „2-3 სამუშაო დღეში“ and
 * „1-2 სამუშაო დღეში“, reduce to the same stems.
 *
 * The COUNT of negations counts, not which words they are („ვერ“ and „არ“ turn a statement the same
 * way), and a number is its value, whether written in digits or as one of the words one to ten.
 * A spelled number above ten has no value here: it stands for itself, so two different ones differ
 * and the same one in another case ending only costs the owner a tap. „არა“ and „დიახ“ are answers,
 * not claims, and the model keeps or drops them at will: they are not counted.
 */
const NEGATIONS: ReadonlySet<string> = new Set([
  "არ", "ვერ", "აღარ", "ვეღარ", "არც", "ვერც", "ნუ", "ნურც", "არაა",
  "არავინ", "არავის", "არაფერი", "არაფერს", "არსად", "არასდროს", "არასოდეს", "არანაირი", "არანაირ",
]);
const NUMBER_WORD = /^(ერთ|ორ|სამ|ოთხ|ხუთ|ექვს|შვიდ|რვა|ცხრა|ათ)(?:ი|ის|ს|ივე)?$/u;
const NUMBER_VALUE: Readonly<Record<string, string>> = { ერთ: "1", ორ: "2", სამ: "3", ოთხ: "4", ხუთ: "5", ექვს: "6", შვიდ: "7", რვა: "8", ცხრა: "9", ათ: "10" };
const BIG_NUMBER_WORD = /^(?:ასი|ათასი)$/u;
const BIG_NUMBER_VALUE: Readonly<Record<string, string>> = { ასი: "100", ათასი: "1000" };
/** The beginnings of the spelled numbers above ten ("ოცდაათი", "ორმოცდაათი", "თერთმეტი"): the word list holds them back too. */
const SPELLED_ABOVE_TEN: readonly string[] = [
  "ოცდა", "ოც", "ორმოც", "სამოც", "ოთხმოც", "ორას", "სამას", "ოთხას", "ხუთას", "ექვსას", "შვიდას", "რვაას", "ცხრაას",
  "თერთმეტ", "თორმეტ", "ცამეტ", "თოთხმეტ", "თხუთმეტ", "თექვსმეტ", "ჩვიდმეტ", "თვრამეტ", "ცხრამეტ",
];
const TENS_AND_UP = new RegExp(`^(?:${SPELLED_ABOVE_TEN.join("|")})`, "u");

/** What one token says about the claim: a negation, a number (by value), or nothing. */
function claimWord(token: string): { negation: true } | { number: string } | null {
  if (/^\d/.test(token)) return { number: String(Number(token)) };
  if (NEGATIONS.has(token)) return { negation: true };
  if (BIG_NUMBER_WORD.test(token)) return { number: BIG_NUMBER_VALUE[token]! };
  const small = NUMBER_WORD.exec(token)?.[1];
  if (small) return { number: NUMBER_VALUE[small]! };
  return TENS_AND_UP.test(token) ? { number: token } : null;
}

const tokensOf = (text: string) => text.toLowerCase().match(/\d+|[\p{L}\p{M}]+/gu) ?? [];

/** Every negation (counted) and every number (by value) of a text, as one string: equal for two answers that make the same claim. */
export function claimSignature(text: string): string {
  let negations = 0;
  const numbers: string[] = [];
  for (const token of tokensOf(text)) {
    const word = claimWord(token);
    if (word && "negation" in word) negations += 1;
    else if (word) numbers.push(word.number);
  }
  return `${negations}|${numbers.sort().join(",")}`;
}

/**
 * The stems of a text without the words claimSignature already counts: a spelled number or „აღარ“
 * would otherwise lower the overlap of two answers that differ in nothing else, which is exactly
 * the pair to be recognised.
 */
function contentStems(text: string): Set<string> {
  return new Set(wordStems(tokensOf(text).filter((token) => claimWord(token) === null).join(" ")));
}

/** The share of content words two answers have in common, 0 to 1; 0 when either has fewer than three of them. */
export function stemOverlap(a: string, b: string): number {
  const first = contentStems(a);
  const second = contentStems(b);
  if (first.size < 3 || second.size < 3) return 0;
  let shared = 0;
  for (const stem of first) if (second.has(stem)) shared += 1;
  return shared / (first.size + second.size - shared);
}

/** At this overlap of content words, and the same claim, two answers say the same: nearDuplicate. lint.test.ts pins the boundary on both sides. */
const SAME_WORDS_OVERLAP = 0.8;
/**
 * At this overlap a new answer is the sibling of a lesson in use or waiting: not the same, but close enough that
 * whether it corrects the old one is the owner's to say. The short correction by one word („ბარათი ჩაიდება კამერის
 * უკანა პანელზე“, then „წინა“) shares 0.5 to 0.78 of its words; a neighbouring fact about the same product stays
 * under 0.4 (T2-DEDUP-1).
 */
export const SIBLING_OVERLAP = 0.5;

/** The content words of the two answers overlap by 80 % or more, each with at least three of them: fewer are only compared whole. */
function sameWords(a: string, b: string): boolean {
  return stemOverlap(a, b) >= SAME_WORDS_OVERLAP;
}

const plainText = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * Two lessons that say the same: same product scope, and the same answer but for small wording. A
 * negation or a number added, dropped or changed is another claim, not a rewording: the owner
 * correcting a lesson ("does" → "does not", 2-3 days → 1-2 days) must never be counted as the owner
 * repeating it (core/decide.ts row 3), which would hide the correction for good.
 */
export function nearDuplicate(
  a: { answer: string; sku: string | null },
  b: { answer: string; sku: string | null },
): boolean {
  if ((a.sku ?? null) !== (b.sku ?? null)) return false;
  if (plainText(a.answer) === plainText(b.answer)) return plainText(a.answer) !== "";
  if (claimSignature(a.answer) !== claimSignature(b.answer)) return false;
  return sameWords(a.answer, b.answer);
}

/**
 * The same product and the same words, but a negation or a number differs: the newer answer
 * reverses the older, it does not repeat it. Found by code, so the owner gets the "replace the old
 * lesson" card whether or not the model noticed (it is shown only the newest 200 lessons).
 */
export function contradicts(
  a: { answer: string; sku: string | null },
  b: { answer: string; sku: string | null },
): boolean {
  if ((a.sku ?? null) !== (b.sku ?? null)) return false;
  return claimSignature(a.answer) !== claimSignature(b.answer) && sameWords(a.answer, b.answer);
}

/**
 * The same product, the same claim signature and the same words but for one put in place of another
 * („უკანა“ for „წინა“, „ქართულად“ for „ინგლისურად“): each answer holds a content stem the other lacks.
 * Not a rewording (same stems) and not a detail added or dropped (one stem set holds the other).
 * Read by code only where the model pointed at nothing: a lesson that differs in one word is asked
 * about, never counted as said again. Without it a correction that changes no negation and no number
 * was swallowed as "the owner said it again" whenever the answers were long enough (nine content words
 * make one swapped word 80 % overlap) and the model had not reported the conflict (T2-DEDUP-1).
 */
export function swapsAWord(
  a: { answer: string; sku: string | null },
  b: { answer: string; sku: string | null },
): boolean {
  if ((a.sku ?? null) !== (b.sku ?? null)) return false;
  if (claimSignature(a.answer) !== claimSignature(b.answer) || !sameWords(a.answer, b.answer)) return false;
  const first = contentStems(a.answer);
  const second = contentStems(b.answer);
  return [...first].some((stem) => !second.has(stem)) && [...second].some((stem) => !first.has(stem));
}

/** What code writes on a card that reverses a lesson (a negation or a number differs). */
export const REVERSES_WHY = "Same words as that lesson, but a negation or a number differs: this reverses it.";
/** What code writes on a card that swaps one word of a lesson. */
export const SWAPS_WHY = "Same words as that lesson, but one word is another: this may correct it.";
/** What the store writes on each of two cards the model made in one sitting that say the opposite of each other (saveScan). */
export const SAME_SITTING_WHY = "Said in the same sitting, and says the opposite or changes one word: approve one of the two.";

/**
 * Why the answer `a` stands against the lesson `b`, in the words a card carries; null when it does not.
 * The one question decide() asks of a lesson in use or waiting when it makes a card, and store.ts asks
 * again when a waiting card is approved with other wording than it was made with: they cannot disagree.
 */
export function standsAgainstLesson(
  a: { answer: string; sku: string | null },
  b: { answer: string; sku: string | null },
): string | null {
  if (contradicts(a, b)) return REVERSES_WHY;
  return swapsAWord(a, b) ? SWAPS_WHY : null;
}

// ─── The lexicon ─────────────────────────────────────────────────────────────────────────

/**
 * Every reason a lesson can be held for the owner. The first twelve are also what the model may
 * report as "touches" (core/schema.ts TOUCHES); the word list below reports the same names, so a
 * card shows one vocabulary. labels.ts has the wording for each.
 */
export const RISKS = [
  "price",
  "discount_or_gift",
  "payment",
  "delivery_time",
  "stock_or_variant",
  "warranty_or_returns",
  "contact_or_callback",
  "link_or_media",
  "order_process",
  "third_party",
  "number_or_spec",
  "working_hours",
  "ambiguous_term",
  "absolute_claim",
  "bare_confirmation",
  "owner_question",
  "price_in_text",
  "kind_policy",
  "kind_manner",
  "low_confidence",
  "weak_support",
  "several_products",
  "product_not_evidenced",
  "unknown_product",
  "whole_shop_scope",
  "unverified_conflict",
  "unverified_known",
] as const;
export type Risk = (typeof RISKS)[number];

const NOT_LETTER_BEFORE = "(?<![\\p{L}\\p{M}\\p{N}])";
const NOT_LETTER_AFTER = "(?![\\p{L}\\p{M}\\p{N}])";
const wholeWords = (words: readonly string[]) => new RegExp(`${NOT_LETTER_BEFORE}(?:${words.join("|")})${NOT_LETTER_AFTER}`, "iu");
const stems = (list: readonly string[]) => new RegExp(list.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "iu");

/**
 * Georgian stems by topic, matched anywhere in a word (ფას finds ფასი and ფასდაკლება). A hit only
 * ever moves a lesson from "goes live by itself" to "waits for the owner", so a stem that also
 * matches an innocent word (სახელ in სახელმძღვანელო) costs one tap, never a wrong answer.
 */
const LEXICON: readonly { risk: Risk; re: RegExp }[] = [
  // „6“ megapixels was a slip of the owner's: no number goes live without him.
  { risk: "number_or_spec", re: /\d/ },
  { risk: "number_or_spec", re: wholeWords(["ერთი?", "ორი?", "ორივე", "სამი?", "ოთხი?", "ხუთი?", "ექვსი?", "შვიდი?", "რვა", "ცხრა", "ათი?", "ასი?", "ათასი?"]) },
  // Above ten as well: „ოცდაათი მეტრიდან“ is a spec the owner may get wrong like „6“ megapixels. Word-initial, because „ოც“ sits inside ამოცნობა.
  { risk: "number_or_spec", re: new RegExp(`${NOT_LETTER_BEFORE}(?:${SPELLED_ABOVE_TEN.join("|")})`, "iu") },
  { risk: "price", re: stems(["₾", "ლარ", "ფას", "ღირ", "იაფ", "ძვირ", "ეკონომ", "თანხ"]) },
  { risk: "price", re: wholeWords(["gel", "lari"]) },
  { risk: "discount_or_gift", re: stems(["უფასო", "ფასდაკლ", "აქცი", "საჩუქ"]) },
  { risk: "payment", re: stems(["ჩარიცხ", "გადარიცხ", "ანგარიშ", "გადახდ", "გადაიხდ", "წინასწარ", "განვადებ", "ბანკ", "თბს", "თიბისი", "ნაღდ"]) },
  {
    risk: "delivery_time",
    re: stems([
      "დღეს", "ხვალ", "დღე", "კვირ", "თვე", "საათ", "წუთ", "შაბათ", "პარასკევ",
      "მიწოდ", "მოვიტან", "მოგიტან", "მიიღებ", "ჩამოვა", "გზაში", "კურიერ",
      // A deadline without a day of the week: „ნოემბრის ბოლომდე“. Not „მარტ“, which sits inside უმარტივესად.
      "იანვ", "თებერვ", "აპრილ", "ივნის", "ივლის", "აგვის", "სექტემბ", "ოქტომბ", "ნოემბ", "დეკემბ",
      "ბოლომდე", "ვადა", "შეთავაზებ", "მოქმედებ", "სეზონ",
      // "For now", "at this stage", "in this period", "for a limited time", "until the new year": true today, not next month (R2-LEARN-2).
      "დროებით", "ეტაპ", "პერიოდ", "შეზღუდულ", "წლამდე",
    ]),
  },
  // Whole words: as stems they sit inside ახლავს ("comes with"), რამდენჯერ and დამალეთ.
  { risk: "delivery_time", re: wholeWords(["ახლა", "ახლავე", "ეხლა", "ეხლავე", "ამჟამად", "ჯერ", "ჯერჯერობით", "მალე", "მალევე"]) },
  // What is on the shelf and what comes in the box: a free card in the box was a promotion that lived two days.
  // „ვერსი“ and „პარტი“: "the new version", "the first batch": what a later batch or version may not have (R2-LEARN-2).
  { risk: "stock_or_variant", re: stems(["გვაქვს", "მარაგ", "დარჩ", "საწყობ", "მოდელ", "მოყვება", "ახლავს", "იყიდება", "ვყიდით", "გაიყიდა", "აღარ", "ვერსი", "პარტი"]) },
  // A colour on the shelf (ფერი, ნაცრისფერი), not "in colour" (ფერადი ღამის ხედვა).
  { risk: "stock_or_variant", re: /ფერ(?!ად)/u },
  {
    risk: "contact_or_callback",
    re: stems([
      "ნომერ", "დაგვიკავშირდ", "დაგიკავშირდ", "დარეკ", "დაგვირეკ", "დაურეკ", "გირეკ", "მოგწერ", "მომწერ", "მოგვწერ",
      "გიგზავნ", "მიღებისთანავე", "ლაპარაკ", "გეტყვი",
    ]),
  },
  // Service and legal claims the shop makes: installation, set-up, an invoice, being a natural person.
  { risk: "order_process", re: stems(["სახელ", "გვარ", "მისამართ", "შეკვეთ", "გაფორმ", "გავაფორმ", "გააფორმ", "გაგიფორმ", "უქმ", "მონტაჟ", "დაყენებ", "გამართვ", "ინსტალ", "ინვოის", "ფიზიკური პირ", "შპს"]) },
  { risk: "warranty_or_returns", re: stems(["გარანტი", "დაბრუნ", "შეცვლ", "გაცვლ", "შეკეთ", "გაფუჭ", "შეგიკეთ", "შეგიცვლ", "გაგიცვლ", "გადაგიცვლ"]) },
  { risk: "link_or_media", re: stems(["ვიდეოში", "ფოტოზე", "სურათ", "რეკლამ", "ესაა", "ესეთ", "ასეთ", "ლინკ", "ბმულ", "[link]", "http", "www."]) },
  // "this camera": true of whatever the customer was looking at, which the next customer is not.
  { risk: "link_or_media", re: new RegExp(`${NOT_LETTER_BEFORE}ეს\\s+კამერ`, "iu") },
  // "this one", "that one": whatever the owner was pointing at (an ad, a photo he sent). Whole words: as a stem „ამ“ sits inside კამერა.
  { risk: "link_or_media", re: wholeWords(["ამას", "მაგას", "იმას", "ეგ", "ეგეც", "მაგ", "ეს", "ესეც"]) },
  { risk: "third_party", re: stems(["მაგთი", "ჯეოსელ", "ბილაინ", "სილქნეტ", "სხვაგან", "კონკურენტ"]) },
  { risk: "working_hours", re: stems(["არასამუშაო", "სამუშაო საათ", "შაბათ-კვირ", "24/7"]) },
  // The owner writes ჩიპი for the SIM card and for the memory card, and კარტა for both too.
  { risk: "ambiguous_term", re: stems(["ჩიპ", "კარტ"]) },
  { risk: "absolute_claim", re: stems(["არავის", "არასდროს", "არასოდეს", "ყოველთვის", "არანაირ", "ნებისმიერ", "აუცილებლად"]) },
];

/** The risky topics a text touches, each once, in RISKS order. */
export function lexicalRisks(text: string): Risk[] {
  const plain = normaliseLessonText(text);
  const found = new Set<Risk>();
  for (const { risk, re } of LEXICON) if (re.test(plain)) found.add(risk);
  return RISKS.filter((risk) => found.has(risk));
}
