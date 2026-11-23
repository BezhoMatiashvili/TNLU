import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { MAX_TIMER_MS, readNumber, readSwitch, resetSwitchWarnings, switchIsOff, switchIsOn } from "./switches";
import { ownerRulesEnabled } from "./pageRows";
import { ownerMarkersEnabled } from "./history";
import { threadRefreshEnabled } from "./threadRefresh";
import { mediaEnabled } from "./media";
import { MAX_ATTEMPTS, MEDIA_WAIT_MS } from "./mediaCore";

// SWITCH-2 (review of the owner-messages release): the levers an operator edits into .env during an
// incident must all read the same spellings. "off", "false", "no", in any case, with spaces, all mean
// off; only the character 0 used to work for three of them, and the restart paid for nothing.

const OFF_SPELLINGS = ["0", "off", "OFF", "Off", "false", "FALSE", "no", "No", " off ", "0 ", " 0", "\toff\n"];
const ON_SPELLINGS = ["1", "on", "ON", "true", "True", "yes", "YES", " yes ", "1 "];
const DEFAULT_SPELLINGS = [undefined, "", "   ", "maybe", "enabled", "disabled", "2", "of"];

const NAMES = [
  "BOT_OWNER_RULES",
  "BOT_OWNER_MARKERS",
  "BOT_THREAD_REFRESH",
  "BOT_MEDIA",
  "BOT_MEDIA_IMAGES",
  "BOT_QUIET_WINDOW_MS",
  "BOT_MAX_WAIT_MS",
  "BOT_ANSWER_MIN_GAP_MS",
  "BOT_THREAD_REFRESH_TIMEOUT_MS",
  "BOT_MEDIA_HOLD_MAX_MS",
  "BOT_NET_MEDIA_WAIT_MS",
] as const;
const keep: Record<string, string | undefined> = {};
const realWarn = console.warn;
let warnings: string[] = [];

beforeEach(() => {
  for (const name of NAMES) keep[name] = process.env[name];
  resetSwitchWarnings();
  warnings = [];
  console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(" "));
});

afterEach(() => {
  console.warn = realWarn;
  for (const name of NAMES) {
    if (keep[name] === undefined) delete process.env[name];
    else process.env[name] = keep[name];
  }
});

test("every off spelling is off and every on spelling is on, whatever the case and the spaces", () => {
  for (const raw of OFF_SPELLINGS) {
    assert.equal(switchIsOff(raw), true, JSON.stringify(raw));
    assert.equal(switchIsOn(raw), false, JSON.stringify(raw));
    assert.equal(readSwitch("X", true, { X: raw }), false, `${JSON.stringify(raw)} turns a default-on switch off`);
    assert.equal(readSwitch("X", false, { X: raw }), false, JSON.stringify(raw));
  }
  for (const raw of ON_SPELLINGS) {
    assert.equal(switchIsOn(raw), true, JSON.stringify(raw));
    assert.equal(switchIsOff(raw), false, JSON.stringify(raw));
    assert.equal(readSwitch("X", false, { X: raw }), true, `${JSON.stringify(raw)} turns a default-off switch on`);
    assert.equal(readSwitch("X", true, { X: raw }), true, JSON.stringify(raw));
  }
});

test("unset, empty or unrecognised is the switch's own default", () => {
  for (const raw of DEFAULT_SPELLINGS) {
    assert.equal(switchIsOff(raw), false, JSON.stringify(raw));
    assert.equal(switchIsOn(raw), false, JSON.stringify(raw));
    assert.equal(readSwitch("X", true, { X: raw }), true, JSON.stringify(raw));
    assert.equal(readSwitch("X", false, { X: raw }), false, JSON.stringify(raw));
  }
  assert.equal(switchIsOff(null), false);
  assert.equal(switchIsOn(null), false);
});

