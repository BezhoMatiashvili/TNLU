import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { CODE_RULES, CODE_RULE_SENTENCES } from "./core/prompt";

// The learner tells its model which rules the bot's code already has (CODE_RULES in core/prompt.ts),
// so that an owner's answer which goes against one becomes a blocked card instead of a lesson. Those
// sentences are a copy of sentences in the bot's prompt (lib/bot/context.ts, lib/sales/catalog.ts).
// When the prompt is reworded and the copy is not, the learner quotes rules the bot no longer has.
// This test reads both files as text and fails the moment a sentence of the copy is not in them.
//
// "In them" means in code that is really in the prompt. A rule line commented out of context.ts used to
// pass, because the reader took the words of a comment for the words of the prompt (MUT-12 of the review of
// 7 Nov); comment lines now count only for the one rule whose sentence is kept in a comment on purpose.

const SOURCE_FILES = ["../bot/context.ts", "../sales/catalog.ts"] as const;

/**
 * A source file as one line of the words it holds. Lines of a string array are joined the way the
 * prompt joins them (a newline, i.e. a space), `" +` concatenations are joined with nothing, comment
 * markers go, escaped quotes become quotes, and all whitespace is collapsed — so a sentence the prompt
 * wraps over three source lines is still found as one sentence.
 */
