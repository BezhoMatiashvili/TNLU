/**
 * How an environment switch is read, the same way for every one of them.
 *
 * The no-deploy levers of the owner-messages release (BOT_OWNER_RULES, BOT_OWNER_MARKERS,
 * BOT_THREAD_REFRESH, BOT_ECHO_INGEST, the BOT_MEDIA family) are edited into .env by hand, often
 * during an incident, and each used to read the value its own way: three of them took only the
 * character 0, so `BOT_OWNER_RULES=off` restarted the service and changed nothing while the operator
 * believed the feature was off. Everything below reads 0, false, off and no as "off" and 1, true, on
 * and yes as "on", in any case and with spaces around them. Anything else (unset, empty, a typo)
 * is the switch's default, and a value that is neither says so once in the log: a lever that does
 * nothing should not do it silently.
 *
 * The knobs that hold a number of milliseconds (readNumber) follow the same rule: with a bare Number() one typo
 * made the reply timers fire every millisecond or the owner's lines never be recognised, and nothing said so.
 *
 * Pure apart from reading the environment: no imports, so any module can use it.
 */

const OFF = new Set(["0", "false", "off", "no"]);
const ON = new Set(["1", "true", "on", "yes"]);

function normalised(raw: string | null | undefined): string {
  return typeof raw === "string" ? raw.trim().toLowerCase() : "";
}

/** True for 0, false, off, no — whatever the case, with or without spaces. */
export function switchIsOff(raw: string | null | undefined): boolean {
  return OFF.has(normalised(raw));
}

/** True for 1, true, on, yes — whatever the case, with or without spaces. */
export function switchIsOn(raw: string | null | undefined): boolean {
  return ON.has(normalised(raw));
}

const warned = new Set<string>();

/**
 * The switch `name` as the environment has it: off for an "off" spelling, on for an "on" spelling,
 * `fallback` for everything else (unset, empty, or a value this does not recognise — the last also
 * logged once per name and value). `alsoAccepts` names a word the caller itself takes before asking
 * (BOT_ECHO_INGEST takes "log"), so the line says what the switch really knows.
 */
export function readSwitch(
  name: string,
  fallback: boolean,
  env: Record<string, string | undefined> = process.env,
  alsoAccepts?: string,
): boolean {
  const raw = env[name];
  if (switchIsOff(raw)) return false;
  if (switchIsOn(raw)) return true;
  const value = normalised(raw);
  if (value !== "") {
    const key = `${name}=${value}`;
    if (!warned.has(key)) {
      warned.add(key);
      console.warn(
        `[bot] ${name}="${value}" is not a value this switch knows (use 0/off/false/no or 1/on/true/yes${alsoAccepts ? ` or ${alsoAccepts}` : ""}); it stays ${fallback ? "on" : "off"}`,
      );
    }
  }
  return fallback;
}

/**
 * What a numeric knob accepts: a finite number of at least `atLeast`, or one above `moreThan`; never more than a timer can hold
 * (setTimeout turns anything above 2^31-1 ms into 1 ms, the loop the whole reader exists to prevent); and, with `integer`, a whole
 * number (AbortSignal.timeout throws on 2.5, which made every thread read fail before any request: R3-FC2-TUNABLE-RANGE).
 */
export type NumberBound = ({ atLeast: number } | { moreThan: number }) & { integer?: boolean };

/** The largest delay a Node timer takes. */
export const MAX_TIMER_MS = 2_147_483_647;

/**
 * The knob `name` as the environment has it: a plain number of milliseconds (12000; not 12_000, 12s or
 * 1,000) inside `bound`. Unset or blank is `fallback`, and blank is NOT 0 (Number("") is 0, and a quiet
 * window of 0 answers every fragment of a burst on its own). A value that is not a number, not finite or
 * out of bounds is `fallback` as well, and says so once per name and value, as a switch does: with
 * `Number(env ?? default)` one typo was NaN, a quiet window that never ended and a reply timer that fired
 * every millisecond (measured: 685 claim transactions in 1.5 s for one waiting chat), or an owner who was
 * never recognised with no line in the log.
 *
 * The bound is the knob's own: 0 is a setting for a quiet window (`atLeast: 0`) and a mistake for a hard
 * cap or a deadline (`moreThan: 0`: a cap of 0 bypasses the quiet window, a deadline of 0 abandons every read).
 */
export function readNumber(name: string, fallback: number, bound: NumberBound, env: Record<string, string | undefined> = process.env): number {
  const raw = env[name];
  const text = typeof raw === "string" ? raw.trim() : "";
  if (text === "") return fallback;
  const value = Number(text);
  const inBounds =
    Number.isFinite(value) &&
    value <= MAX_TIMER_MS &&
    (bound.integer !== true || Number.isInteger(value)) &&
    ("atLeast" in bound ? value >= bound.atLeast : value > bound.moreThan);
  // Never -0: it prints as 0 and compares equal, but it is not what anyone typed.
  if (inBounds) return value === 0 ? 0 : value;
  const key = `${name}=${text}`;
  if (!warned.has(key)) {
    warned.add(key);
    const shown = text.length > 60 ? `${text.slice(0, 60)}...` : text;
    const range = ("atLeast" in bound ? `${bound.atLeast} or more` : `more than ${bound.moreThan}`) + (bound.integer ? ", a whole number" : "") + `, at most ${MAX_TIMER_MS}`;
    console.warn(`[bot] ${name}="${shown}" is not a number this knob takes (plain milliseconds such as ${fallback}, ${range}); it stays ${fallback}`);
  }
  return fallback;
}

/** Test seam: forgets which unrecognised values were already logged. */
export function resetSwitchWarnings(): void {
  warned.clear();
}