test("a value that is neither on nor off is logged once, and nothing else is", () => {
  readSwitch("BOT_X", true, { BOT_X: "maybe" });
  readSwitch("BOT_X", true, { BOT_X: " MAYBE " });
  readSwitch("BOT_X", true, { BOT_X: "perhaps" });
  readSwitch("BOT_X", true, {});
  readSwitch("BOT_X", true, { BOT_X: "" });
  readSwitch("BOT_X", true, { BOT_X: "off" });
  assert.equal(warnings.length, 2, warnings.join(" | "));
  assert.match(warnings[0]!, /BOT_X="maybe".*stays on/);
  assert.match(warnings[1]!, /BOT_X="perhaps"/);
});

test("the three default-on switches of the release read every off spelling", () => {
  for (const raw of OFF_SPELLINGS) {
    process.env.BOT_OWNER_RULES = raw;
    process.env.BOT_OWNER_MARKERS = raw;
    process.env.BOT_THREAD_REFRESH = raw;
    assert.equal(ownerRulesEnabled(), false, `BOT_OWNER_RULES=${JSON.stringify(raw)}`);
    assert.equal(ownerMarkersEnabled(), false, `BOT_OWNER_MARKERS=${JSON.stringify(raw)}`);
    assert.equal(threadRefreshEnabled(), false, `BOT_THREAD_REFRESH=${JSON.stringify(raw)}`);
  }
  for (const raw of [...ON_SPELLINGS, ...DEFAULT_SPELLINGS]) {
    for (const name of ["BOT_OWNER_RULES", "BOT_OWNER_MARKERS", "BOT_THREAD_REFRESH"] as const) {
      if (raw === undefined) delete process.env[name];
      else process.env[name] = raw;
    }
    assert.equal(ownerRulesEnabled(), true, `BOT_OWNER_RULES=${JSON.stringify(raw)}`);
    assert.equal(ownerMarkersEnabled(), true, `BOT_OWNER_MARKERS=${JSON.stringify(raw)}`);
    assert.equal(threadRefreshEnabled(), true, `BOT_THREAD_REFRESH=${JSON.stringify(raw)}`);
  }
});

test("the media switches, which default to off, read the same spellings", () => {
  for (const raw of OFF_SPELLINGS) {
    process.env.BOT_MEDIA = raw;
    assert.equal(mediaEnabled(), false, JSON.stringify(raw));
  }
  for (const raw of ON_SPELLINGS) {
    process.env.BOT_MEDIA = raw;
    process.env.BOT_MEDIA_IMAGES = raw;
    assert.equal(mediaEnabled(), true, JSON.stringify(raw));
    assert.equal(mediaEnabled("image"), true, JSON.stringify(raw));
  }
  process.env.BOT_MEDIA = "1";
  process.env.BOT_MEDIA_IMAGES = " Off ";
  assert.equal(mediaEnabled("image"), false, "each kind has its own say");
});

// --- the numeric knobs of the same release (R2-TUNABLE-1) -------------------------------------------------------
//
// The on/off switches were fixed by SWITCH-2; the knobs that hold a number of milliseconds still parsed with
// Number(env ?? default). One typo gave NaN: the quiet window never ended and the reply timer fired every
// millisecond (685 claim transactions in 1.5 s for ONE waiting chat), or the owner was never recognised and no line
// said so. An empty value gave 0: every fragment was answered on its own. 5_000 and 8s are the realistic slips: the
// first is how the source itself writes the number.

