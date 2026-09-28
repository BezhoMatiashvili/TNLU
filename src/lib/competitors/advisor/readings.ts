import { parseStoredAnalysis } from "@/lib/competitors/adDetail";
import type { AdReading, StoredAdAnalysis } from "@/lib/competitors/schemas";
import type { CreativeDecisions, MessageDecisions, OfferDecisions, StoredAdAnalysisV2 } from "@/lib/competitors/taxonomy";

/**
 * Read-only accessors over a stored `competitor_ad.analysis`, whichever schema wrote it.
 *
 * Three shapes coexist while the v2 backfill runs: the v1 `StoredAdAnalysis` ({ reading, decisions }),
 * a v2 reading of a re-watched ad (`creative` + `offerCopy`), and a v2 record of an ad whose media is
 * gone (`creative`/`offerCopy` null, the old reading kept as `v1Reading`, Jev v2 re-run over it). The
 * advisor, the checker and ideas all need "the hook", "the claims", "the summary" of any of them, so
 * the fallbacks live here once. Pure: no DB, no models.
 */

export type Reading = { v2: StoredAdAnalysisV2 | null; v1: StoredAdAnalysis | null };
export type JevV2 = { creative: CreativeDecisions; message: MessageDecisions; offer: OfferDecisions };

/** Shape detection is B's (adDetail.parseStoredAnalysis) so every reader agrees on which schema a row is. */
export function readAnalysis(json: unknown, version?: number | null): Reading {
  const parsed = parseStoredAnalysis(json, version);
  if (!parsed) return { v2: null, v1: null };
  return parsed.version === 2 ? { v2: parsed.v2, v1: null } : { v2: null, v1: parsed.v1 };
}

/** The old-style reading, whether it is the whole record (v1) or kept inside a v2 record. */
export function v1ReadingOf(r: Reading): AdReading | null {
  return r.v1?.reading ?? r.v2?.v1Reading ?? null;
}

/** Jev v2 judgements — the only judgements statistics may use (taxonomy §5.1). */
export function jevOf(r: Reading): JevV2 | null {
  return r.v2 ? r.v2.decisions : null;
}

export function hookOf(r: Reading): { ka: string | null; en: string | null; visual: string | null } {
  const c = r.v2?.creative;
  if (c) {
    return {
      ka: c.hook.first3s.spoken ?? c.hook.first3s.caption ?? c.hook.firstFrame.captionText ?? null,
      en: c.hook.first3s.spokenEnglish ?? c.hook.first3s.captionEnglish ?? c.hook.first3s.whatHappens ?? null,
      visual: c.hook.firstFrame.description ?? null,
    };
  }
  const v1 = v1ReadingOf(r);
  return v1 ? { ka: v1.hook.verbatim, en: v1.hook.english, visual: v1.hook.visual } : { ka: null, en: null, visual: null };
}

export function summaryOf(r: Reading): string | null {
  const parts = [r.v2?.offerCopy?.summary, r.v2?.creative?.summary].filter((s): s is string => Boolean(s));
  if (parts.length) return parts.join(" ");
  return v1ReadingOf(r)?.summary ?? null;
}

/** Product claims with their category when v2 knows it (v1 claims are plain English strings). */
export function claimsOf(r: Reading): { claim: string; category: string | null }[] {
  const v2 = r.v2?.offerCopy?.claims;
  if (v2?.length) return v2.map((c) => ({ claim: c.claim, category: c.category }));
  return (v1ReadingOf(r)?.claims ?? []).map((claim) => ({ claim, category: null }));
}

export function productShownOf(r: Reading): { name: string | null; model: string | null } {
  const o = r.v2?.offerCopy?.product;
  if (o) return { name: o.name, model: o.modelOrBrand };
  const v1 = v1ReadingOf(r);
  return { name: v1?.productShown ?? r.v2?.creative?.product.shown ?? null, model: v1?.productModel ?? null };
}

export function transcriptOf(r: Reading): { ka: string | null; en: string | null } {
  const a = r.v2?.creative?.audio;
  if (a) return { ka: a.transcript, en: a.transcriptEnglish };
  const v1 = v1ReadingOf(r);
  return { ka: v1?.audio.voiceoverTranscript ?? null, en: v1?.audio.voiceoverEnglish ?? null };
}

export function durationOf(r: Reading): number | null {
  return r.v2?.creative?.format.durationSec ?? v1ReadingOf(r)?.timing.durationSec ?? null;
}

/**
 * Prices the ad states. v2 keeps what each price is for; only `current` prices of a single item
 * are comparable across ads (a 4-camera kit's 1,299 ₾ is not "a camera price"). v1 has a flat list.
 */
export function pricesOf(r: Reading): { amountGel: number; item: string | null; kind: string }[] {
  const v2 = r.v2?.offerCopy?.offer.prices;
  if (v2) return v2.map((p) => ({ amountGel: p.amountGel, item: p.item, kind: p.kind }));
  return (v1ReadingOf(r)?.offer.pricesGel ?? []).map((amountGel) => ({ amountGel, item: null, kind: "unknown" }));
}

/** On-screen text a draft or ad carries (v2 only) — lets a truth check see claims that are not in the copy. */
export function onScreenTextOf(r: Reading): string[] {
  const c = r.v2?.creative;
  if (!c) return (v1ReadingOf(r)?.timeline ?? []).map((s) => s.onScreenText).filter((t): t is string => Boolean(t));
  return [...c.textElements.map((t) => t.text), ...c.beats.map((b) => b.onScreenText).filter((t): t is string => Boolean(t))];
}

type AnyAnswer = { type?: string; choice?: string; noul?: number; score?: number };

/** One Jev answer as a bare value: a choice key, a probability (2 dp) or a scale position (1 dp). */
export function answerValue(answer: unknown): string | number | null {
  const a = answer as AnyAnswer | null | undefined;
  if (!a || typeof a !== "object") return null;
  if (typeof a.choice === "string") return a.choice;
  if (typeof a.noul === "number") return Math.round(a.noul * 100) / 100;
  if (typeof a.score === "number") return Math.round(a.score * 10) / 10;
  return null;
}

/** A whole decision set as { key: value } — what a model or the UI needs, without probabilities. */
export function compactAnswers(answers: unknown): Record<string, string | number | null> {
  if (!answers || typeof answers !== "object") return {};
  return Object.fromEntries(Object.entries(answers as Record<string, unknown>).map(([k, v]) => [k, answerValue(v)]));
}

export const clip = (text: string | null | undefined, max: number): string | null =>
  text ? (text.length > max ? `${text.slice(0, max)}…` : text) : null;