export function normaliseSource(source: string): string {
  return source
    .replace(/^[ \t]*\/\/ ?/gm, "")
    .replace(/["'`][ \t]*\+[ \t]*\n[ \t]*["'`]/g, "")
    .replace(/["'`][ \t]*,?[ \t]*\n[ \t]*["'`]/g, " ")
    .replace(/\\"/g, '"')
    .replace(/\s+/g, " ");
}

/**
 * normaliseSource of what the prompt is really built from: every comment LINE is taken out whole first,
 * so a sentence that is only in a comment is not found, and a comment between the lines of a wrapped
 * sentence does not break it.
 */
export function liveSource(source: string): string {
  return normaliseSource(source.replace(/^[ \t]*\/\/.*(?:\n|$)/gm, ""));
}

const normaliseSentence = (sentence: string) => sentence.replace(/\s+/g, " ").trim();

/** The sentences that are not in the text, as "rule id: sentence". */
export function missingSentences(rules: readonly { id: string; sentences: readonly string[] }[], text: string): string[] {
  return rules.flatMap((rule) => rule.sentences.filter((sentence) => !text.includes(normaliseSentence(sentence))).map((sentence) => `${rule.id}: ${sentence}`));
}

const raw = SOURCE_FILES.map((file) => readFileSync(path.join(__dirname, file), "utf8"));
/** Comments included. */
const allSources = raw.map((source) => normaliseSource(source)).join(" ");
/** Code only: what the prompt is really built from. */
const liveSources = raw.map((source) => liveSource(source)).join(" ");
/** Rules whose sentence is only in a comment of the prompt's source, on purpose (core/prompt.ts says why). */
const FROM_COMMENT = new Set(["no_website"]);

test("every sentence of every code rule is still in the prompt's source", () => {
  const missing = [
    ...missingSentences(CODE_RULE_SENTENCES.filter((rule) => FROM_COMMENT.has(rule.id)), allSources),
    ...missingSentences(CODE_RULE_SENTENCES.filter((rule) => !FROM_COMMENT.has(rule.id)), liveSources),
  ];
  assert.deepEqual(
    missing,
    [],
    `${missing.length} sentence(s) of CODE_RULES (src/lib/botLearning/core/prompt.ts) are no longer in lib/bot/context.ts or lib/sales/catalog.ts. ` +
      "The prompt was reworded: reword the rule to match, or the learner will quote a rule the bot no longer has.",
  );
});

test("the check fires: a sentence with one word changed, or one the files never had, is reported", () => {
  const real = CODE_RULE_SENTENCES[0].sentences[1];
  assert.ok(liveSources.includes(normaliseSentence(real)), "the real sentence is found");
  const reworded = real.replace("Never ask for", "Do not ask for");
  assert.notEqual(reworded, real);
  assert.deepEqual(missingSentences([{ id: "cash_on_delivery", sentences: [reworded] }], liveSources), [`cash_on_delivery: ${reworded}`]);
  assert.deepEqual(missingSentences([{ id: "x", sentences: ["The bot never promises a callback."] }], liveSources), ["x: The bot never promises a callback."]);
  // Not fooled by a sentence that only starts like a real one: the whole sentence has to be there.
  assert.equal(missingSentences([{ id: "x", sentences: [`${real} And one more thing.`] }], liveSources).length, 1);
});

test("a rule sentence commented out of the prompt is reported; a comment between the lines of a wrapped one is not a break", () => {
  const sentence = "Never ask for card details, prepayment, or a bank transfer.";
  const rule = [{ id: "cash_on_delivery", sentences: [sentence] }];
  const live = ["const rules = [", '  "Never ask for card details,",', '  "prepayment, or a bank transfer.",', "];"].join("\n");
  assert.deepEqual(missingSentences(rule, liveSource(live)), []);

  // The rule line commented out: the words are still in the file, no longer in the prompt.
  const commentedOut = ["const rules = [", '  // "Never ask for card details,",', '  // "prepayment, or a bank transfer.",', "];"].join("\n");
  assert.ok(normaliseSource(commentedOut).includes(sentence), "the old reading (comments as prompt text) found it, which is the hole");
  assert.deepEqual(missingSentences(rule, liveSource(commentedOut)), [`cash_on_delivery: ${sentence}`]);
  // Only its first line commented out: half a sentence is not the sentence.
  const halfGone = ["const rules = [", '  // "Never ask for card details,",', '  "prepayment, or a bank transfer.",', "];"].join("\n");
  assert.equal(missingSentences(rule, liveSource(halfGone)).length, 1);

  // A comment between the two lines of one sentence leaves the prompt as it was, so it must leave the check as it was.
  const interrupted = ["const rules = [", '  "Never ask for card details,",', "  // keep this wording in step with core/prompt.ts", '  "prepayment, or a bank transfer.",', "];"].join("\n");
  assert.deepEqual(missingSentences(rule, liveSource(interrupted)), []);
  // Only a line that is nothing but a comment is dropped: the code before an end-of-line comment is kept.
  const trailing = ['const rule = "Never ask for card details, prepayment, or a bank transfer."; // the cash rule'].join("\n");
  assert.deepEqual(missingSentences(rule, liveSource(trailing)), []);
});

test("the one rule that lives in a comment on purpose is found there, and is not found in code", () => {
  const noWebsite = CODE_RULE_SENTENCES.find((rule) => rule.id === "no_website");
  assert.ok(noWebsite, "the rule is still listed");
  assert.deepEqual(missingSentences([noWebsite], allSources), [], "its sentence is in the prompt's source, as a comment (core/prompt.ts says why)");
  // If it is ever written into the prompt itself the exemption is stale: say so, and drop it from FROM_COMMENT.
  assert.notDeepEqual(missingSentences([noWebsite], liveSources), [], "now it is code: remove the rule from FROM_COMMENT in this file");
  for (const rule of CODE_RULE_SENTENCES.filter((candidate) => !FROM_COMMENT.has(candidate.id))) {
    assert.deepEqual(missingSentences([rule], liveSources), [], `${rule.id} is code, not a comment`);
  }
});

test("the normaliser reads a prompt the way it is joined: wrapped lines, concatenations, comments, escaped quotes", () => {
  const source = [
    "const rules = [",
    '  "Never ask for card details,",',
    '  "prepayment, or a bank transfer.",',
    "  // a comment between two lines is not part of the sentence",
    '  "It is a personal price " +',
    '  "for this customer, not a public promotion.",',
    '  "Say \\"yes\\" once.",',
    "  `Template ${x} sentence`,",
    "];",
    "// The bot never sends anyone off",
    "// to a site.",
  ].join("\n");
  const text = normaliseSource(source);
  assert.ok(text.includes("Never ask for card details, prepayment, or a bank transfer."), text);
  assert.ok(text.includes("It is a personal price for this customer, not a public promotion."), text);
  assert.ok(text.includes('Say "yes" once.'), text);
  assert.ok(text.includes("The bot never sends anyone off to a site."), text);
});

test("the rules the lessons page and the blocked cards refer to are all still there, built from their sentences", () => {
  // Stored lessons name these ids as the rule they conflict with, and the page shows them: an id is never renamed.
  assert.deepEqual(
    CODE_RULES.map((rule) => rule.id),
    ["cash_on_delivery", "no_invention", "in_stock_only", "personal_prices", "no_callback_promise", "no_website", "no_push", "short_replies"],
  );
  for (const rule of CODE_RULE_SENTENCES) {
    assert.ok(rule.sentences.length > 0, rule.id);
    for (const sentence of rule.sentences) assert.ok(sentence.length >= 25 && sentence.trim() === sentence, `${rule.id}: too short to mean anything, or padded`);
    assert.equal(CODE_RULES.find((r) => r.id === rule.id)?.text, rule.sentences.join(" "), rule.id);
  }
});