test("readNumber: unset or blank is the default, never 0; a bad value is the default and is said once", () => {
  const read = (raw: string | undefined, bound: Parameters<typeof readNumber>[2]) => readNumber("BOT_K", 5_000, bound, raw === undefined ? {} : { BOT_K: raw });
  for (const bound of [{ atLeast: 0 }, { moreThan: 0 }] as const) {
    for (const blank of [undefined, "", "   ", "\t"]) assert.equal(read(blank, bound), 5_000, `${JSON.stringify(blank)} is the default: Number("") is 0`);
    assert.equal(warnings.length, 0, "unset and blank are not worth a line");
    for (const bad of ["abc", "8s", "5_000", "5 000", "1,000", "12000ms", "NaN", "Infinity", "-Infinity", "-1", "-0.5"]) {
      assert.equal(read(bad, bound), 5_000, `${JSON.stringify(bad)} is not a number this knob takes`);
    }
    assert.equal(read("12000", bound), 12_000);
    assert.equal(read(" 12000 ", bound), 12_000, "spaces around it are fine");
    assert.equal(read("1.5", bound), 1.5, "any finite number in range");
    assert.equal(read("1e4", bound), 10_000);
    resetSwitchWarnings();
    warnings = [];
  }
  // 0 is a setting for a knob that may be 0 (no quiet window) and a mistake for one that may not (a hard cap of 0 bypasses the quiet window).
  assert.equal(read("0", { atLeast: 0 }), 0);
  assert.equal(read("-0", { atLeast: 0 }), 0);
  assert.ok(Object.is(read("-0", { atLeast: 0 }), 0), "never negative zero");
  assert.equal(warnings.length, 0, "a legal 0 is not warned about");
  assert.equal(read("0", { moreThan: 0 }), 5_000);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /BOT_K="0".*stays 5000/);
});

test("readNumber: a whole-number knob refuses 2.5, and every knob refuses what no timer can hold (R3-FC2-TUNABLE-RANGE, R3-XC-KNOB-1)", () => {
  const read = (raw: string, bound: Parameters<typeof readNumber>[2]) => readNumber("BOT_K", 2_500, bound, { BOT_K: raw });
  // AbortSignal.timeout throws on 2.5, which made every thread read fail before any request: the knob that feeds it is whole milliseconds.
  assert.equal(read("2.5", { moreThan: 0, integer: true }), 2_500, "2.5 is the default for a whole-number knob");
  assert.equal(read("3000", { moreThan: 0, integer: true }), 3_000);
  assert.equal(read("1.5", { moreThan: 0 }), 1.5, "a knob without the option still takes a fraction");
  // setTimeout turns anything above 2^31-1 into 1 ms: no knob takes it.
  assert.equal(read(String(MAX_TIMER_MS), { moreThan: 0 }), MAX_TIMER_MS);
  assert.equal(read(String(MAX_TIMER_MS + 1), { moreThan: 0 }), 2_500, "one above the largest timer is the default");
  assert.equal(read("1e12", { atLeast: 0 }), 2_500);
  assert.equal(read("Infinity", { atLeast: 0 }), 2_500);
  assert.ok(warnings.some((line) => line.includes("a whole number") && line.includes('BOT_K="2.5"')), warnings.join(" | "));
  assert.ok(warnings.some((line) => line.includes(`at most ${MAX_TIMER_MS}`)), warnings.join(" | "));
});

test("readNumber: a value it does not take is logged once per name and value, with the value and the default in the line", () => {
  readNumber("BOT_K", 45_000, { moreThan: 0 }, { BOT_K: "8s" });
  readNumber("BOT_K", 45_000, { moreThan: 0 }, { BOT_K: "8s" });
  readNumber("BOT_K", 45_000, { moreThan: 0 }, { BOT_K: " 8s " });
  readNumber("BOT_K", 45_000, { moreThan: 0 }, { BOT_K: "5_000" });
  readNumber("BOT_OTHER", 45_000, { moreThan: 0 }, { BOT_OTHER: "8s" });
  readNumber("BOT_K", 45_000, { moreThan: 0 }, {});
  readNumber("BOT_K", 45_000, { moreThan: 0 }, { BOT_K: "20000" });
  assert.equal(warnings.length, 3, warnings.join(" | "));
  assert.match(warnings[0]!, /^\[bot\] BOT_K="8s" is not .*stays 45000/);
  assert.match(warnings[1]!, /BOT_K="5_000"/);
  assert.match(warnings[2]!, /BOT_OTHER="8s"/);
  // A value that is not a number at all and runs on must not fill the journal.
  readNumber("BOT_LONG", 1, { atLeast: 0 }, { BOT_LONG: "x".repeat(5_000) });
  assert.ok(warnings[3]!.length < 400, `${warnings[3]!.length} characters`);
});

