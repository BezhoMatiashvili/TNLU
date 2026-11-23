import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { LessonError, reviewLesson } from "@/lib/botLearning/store";
import { reviewRefusalText } from "@/lib/dashboard/botLessons";
import { unexpectedErrorResponse } from "@/lib/http/errorResponse";

// Session-protected by src/proxy.ts like every /api route outside its token list: only the
// signed-in owner gets here, so the decision is recorded as his. Claude's tools
// (mcp-server/src/botLessonTools.ts) call the store themselves and are recorded as "mcp".

const LESSON_ID = /^[0-9a-f-]{36}$/i;

/**
 * No length rule for the question and the answer beyond "not a whole document": the store's lint
 * owns the real limits and answers with the reason, which a schema error here would hide.
 */
const bodySchema = z.object({
  action: z.enum(["approve", "reject", "retire", "reopen"]),
  /** With approve: the wording as the owner corrected it. */
  question: z.string().max(2_000).optional(),
  answer: z.string().max(2_000).optional(),
  /** With approve: the product it is true for; null files it under the whole shop. */
  sku: z.string().max(100).nullable().optional(),
  /** With approve: the active lessons this one takes the place of. */
  replaceLessonIds: z.array(z.string().min(1).max(64)).max(20).optional(),
  /** With approve: approve although the card contradicts an FAQ, a product's facts or a lesson; needs the note. */
  override: z.boolean().optional(),
  note: z.string().max(500).optional(),
  /**
   * With approve: the lesson as the card showed it. The store refuses an approval that would change a
   * lesson which has moved on since (another tab, or Claude, decided meanwhile): an older wording must
   * not silently replace a newer one, and a stale "approve and retire" must not retire what was kept on purpose.
   */
  base: z
    .object({
      status: z.enum(["pending", "active", "rejected", "retired"]),
      question: z.string().max(2_000),
      answer: z.string().max(2_000),
      sku: z.string().max(100).nullable(),
    })
    .optional(),
});

const INVALID =
  'action must be "approve", "reject", "retire" or "reopen"; question, answer, sku, replaceLessonIds, override and base go with approve only.';

/** The owner's decision on one lesson card: approve (as it is or reworded), reject, retire, reopen. */
export async function POST(request: NextRequest, ctx: RouteContext<"/api/bot/lessons/[lessonId]">) {
  const { lessonId } = await ctx.params;
  if (!LESSON_ID.test(lessonId)) return NextResponse.json({ error: "Lesson not found." }, { status: 404 });

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: INVALID }, { status: 400 });
  const { action, question, answer, sku, replaceLessonIds, override, note, base } = parsed.data;
  const edited = question !== undefined || answer !== undefined || sku !== undefined;
  if (action !== "approve" && (edited || replaceLessonIds !== undefined || override !== undefined || base !== undefined)) return NextResponse.json({ error: INVALID }, { status: 400 });

  try {
    const result = await reviewLesson({
      id: lessonId,
      action,
      actor: "owner",
      // Only the fields that were sent: the store reads a present `sku` key as "file it under this", undefined included.
      ...(edited
        ? { edit: { ...(question !== undefined ? { question } : {}), ...(answer !== undefined ? { answer } : {}), ...(sku !== undefined ? { sku } : {}) } }
        : {}),
      ...(replaceLessonIds !== undefined ? { replaceLessonIds } : {}),
      // The store asks for the note and refuses a rule in the bot's code: it is the judge, as for every other rule.
      ...(override === true ? { override: true } : {}),
      ...(note !== undefined ? { note } : {}),
      ...(base !== undefined ? { expect: base } : {}),
    });
    return NextResponse.json({ ok: true, lesson: { id: result.lesson.id, status: result.lesson.status }, budget: result.budget });
  } catch (err) {
    if (err instanceof LessonError) {
      return NextResponse.json({ error: reviewRefusalText(err), code: err.code }, { status: err.code === "not_found" ? 404 : 400 });
    }
    return unexpectedErrorResponse("bot/lessons/[lessonId]", err, "Could not save the decision.");
  }
}
