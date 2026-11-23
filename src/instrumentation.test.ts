import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { resetSwitchWarnings } from "@/lib/bot/switches";
import { register } from "./instrumentation";

// SWITCH-2 of the review of 7 Nov: a switch flipped in .env during an incident, a typo in its name and a
// variable lost in a cutover all looked the same from outside (the service restarted and nothing changed).
// The boot line says how the process READ each switch. It runs before the TNLU_DISABLE_SCHEDULER return, so
// these tests call register() with that flag set: the line is printed and no scheduler is started.
//
// The numbers at its end (the quiet window and the other knobs of the reply path) are constants read once, when
// the first register() loads the modules, so a test cannot change them afterwards: what they do with a typo is
// pinned where they are read (lib/bot/switches.test.ts, one test per knob). Here they are the defaults, and
// every name below is cleared before that first load.

const NAMES = [
  "NEXT_RUNTIME",
  "TNLU_DISABLE_SCHEDULER",
  "BOT_OWNER_RULES",
  "BOT_OWNER_MARKERS",
  "BOT_OWNER_SILENT_BOOKING",
  "BOT_THREAD_REFRESH",
  "BOT_ECHO_INGEST",
  "BOT_MEDIA",
  "BOT_MEDIA_IMAGES",
  "BOT_MEDIA_VOICE",
  "BOT_LESSONS",
  "TNLU_BOT_LEARNING",
  "BOT_QUIET_WINDOW_MS",
  "BOT_MAX_WAIT_MS",
  "BOT_ANSWER_MIN_GAP_MS",
  "BOT_THREAD_REFRESH_TIMEOUT_MS",
  "BOT_MEDIA_HOLD_MAX_MS",
  "BOT_NET_MEDIA_WAIT_MS",
  "BOT_MEDIA_WAIT_MS",
] as const;

const keep: Record<string, string | undefined> = {};
const realInfo = console.info;
const realWarn = console.warn;
let info: string[] = [];
let warn: string[] = [];

beforeEach(() => {
  for (const name of NAMES) {
    keep[name] = process.env[name];
    delete process.env[name];
  }
  process.env.NEXT_RUNTIME = "nodejs";
  process.env.TNLU_DISABLE_SCHEDULER = "1";
  resetSwitchWarnings();
  info = [];
  warn = [];
  console.info = (...args: unknown[]) => void info.push(args.map(String).join(" "));
  console.warn = (...args: unknown[]) => void warn.push(args.map(String).join(" "));
});

afterEach(() => {
  console.info = realInfo;
  console.warn = realWarn;
  for (const name of NAMES) {
    if (keep[name] === undefined) delete process.env[name];
    else process.env[name] = keep[name];
  }
});

const switchLines = () => info.filter((line) => line.startsWith("[switches]"));

/** The numbers the line ends with, in the defaults the code ships with (R2-TUNABLE-1: the effective values, so a typo shows as the default). */
const NUMBERS = "BOT_QUIET_WINDOW_MS=5000 BOT_MAX_WAIT_MS=45000 BOT_ANSWER_MIN_GAP_MS=4000 BOT_THREAD_REFRESH_TIMEOUT_MS=2500 BOT_MEDIA_HOLD_MAX_MS=25000 BOT_NET_MEDIA_WAIT_MS=120000";

test("with nothing set the boot line shows the defaults: the owner rules on, media and the learning job off", async () => {
  await register();
  assert.deepEqual(switchLines(), [
    `[switches] BOT_OWNER_RULES=on BOT_OWNER_MARKERS=on BOT_OWNER_SILENT_BOOKING=on BOT_THREAD_REFRESH=on BOT_ECHO_INGEST=on BOT_MEDIA=off BOT_MEDIA_IMAGES=off BOT_MEDIA_VOICE=off BOT_LESSONS=on TNLU_BOT_LEARNING=off ${NUMBERS}`,
  ]);
  assert.deepEqual(warn, []);
});

test("every off spelling shows as off, and what that switch takes with it shows too", async () => {
  process.env.BOT_OWNER_RULES = " OFF ";
  process.env.BOT_OWNER_MARKERS = "false";
  process.env.BOT_LESSONS = "no";
  await register();
  // BOT_OWNER_RULES=off also stops the thread read and makes echoes record-only (pageRows.ts ownerRulesEnabled).
  // BOT_OWNER_MARKERS=off also takes the silent booking turn with it (reply.ts runs it only while the owner's lines are shown).
  assert.deepEqual(switchLines(), [
    `[switches] BOT_OWNER_RULES=off BOT_OWNER_MARKERS=off BOT_OWNER_SILENT_BOOKING=off BOT_THREAD_REFRESH=off BOT_ECHO_INGEST=log BOT_MEDIA=off BOT_MEDIA_IMAGES=off BOT_MEDIA_VOICE=off BOT_LESSONS=off TNLU_BOT_LEARNING=off ${NUMBERS}`,
  ]);
});