type KnobSpec = { name: string; module: string; constant: string; fallback: number; zeroIsLegal: boolean };
/** Every numeric knob of the release and where it is read: the module, the constant it becomes, its default, and whether 0 is a legal setting. */
const KNOBS: readonly KnobSpec[] = [
  { name: "BOT_QUIET_WINDOW_MS", module: "replyQueue", constant: "QUIET_WINDOW_MS", fallback: 5_000, zeroIsLegal: true },
  { name: "BOT_MAX_WAIT_MS", module: "replyQueue", constant: "MAX_WAIT_MS", fallback: 45_000, zeroIsLegal: false },
  { name: "BOT_ANSWER_MIN_GAP_MS", module: "pageRows", constant: "ANSWER_MIN_GAP_MS", fallback: 4_000, zeroIsLegal: true },
  { name: "BOT_THREAD_REFRESH_TIMEOUT_MS", module: "threadRefresh", constant: "THREAD_REFRESH_TIMEOUT_MS", fallback: 2_500, zeroIsLegal: false },
  { name: "BOT_MEDIA_HOLD_MAX_MS", module: "replyQueue", constant: "MEDIA_HOLD_MAX_MS", fallback: 25_000, zeroIsLegal: false },
  { name: "BOT_NET_MEDIA_WAIT_MS", module: "replyQueue", constant: "NET_MEDIA_WAIT_MS", fallback: 2 * MAX_ATTEMPTS * MEDIA_WAIT_MS, zeroIsLegal: false },
];

let evaluations = 0;
/**
 * The constant a module holds when it is loaded with `raw` in the environment. A fresh copy of the module each time
 * (the query string makes it a new module for the loader): these constants are read once, at import, so only a
 * real load shows what the line in the source does with a value. Kept in a variable so the type checker does not
 * try to resolve the query.
 */
async function loadedKnob(knob: KnobSpec, raw: string | undefined): Promise<number> {
  if (raw === undefined) delete process.env[knob.name];
  else process.env[knob.name] = raw;
  evaluations += 1;
  const specifier = `./${knob.module}.ts?knob=${evaluations}`;
  const loaded = (await import(specifier)) as Record<string, unknown>;
  return loaded[knob.constant] as number;
}

for (const knob of KNOBS) {
  test(`${knob.name}: abc, 8s, 5_000, blank, 0, negative and a valid number, as the module really reads them`, async () => {
    const said = () => warnings.filter((line) => line.includes(`${knob.name}=`));
    const valid = 12_345;

    assert.equal(await loadedKnob(knob, undefined), knob.fallback, "unset: the default");
    assert.equal(said().length, 0);
    assert.equal(await loadedKnob(knob, String(valid)), valid, "a plain number is taken as it is");
    assert.equal(await loadedKnob(knob, ` ${valid} `), valid);
    assert.equal(said().length, 0, "a good value is not warned about");

    // A blank value is NOT 0: Number("") is 0, and a quiet window of 0 answers every fragment on its own.
    for (const blank of ["", "   "]) assert.equal(await loadedKnob(knob, blank), knob.fallback, `blank ${JSON.stringify(blank)}`);
    assert.equal(said().length, 0, "blank means unset");

    // Not a number: the default, and a line that says so, once per value.
    for (const bad of ["abc", "8s", "5_000", "-1"]) {
      warnings = [];
      resetSwitchWarnings();
      assert.equal(await loadedKnob(knob, bad), knob.fallback, `${knob.name}=${bad}`);
      assert.equal(said().length, 1, `${bad}: ${warnings.join(" | ")}`);
      assert.ok(said()[0]!.includes(`="${bad}"`), said()[0]);
    }

    // 0: a setting for the knobs that may be 0, and the default (with a line) for the ones that must not.
    warnings = [];
    resetSwitchWarnings();
    if (knob.zeroIsLegal) {
      assert.equal(await loadedKnob(knob, "0"), 0, "0 is a legal setting here");
      assert.equal(said().length, 0);
    } else {
      assert.equal(await loadedKnob(knob, "0"), knob.fallback, "0 would switch the knob's job off");
      assert.equal(said().length, 1, warnings.join(" | "));
    }
  });
}
