import type { StoredAdAnalysis } from "@/lib/competitors/schemas";
import type { StoredAdAnalysisV2 } from "@/lib/competitors/taxonomy";

/**
 * Reading stored analyses, whichever schema wrote them.
 *
 * competitor_ad.analysis holds either the original v1 object ({ reading, decisions, … }) or a
 * taxonomy-v2 object ({ schemaVersion: 2, creative, offerCopy, v1Reading, decisions: {creative,
 * message, offer}, … }). Every reader goes through parseStoredAnalysis so a page never assumes one
 * shape. The JSON's own shape decides; the analysisVersion column is only a hint (a v1 row and a
 * v2 row can briefly disagree while a re-analysis is being written).
 */

export type ParsedAnalysis = { version: 1; v1: StoredAdAnalysis } | { version: 2; v2: StoredAdAnalysisV2 };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function parseStoredAnalysis(json: unknown, version?: number | null): ParsedAnalysis | null {
  if (!isObject(json)) return null;
  const decisions = json.decisions;
  if (json.schemaVersion === 2 || (version === 2 && isObject(decisions) && "creative" in decisions)) {
    if (!isObject(decisions) || !isObject(decisions.creative) || !isObject(decisions.message) || !isObject(decisions.offer)) return null;
    return { version: 2, v2: json as unknown as StoredAdAnalysisV2 };
  }
  if (isObject(json.reading) && isObject(decisions)) return { version: 1, v1: json as unknown as StoredAdAnalysis };
  return null;
}

/** One English line for an ad card: what the opening says or shows. */
export function analysisHookLine(analysis: ParsedAnalysis | null): string | null {
  if (!analysis) return null;
  if (analysis.version === 1) return analysis.v1.reading.hook.english || null;
  const { creative, offerCopy, v1Reading } = analysis.v2;
  const first3s = creative?.hook.first3s;
  return (
    first3s?.spokenEnglish ||
    first3s?.captionEnglish ||
    creative?.hook.firstFrame.description ||
    v1Reading?.hook.english ||
    offerCopy?.copy.firstLineEnglish ||
    null
  );
}

/** Two-sentence summaries: the visual story (v2 creative) and the sales story (v2 offer reading, else v1). */
export function analysisSummary(analysis: ParsedAnalysis | null): { visual: string | null; sales: string | null } {
  if (!analysis) return { visual: null, sales: null };
  if (analysis.version === 1) return { visual: null, sales: analysis.v1.reading.summary };
  const { creative, offerCopy, v1Reading } = analysis.v2;
  return { visual: creative?.summary ?? null, sales: offerCopy?.summary ?? v1Reading?.summary ?? null };
}