test("the silent booking switch is on the line, every off spelling shows as off, and a value it does not know is warned about once (R2-XC-5)", async () => {
  // The one switch the money fixes added had no place on the line, so BOT_OWNER_SILENT_BOOKING=off (or a typo of the
  // name) restarted the service and the journal said nothing: the problem the line exists for.
  await register();
  assert.match(switchLines()[0]!, / BOT_OWNER_SILENT_BOOKING=on /);
  for (const off of ["off", " OFF ", "0", "false", "no"]) {
    info = [];
    process.env.BOT_OWNER_SILENT_BOOKING = off;
    await register();
    assert.match(switchLines()[0]!, / BOT_OWNER_SILENT_BOOKING=off /, JSON.stringify(off));
  }
  info = [];
  process.env.BOT_OWNER_SILENT_BOOKING = "disabled";
  await register();
  assert.match(switchLines()[0]!, / BOT_OWNER_SILENT_BOOKING=on /, "an unknown word leaves it on, as reply.ts reads it");
  assert.equal(warn.filter((line) => line.includes('BOT_OWNER_SILENT_BOOKING="disabled"')).length, 1, warn.join(" | "));
  // What the process will do, not what the variable says: reply.ts runs the silent turn only while BOT_OWNER_MARKERS is on
  // as well (wantSilent), so with the markers off the line must say off although the variable is unset or on.
  for (const value of [undefined, "on", "1"]) {
    info = [];
    if (value === undefined) delete process.env.BOT_OWNER_SILENT_BOOKING;
    else process.env.BOT_OWNER_SILENT_BOOKING = value;
    process.env.BOT_OWNER_MARKERS = "off";
    await register();
    assert.match(switchLines()[0]!, / BOT_OWNER_MARKERS=off BOT_OWNER_SILENT_BOOKING=off /, `markers off, BOT_OWNER_SILENT_BOOKING=${String(value)}`);
  }
  // BOT_OWNER_RULES=off takes it too (R3-XC-BOOTLINE-1): with the rules off no burst is ever left to the owner and the pre-send check
  // stands down, so no path reaches the silent turn, and a line that said "on" would be the line-says-on-behaviour-is-off case.
  info = [];
  delete process.env.BOT_OWNER_SILENT_BOOKING;
  delete process.env.BOT_OWNER_MARKERS;
  process.env.BOT_OWNER_RULES = "off";
  await register();
  assert.match(switchLines()[0]!, / BOT_OWNER_RULES=off BOT_OWNER_MARKERS=on BOT_OWNER_SILENT_BOOKING=off /);
  process.env.BOT_OWNER_SILENT_BOOKING = "on";
  info = [];
  await register();
  assert.match(switchLines()[0]!, / BOT_OWNER_RULES=off BOT_OWNER_MARKERS=on BOT_OWNER_SILENT_BOOKING=off /, "explicitly on, rules off: still off");
});

test("an echo switch value the code does not know shows as on and is warned about once (R2-XC-5)", async () => {
  process.env.BOT_ECHO_INGEST = "disabled";
  await register();
  assert.match(switchLines()[0]!, / BOT_ECHO_INGEST=on /);
  assert.equal(warn.filter((line) => line.includes('BOT_ECHO_INGEST="disabled"')).length, 1, warn.join(" | "));
  await register();
  assert.equal(warn.filter((line) => line.includes('BOT_ECHO_INGEST="disabled"')).length, 1, "once per process, not once per boot line");
});

test("media and the learning job show what the process will actually do, not what one variable says", async () => {
  process.env.BOT_MEDIA_IMAGES = "1";
  process.env.BOT_MEDIA_VOICE = "1";
  await register();
  // The kinds need BOT_MEDIA as well: images and voice are on in the .env and off in the process.
  assert.match(switchLines()[0]!, /BOT_MEDIA=off BOT_MEDIA_IMAGES=off BOT_MEDIA_VOICE=off/);

  info = [];
  process.env.BOT_MEDIA = "on";
  process.env.BOT_MEDIA_VOICE = "off";
  process.env.TNLU_BOT_LEARNING = "1";
  process.env.BOT_ECHO_INGEST = "log";
  await register();
  assert.match(switchLines()[0]!, /BOT_ECHO_INGEST=log BOT_MEDIA=on BOT_MEDIA_IMAGES=on BOT_MEDIA_VOICE=off BOT_LESSONS=on TNLU_BOT_LEARNING=on /);

  // The learning job is an opt-IN with its own strictness: only the character 1.
  info = [];
  process.env.TNLU_BOT_LEARNING = "true";
  await register();
  assert.match(switchLines()[0]!, /TNLU_BOT_LEARNING=off /);
});

