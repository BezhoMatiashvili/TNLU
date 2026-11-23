import { MIN_CONFIDENCE } from "./decide";
import { CONFLICT_SOURCES, IGNORE_REASONS, LESSON_KINDS, RELATIONS, TOUCHES } from "./schema";

/**
 * Reads the model's reply as it is before the strict schema does (core/schema.ts Extraction).
 *
 * The API does not enforce the lists (kind, relation, touches, where, with, reason): this SDK turns
 * an enum into description text, so the reply is "valid" to the API and then one value outside a
 * list threw away the whole reply, every other lesson of the sitting with it, and three such
 * replies settled the owner's lines as examined for good. Part C of this change already reads its
 * lists this way (lib/bot/mediaModels.ts). Here a value outside a list becomes the careful choice,
 * and a lesson that needed any such reading is held below the confidence that lets it go live by
 * itself, so the model's slips can only make a lesson wait, never reach a customer sooner.
 *
 * What it cannot read it leaves as it is: a reply of the wrong SHAPE still fails the strict parse
 * and counts as a failed try of the sitting.
 */

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const isOneOf = <T extends string>(list: readonly T[], value: unknown): value is T => typeof value === "string" && (list as readonly string[]).includes(value);

/** A touch the model wrote loosely ("warranty", "Delivery time") as the one of TOUCHES it can only mean; null when none or several fit. */
function touchOf(value: string): string | null {
  const wanted = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!wanted) return null;
  const fits = TOUCHES.filter((touch) => touch === wanted || touch.startsWith(wanted) || wanted.startsWith(touch.split("_")[0]!));
  return fits.length === 1 ? fits[0]! : null;
}

/** The reply as it will be parsed, and one line for each value that was read instead of taken as written. */
export function normaliseExtraction(raw: unknown): { value: unknown; notes: string[] } {
  if (!isObject(raw)) return { value: raw, notes: [] };
  const notes: string[] = [];
  const lessons = Array.isArray(raw.lessons)
    ? raw.lessons.map((entry, index) => {
        if (!isObject(entry)) return entry;
        const where = `lessons.${index}`;
        const out: Json = { ...entry };
        let read = false;
        const note = (field: string, was: unknown, now: string) => {
          read = true;
          notes.push(`${where}.${field}: ${JSON.stringify(was)} read as ${now}`);
        };
        if (typeof out.kind === "string" && !isOneOf(LESSON_KINDS, out.kind)) {
          note("kind", out.kind, "policy");
          out.kind = "policy";
        }
        if (typeof out.relation === "string" && !isOneOf(RELATIONS, out.relation)) {
          note("relation", out.relation, "no_bot_answer");
          out.relation = "no_bot_answer";
        }
        if (Array.isArray(out.touches)) {
          out.touches = out.touches.flatMap((touch, at) => {
            if (typeof touch !== "string" || isOneOf(TOUCHES, touch)) return [touch];
            const fit = touchOf(touch);
            note(`touches.${at}`, touch, fit ?? "nothing (dropped)");
            return fit === null ? [] : [fit];
          });
        }
        if (isObject(out.alreadyKnown) && typeof out.alreadyKnown.where === "string" && !isOneOf(["none", "faq", "product", "lesson"] as const, out.alreadyKnown.where)) {
          note("alreadyKnown.where", out.alreadyKnown.where, "none");
          out.alreadyKnown = { ...out.alreadyKnown, where: "none", ref: null };
        }
        if (Array.isArray(out.conflicts)) {
          out.conflicts = out.conflicts.map((conflict, at) => {
            if (!isObject(conflict) || typeof conflict.with !== "string" || isOneOf(CONFLICT_SOURCES, conflict.with)) return conflict;
            // A source it names loosely stays a conflict the code cannot verify: the lesson waits, and nothing is claimed about what it contradicts.
            note(`conflicts.${at}.with`, conflict.with, "a rule (not checkable)");
            return { ...conflict, with: "rule" };
          });
        }
        // Sure of a lesson it had to be read into? No: below the line that lets a lesson go live by itself.
        if (read && typeof out.confidence === "number") out.confidence = Math.min(out.confidence, MIN_CONFIDENCE - 0.01);
        return out;
      })
    : raw.lessons;
  const ignored = Array.isArray(raw.ignored)
    ? raw.ignored.map((entry, index) => {
        if (!isObject(entry) || typeof entry.reason !== "string" || isOneOf(IGNORE_REASONS, entry.reason)) return entry;
        notes.push(`ignored.${index}.reason: ${JSON.stringify(entry.reason)} read as "unclear"`);
        return { ...entry, reason: "unclear" };
      })
    : raw.ignored;
  return { value: { ...raw, lessons, ignored }, notes };
}
