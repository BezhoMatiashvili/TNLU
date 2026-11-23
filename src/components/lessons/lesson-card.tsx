"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useId, useState, useTransition, type FormEvent, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { BTN_DANGER, BTN_PRIMARY, BTN_SECONDARY, INPUT, LABEL } from "@/components/ui/styles";
import type { LessonCardView } from "@/lib/dashboard/botLessons";

/**
 * The lesson cards of the /lessons page and what the owner can do with one: approve, reword and
 * approve, reject, retire, reopen. One tap each, no confirmation: every one of them can be taken
 * back (a rejected or retired lesson reopens, an approved one retires). The one exception is
 * "Approve anyway", on a card that contradicts an FAQ, a product's facts or the owner's own
 * instructions in Settings: it asks for a note first, because the bot then tells customers
 * something one of its own sources disagrees with. A rule in the bot's code is never offered it.
 *
 * Every word on a card arrives ready from the server (lib/dashboard/botLessons.ts), which also
 * decides which buttons a card gets; the store has the last word when one is pressed, and its
 * refusal is shown under the card as it came. An approval carries what the card showed (`base`): a
 * tab left open while Claude or another tab decided the same lesson is refused, with the page
 * refreshed to what is true now, instead of overwriting the newer wording.
 *
 * The list, not the card, holds the "done" line: an approved card leaves this list on the refresh
 * that follows, and would take its own message with it.
 */

type Notice = { tone: "ok" | "warn"; text: string };
type ProductChoice = { sku: string; label: string };
type Limits = { question: number; answer: number };
/** `note` is the reason for approving over a conflict: only asked for, and only sent, when the card needs it. */
type Draft = { question: string; answer: string; sku: string; note: string };

/** The server's codes for "this card is no longer what the page shows" (store.ts LessonError). */
const STALE_CODES = new Set(["not_found", "bad_transition"]);

const TEXT_LINK = "-my-2 inline-flex min-h-10 items-center text-accent hover:underline sm:my-0 sm:min-h-0";

/**
 * A card's buttons share their row on a phone (flex-1) and wrap their labels inside it ("Approve and retire
 * the old lesson", "Edit and approve anyway"), so one button comes out two or three lines tall beside a
 * one-line "Reject". Rows are `items-stretch`: every button of a line is as tall as the tallest, its label
 * centred in it, and none is shorter than the 40px target the shared styles give it (seen at 390px: the long
 * label was taller than its neighbours).
 */
const ACTION = "flex-1 text-center sm:flex-none";
const ACTION_ROW = "flex flex-wrap items-stretch gap-2";

function Quote({ label, children, ka = false, strong = false }: { label: string; children: ReactNode; ka?: boolean; strong?: boolean }) {
  return (
    <div>
      <dt className="text-xs font-medium text-foreground-muted">{label}</dt>
      {/* pre-line keeps the line breaks of a reply typed in several lines; a pasted link wraps instead of widening the page. */}
      <dd lang={ka ? "ka" : undefined} className={cn("whitespace-pre-line wrap-anywhere", strong && "font-medium")}>
        {children}
      </dd>
    </div>
  );
}

function Counter({ length, max }: { length: number; max: number }) {
  return (
    <span className={cn("ml-1 font-normal tabular-nums", length > max && "text-critical")}>
      ({length} / {max})
    </span>
  );
}