test("a value no switch knows is on the line as the default AND warned about once, so a typo is read after the restart", async () => {
  process.env.BOT_OWNER_RULES = "of";
  await register();
  assert.match(switchLines()[0]!, /BOT_OWNER_RULES=on /);
  const typo = warn.filter((line) => line.includes('BOT_OWNER_RULES="of"'));
  assert.equal(typo.length, 1, warn.join(" | "));
  await register();
  assert.equal(warn.filter((line) => line.includes('BOT_OWNER_RULES="of"')).length, 1, "once per process, not once per boot line");
});

test("the line never carries what the environment holds, only on, off or log, and the numbers the code settled on", async () => {
  process.env.BOT_OWNER_RULES = "sk-secret-looking-value";
  process.env.BOT_LESSONS = "hunter2";
  process.env.BOT_OWNER_SILENT_BOOKING = "sk-another-one";
  await register();
  assert.equal(switchLines().length, 1, "the line is there to be checked");
  for (const line of switchLines()) assert.doesNotMatch(line, /sk-secret|hunter2|sk-another/);
  // The numbers are what readNumber settled on (a finite number), never the text of the variable: a value that is
  // not a number is the default there, so nothing but digits can stand after "=" for them.
  for (const line of switchLines()) assert.match(line, /^\[switches\]( [A-Z_]+=(on|off|log|\d+(\.\d+)?))+$/);
});

test("every dynamic import sits inside register(), after its NEXT_RUNTIME check: the edge bundle must not pull the reply graph in (R2-XC-4)", () => {
  // register() is bundled for the Node and the Edge runtime alike, and the check on NEXT_RUNTIME is replaced by a
  // constant at build time, so what sits after its return is dropped for the edge. A function of its own at the top
  // level is not dropped: its imports (the reply graph, prisma, node:crypto, node:zlib) were bundled for the edge
  // and every build printed six warnings that hid the real ones. This reads the source because a unit test cannot
  // run the bundler; `next build` shows the warnings themselves.
  const code = readFileSync(path.join(__dirname, "instrumentation.ts"), "utf8").replace(/\/\/.*$/gm, "");
  const start = code.indexOf("export async function register()");
  assert.ok(start >= 0, "register() is exported");
  let depth = 0;
  let end = -1;
  for (let i = code.indexOf("{", start); i < code.length; i += 1) {
    if (code[i] === "{") depth += 1;
    else if (code[i] === "}" && (depth -= 1) === 0) {
      end = i;
      break;
    }
  }
  const check = code.indexOf('process.env.NEXT_RUNTIME !== "nodejs"', start);
  assert.ok(check > start && check < end, "register() starts with the runtime check");
  const imports = [...code.matchAll(/\bimport\(/g)].map((match) => match.index ?? -1);
  assert.ok(imports.length >= 10, `the scheduler and switch-state imports are all dynamic (${imports.length})`);
  for (const at of imports) {
    assert.ok(at > check && at < end, `an import at offset ${at} is outside register() or before its runtime check: ${code.slice(at, at + 60)}`);
  }
  assert.equal(/^\s*import\s/m.test(code), false, "no static import: it would be bundled for the edge too");
});

test("nothing is printed outside the Node runtime, and the disabled-scheduler return is kept", async () => {
  process.env.NEXT_RUNTIME = "edge";
  await register();
  assert.equal(info.length, 0);

  process.env.NEXT_RUNTIME = "nodejs";
  await register();
  assert.ok(info.some((line) => line.includes("[scheduler] disabled by TNLU_DISABLE_SCHEDULER=1")), "the early return still runs");
  assert.equal(switchLines().length, 1);
});

test("a switch that cannot be read costs one warning and never the boot", async () => {
  // process.env as a stand-in whose BOT_OWNER_RULES throws when read: the boot line must not take the server down.
  const realEnv = process.env;
  process.env = new Proxy(realEnv, {
    get(target, key) {
      if (key === "BOT_OWNER_RULES") throw new Error("the environment could not be read");
      return Reflect.get(target, key);
    },
  });
  try {
    await register();
  } finally {
    process.env = realEnv;
  }
  assert.deepEqual(switchLines(), []);
  assert.equal(warn.filter((line) => line.startsWith("[switches] could not read the switch state:")).length, 1, warn.join(" | "));
  assert.ok(info.some((line) => line.includes("[scheduler] disabled by TNLU_DISABLE_SCHEDULER=1")), "the boot went on to its next step");
});