function LessonCard({
  card,
  productChoices,
  limits,
  evidence,
  showStatus,
  onNotice,
}: {
  card: LessonCardView;
  productChoices: readonly ProductChoice[];
  limits: Limits;
  evidence: "open" | "folded";
  showStatus: boolean;
  onNotice: (notice: Notice | null) => void;
}) {
  const router = useRouter();
  const formId = useId();
  const [refreshing, startTransition] = useTransition();
  // Set before the request goes out: the transition only turns pending once the refresh starts,
  // so a double tap (or Approve then Reject) on a slow connection would otherwise send both.
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  // The note for "Approve anyway" while its form is open; null while it is closed.
  const [anywayNote, setAnywayNote] = useState<string | null>(null);
  const busy = sending || refreshing;

  async function send(payload: Record<string, unknown>, done: string) {
    if (busy) return;
    setSending(true);
    setError(null);
    onNotice(null);
    try {
      const res = await fetch(`/api/bot/lessons/${card.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        const message = typeof body.error === "string" && body.error ? body.error : "Couldn't save — try again.";
        if (STALE_CODES.has(body.code)) {
          // Decided meanwhile in another tab or through Claude: show the page as it now is.
          onNotice({ tone: "warn", text: message });
          startTransition(() => router.refresh());
        } else {
          setError(message);
        }
        return;
      }
      setDraft(null);
      setAnywayNote(null);
      onNotice({ tone: "ok", text: done });
      startTransition(() => router.refresh());
    } catch {
      setError("Network error — try again.");
    } finally {
      setSending(false);
    }
  }

  const replaces = card.approve.replaceLessonIds.length > 0;
  const replacing = replaces ? { replaceLessonIds: card.approve.replaceLessonIds } : {};
  const live = card.status === "active";
  // What this card showed when the owner pressed the button: the store refuses the approval if the lesson is no longer that.
  const base = { status: card.status, question: card.question, answer: card.answer, sku: card.sku };

  function approve() {
    void send({ action: "approve", ...replacing, base }, replaces ? "Approved, and the old lesson is retired." : "Approved. The bot uses it from its next answer.");
  }

  // A card held back by an FAQ, a product's facts or the owner's own instructions is approved over them or not at all, so saving its edit is that too.
  const overriding = !live && card.needsOverride !== null;

  function submitEdit(event: FormEvent) {
    event.preventDefault();
    if (!draft) return;
    const wording = { question: draft.question, answer: draft.answer, sku: draft.sku || null };
    void send(
      overriding ? { action: "approve", ...wording, override: true, note: draft.note.trim(), base } : { action: "approve", ...wording, ...(live ? {} : replacing), base },
      live
        ? "Saved. The bot uses the new wording from its next answer."
        : overriding
          ? "Approved anyway, as you worded it. Where an FAQ or the product's facts still say something else, the bot follows them; your note stays on the card."
          : "Approved as you worded it. The bot uses it from its next answer.",
    );
  }

  function submitAnyway(event: FormEvent) {
    event.preventDefault();
    if (anywayNote === null) return;
    void send(
      { action: "approve", override: true, note: anywayNote.trim(), base },
      "Approved anyway. Where an FAQ or the product's facts still say something else, the bot follows them; your note stays on the card.",
    );
  }

  const tooLong = draft ? draft.question.trim().length > limits.question || draft.answer.trim().length > limits.answer : false;
  const incomplete = draft ? !draft.question.trim() || !draft.answer.trim() : false;
  const noteMin = card.needsOverride?.minNoteChars ?? 0;
  const noteTooShort = draft && overriding ? draft.note.trim().length < noteMin : false;
  // A product the catalog no longer lists stays in the field, so the form shows what is stored.
  const choices = card.sku && !productChoices.some((choice) => choice.sku === card.sku) ? [...productChoices, { sku: card.sku, label: `${card.sku} (not in the catalog)` }] : productChoices;
  const source = (
    <dl className="flex flex-col gap-2 text-sm">
      <Quote label="The customer wrote" ka>
        {card.customerQuote ?? <span className="text-foreground-muted">(no single message)</span>}
      </Quote>
      <Quote label="You wrote" ka>
        {card.ownerQuote}
      </Quote>
      <Quote label="The bot had said" ka={card.botSaid !== null}>
        {card.botSaid ?? <span className="text-foreground-muted">{card.relationText}</span>}
      </Quote>
    </dl>
  );

  return (
    <li id={`lesson-${card.id}`} className="rounded-lg border border-border p-3 sm:p-4">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {/* Badges never wrap, so a long product name truncates inside the row instead of widening the page. */}
        <Badge variant={card.sku ? "accent" : "neutral"} className="max-w-full">
          <span className="truncate">{card.productName}</span>
        </Badge>
        <Badge>{card.kindText}</Badge>
        {showStatus && <Badge>{card.statusText}</Badge>}
        {card.edited && <Badge>Reworded by you</Badge>}
        {card.staleNote && <Badge variant="warning">May be out of date</Badge>}
      </div>

      <dl className="mt-3 flex flex-col gap-2 text-sm">
        <Quote label="When a customer asks" ka>
          {card.question}
        </Quote>
        <Quote label={live ? "The bot answers" : "The bot would answer"} ka strong>
          {card.answer}
        </Quote>
      </dl>

      {card.staleNote && <p className="mt-3 text-xs text-warning wrap-anywhere">{card.staleNote}</p>}

      {evidence === "open" ? (
        <div className="mt-3 border-t border-border pt-3">{source}</div>
      ) : (
        <details className="mt-3 text-sm">
          {/* py-3 cancelled by -my-3: a 40px target on phones at the same visual height. */}
          <summary className="-my-3 cursor-pointer select-none py-3 text-xs font-medium text-foreground-muted sm:my-0 sm:py-0">
            Where it came from
          </summary>
          <div className="mt-3">{source}</div>
        </details>
      )}

      {card.status === "pending" && card.risks.length > 0 && (
        <div className="mt-3 text-xs">
          <p className="font-medium text-warning">Why it waits for you</p>
          <ul className="mt-1 list-disc pl-4 text-foreground-muted">
            {card.risks.map((risk) => (
              <li key={risk}>{risk}</li>
            ))}
          </ul>
        </div>
      )}

      {card.conflicts.map((conflict) => (
        <div
          key={conflict.key}
          className={cn("mt-3 rounded-md border p-3 text-sm", conflict.settled ? "border-border" : "border-critical/40 bg-critical/5")}
        >
          <p className="font-medium wrap-anywhere">Contradicts: {conflict.source}</p>
          {conflict.says && <p className="mt-1 line-clamp-6 whitespace-pre-line text-foreground-muted wrap-anywhere">{conflict.says}</p>}
          {conflict.why && <p className="mt-1 text-xs text-foreground-muted wrap-anywhere">{conflict.why}</p>}
          {conflict.fix && <p className="mt-1 text-xs">{conflict.fix}</p>}
          {conflict.notice && <p className={cn("mt-1 text-xs wrap-anywhere", conflict.staleText ? "text-warning" : "text-foreground-muted")}>{conflict.notice}</p>}
          {conflict.link &&
            (conflict.link.href.startsWith("#") ? (
              <a href={conflict.link.href} className={cn(TEXT_LINK, "text-xs")}>
                {conflict.link.label}
              </a>
            ) : (
              <Link href={conflict.link.href} className={cn(TEXT_LINK, "text-xs")}>
                {conflict.link.label}
              </Link>
            ))}
        </div>
      ))}

      {live && card.promptLine === null && (
        <p className="mt-3 text-xs text-warning wrap-anywhere">
          The bot is not shown this lesson as it is worded: {card.textProblems.join("; ")}. Edit it or retire it.
        </p>
      )}
      {card.note && <p className="mt-3 text-xs text-foreground-muted wrap-anywhere">{card.note}</p>}

      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-foreground-muted">
        <span>{card.saidText}</span>
        {card.decidedText && <span>{card.decidedText}</span>}
        <span className="tabular-nums">{card.chars} characters</span>
        <Link href={card.conversationHref} className={TEXT_LINK}>
          Open the chat
        </Link>
        {card.productHref && (
          <Link href={card.productHref} className={TEXT_LINK}>
            Open the product
          </Link>
        )}
      </div>

      {!draft && anywayNote === null && (
        <div className={cn("mt-3", ACTION_ROW)}>
          {card.approve.allowed && (
            <button type="button" disabled={busy} onClick={approve} className={cn(BTN_PRIMARY, ACTION)}>
              {card.approve.label}
            </button>
          )}
          {card.approve.anyway && (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setError(null);
                setAnywayNote("");
              }}
              className={cn(card.approve.allowed ? BTN_SECONDARY : BTN_PRIMARY, ACTION)}
            >
              {card.approve.anyway.label}
            </button>
          )}
          {card.canEdit && (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setError(null);
                setDraft({ question: card.question, answer: card.answer, sku: card.sku ?? "", note: "" });
              }}
              className={cn(BTN_SECONDARY, ACTION)}
            >
              {live ? "Edit" : card.needsOverride ? "Edit and approve anyway" : "Edit and approve"}
            </button>
          )}
          {card.canReject && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void send({ action: "reject" }, "Rejected. The same answer will not be offered again.")}
              className={cn(BTN_DANGER, ACTION)}
            >
              {/* A card that can never go live is not judged, only cleared away. */}
              {card.approve.allowed || card.canEdit ? "Reject" : "Dismiss"}
            </button>
          )}
          {card.canRetire && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void send({ action: "retire" }, "Retired. The bot no longer uses it.")}
              className={cn(BTN_DANGER, ACTION)}
            >
              Retire
            </button>
          )}
          {card.canReopen && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void send({ action: "reopen" }, "Reopened. It waits for you again at the top of the page.")}
              className={cn(BTN_SECONDARY, ACTION)}
            >
              Reopen
            </button>
          )}
        </div>
      )}
      {!draft && anywayNote === null && card.approve.blockedBy && (
        // Said in the warning colour only when the card cannot be approved at all; "anyway" is a way forward.
        <p className={cn("mt-2 text-xs wrap-anywhere", card.approve.anyway ? "text-foreground-muted" : "text-warning")}>{card.approve.blockedBy}</p>
      )}

      {anywayNote !== null && card.approve.anyway && (
        <form onSubmit={submitAnyway} className="mt-3 flex flex-col gap-3 border-t border-border pt-3">
          <div>
            <label htmlFor={`${formId}-note`} className={LABEL}>
              {card.approve.anyway.prompt}
            </label>
            <textarea
              id={`${formId}-note`}
              rows={2}
              maxLength={500}
              autoFocus
              className={INPUT}
              value={anywayNote}
              onChange={(e) => setAnywayNote(e.target.value)}
            />
          </div>
          <p className="text-xs text-foreground-muted">
            At least {card.approve.anyway.minNoteChars} characters. The note stays on the card, so you can see later why it was approved over what it
            contradicts.
          </p>
          <div className={ACTION_ROW}>
            <button
              type="submit"
              disabled={busy || anywayNote.trim().length < card.approve.anyway.minNoteChars}
              className={cn(BTN_PRIMARY, ACTION)}
            >
              {busy ? "Saving…" : "Approve anyway"}
            </button>
            <button type="button" disabled={busy} onClick={() => setAnywayNote(null)} className={cn(BTN_SECONDARY, ACTION)}>
              Cancel
            </button>
          </div>
        </form>
      )}

      {draft && (
        <form onSubmit={submitEdit} className="mt-3 flex flex-col gap-3 border-t border-border pt-3">
          <div>
            <label htmlFor={`${formId}-question`} className={LABEL}>
              The question, as a customer would ask it
              <Counter length={draft.question.trim().length} max={limits.question} />
            </label>
            <textarea
              id={`${formId}-question`}
              lang="ka"
              rows={2}
              className={INPUT}
              value={draft.question}
              onChange={(e) => setDraft({ ...draft, question: e.target.value })}
            />
          </div>
          <div>
            <label htmlFor={`${formId}-answer`} className={LABEL}>
              The bot&apos;s answer
              <Counter length={draft.answer.trim().length} max={limits.answer} />
            </label>
            <textarea
              id={`${formId}-answer`}
              lang="ka"
              rows={3}
              className={INPUT}
              value={draft.answer}
              onChange={(e) => setDraft({ ...draft, answer: e.target.value })}
            />
          </div>
          <div>
            <label htmlFor={`${formId}-sku`} className={LABEL}>
              True for
            </label>
            <select id={`${formId}-sku`} className={INPUT} value={draft.sku} onChange={(e) => setDraft({ ...draft, sku: e.target.value })}>
              <option value="">The whole shop</option>
              {choices.map((choice) => (
                <option key={choice.sku} value={choice.sku}>
                  {choice.label}
                </option>
              ))}
            </select>
          </div>
          {overriding && card.needsOverride && (
            <div>
              <label htmlFor={`${formId}-edit-note`} className={LABEL}>
                {card.needsOverride.prompt}
              </label>
              <textarea
                id={`${formId}-edit-note`}
                rows={2}
                maxLength={500}
                className={INPUT}
                value={draft.note}
                onChange={(e) => setDraft({ ...draft, note: e.target.value })}
              />
              <p className="mt-1 text-xs text-foreground-muted">
                At least {card.needsOverride.minNoteChars} characters. It contradicts something the bot knows, so saving approves it anyway; the
                note stays on the card.
                {card.conflicts.some((conflict) => conflict.with === "faq" || conflict.with === "product") &&
                  " Until the FAQ or the facts say the same, the bot follows them."}
              </p>
            </div>
          )}
          <p className="text-xs text-foreground-muted">
            In Georgian, without amounts in ₾, phone numbers or links: the bot takes prices from the catalog, and a lesson is told to every
            customer.
          </p>
          <div className={ACTION_ROW}>
            <button type="submit" disabled={busy || tooLong || incomplete || noteTooShort} className={cn(BTN_PRIMARY, ACTION)}>
              {busy ? "Saving…" : live ? "Save" : overriding ? "Save and approve anyway" : replaces ? "Save, approve and retire the old lesson" : "Save and approve"}
            </button>
            <button type="button" disabled={busy} onClick={() => setDraft(null)} className={cn(BTN_SECONDARY, ACTION)}>
              Cancel
            </button>
          </div>
        </form>
      )}

      {error && (
        <p role="alert" className="mt-2 text-sm text-critical wrap-anywhere">
          {error}
        </p>
      )}
    </li>
  );
}

export type LessonGroup = { key: string; title?: string; hint?: string; cards: LessonCardView[] };

/**
 * One section's cards, under their lane headings when it has lanes. Stays mounted while cards come
 * and go, so the line that says what just happened outlives the card it is about.
 */
export function LessonList({
  groups,
  emptyText,
  productChoices,
  limits,
  evidence = "open",
  showStatus = false,
}: {
  groups: readonly LessonGroup[];
  emptyText: string;
  productChoices: readonly ProductChoice[];
  limits: Limits;
  /** Whether a card shows the chat lines it came from at once, or behind a disclosure. */
  evidence?: "open" | "folded";
  /** For a list that mixes statuses (rejected and retired). */
  showStatus?: boolean;
}) {
  const [notice, setNotice] = useState<Notice | null>(null);
  const shown = groups.filter((group) => group.cards.length > 0);
  return (
    <div className="flex flex-col gap-4">
      {notice && (
        <p role="status" className={cn("text-sm wrap-anywhere", notice.tone === "ok" ? "text-success-text" : "text-warning")}>
          {notice.text}
        </p>
      )}
      {shown.length === 0 ? (
        <p className="text-sm text-foreground-muted">{emptyText}</p>
      ) : (
        shown.map((group) => (
          <section key={group.key} className="flex flex-col gap-3">
            {group.title && (
              <div>
                <h4 className="text-sm font-medium">
                  {group.title} <span className="font-normal text-foreground-muted tabular-nums">({group.cards.length})</span>
                </h4>
                {group.hint && <p className="text-xs text-foreground-muted">{group.hint}</p>}
              </div>
            )}
            <ul className="flex flex-col gap-3">
              {group.cards.map((card) => (
                <LessonCard
                  key={card.id}
                  card={card}
                  productChoices={productChoices}
                  limits={limits}
                  evidence={evidence}
                  showStatus={showStatus}
                  onNotice={setNotice}
                />
              ))}
            </ul>
          </section>
        ))
      )}
    </div>
  );
}
