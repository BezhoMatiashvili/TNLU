/**
 * A tiny markdown parser for the advisor's answers: text in, a typed node tree out. The tree is
 * rendered by components/competitors/advisor-markdown.tsx as ordinary React elements — never as an
 * HTML string — so a model (or a prompt-injected ad text quoted back by one) cannot smuggle markup
 * into the dashboard: raw `<script>` stays literal text, and a link survives only if its URL parses
 * as http(s). No dependencies; pure, so it is unit-tested.
 *
 * Supported: # headings, paragraphs (single newlines kept as line breaks), - / 1. lists (nested by
 * indentation), GFM pipe tables, ``` code blocks, > quotes, --- rules; **bold**, *italic*, `code`,
 * [text](https://…), bare https:// URLs, and `[[ad:<id>]]` references rendered as ad chips.
 */

export type MdInline =
  | { type: "text"; text: string }
  | { type: "strong"; children: MdInline[] }
  | { type: "em"; children: MdInline[] }
  | { type: "code"; text: string }
  | { type: "link"; href: string; children: MdInline[] }
  | { type: "ad"; ref: string }
  | { type: "br" };

export type MdAlign = "left" | "right" | "center" | null;

export type MdBlock =
  | { type: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; children: MdInline[] }
  | { type: "paragraph"; children: MdInline[] }
  | { type: "list"; ordered: boolean; start: number; items: MdBlock[][] }
  | { type: "table"; header: MdInline[][]; align: MdAlign[]; rows: MdInline[][][] }
  | { type: "code"; text: string }
  | { type: "quote"; children: MdBlock[] }
  | { type: "hr" };

const MAX_SOURCE = 60_000;
const MAX_DEPTH = 6;

/** Only absolute http(s) URLs become links; everything else (javascript:, data:, relative…) is dropped. */
export function safeHref(raw: string): string | null {
  const href = raw.trim();
  if (!/^https?:\/\//i.test(href)) return null;
  try {
    const url = new URL(href);
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** An ad reference: our uuid, an Ad Library archive id, or an own ad's "own:<ad id>". */
export function isAdRef(ref: string): boolean {
  return UUID.test(ref) || /^(?:own:)?\d{5,25}$/.test(ref);
}
export const isUuidRef = (ref: string) => UUID.test(ref);

/** Every `[[ad:…]]` reference in a text, in order, de-duplicated. */
export function adRefsIn(text: string): string[] {
  const refs = new Set<string>();
  for (const m of text.matchAll(/\[\[ad:([^\]\s]{1,80})\]\]/g)) if (isAdRef(m[1]!)) refs.add(m[1]!);
  return [...refs];
}

// ─── inline ──────────────────────────────────────────────────────────────────────────────

const RE = {
  escape: /\\([\\`*_{}[\]()#+\-.!|>~])/y,
  ad: /\[\[ad:([^\]\s]{1,80})\]\]/y,
  code: /`([^`\n]+)`/y,
  strong: /\*\*(?=\S)([\s\S]*?\S)\*\*|__(?=\S)([\s\S]*?\S)__(?![\p{L}\p{N}])/uy,
  emStar: /\*(?=[^\s*])([^*\n]*?[^\s*])\*/y,
  emUnderscore: /_(?=[^\s_])([^_\n]*?[^\s_])_(?![\p{L}\p{N}])/uy,
  link: /\[([^\]\n]{1,500})\]\(\s*<?([^()\s<>]{1,2000})>?(?:\s+"[^"\n]*")?\s*\)/y,
  url: /https?:\/\/[^\s<>"'`]+/y,
};

function at(re: RegExp, src: string, i: number): RegExpExecArray | null {
  re.lastIndex = i;
  return re.exec(src);
}

const WORD = /[\p{L}\p{N}]/u;

export function parseInline(src: string, depth = 0): MdInline[] {
  const out: MdInline[] = [];
  let buf = "";
  const flush = () => {
    if (buf) out.push({ type: "text", text: buf });
    buf = "";
  };
  const nested = (inner: string) => (depth >= MAX_DEPTH ? [{ type: "text" as const, text: inner }] : parseInline(inner, depth + 1));
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    const prev = i > 0 ? src[i - 1]! : "";
    let m: RegExpExecArray | null;
    if (ch === "\\" && (m = at(RE.escape, src, i))) {
      buf += m[1];
      i += m[0].length;
    } else if (ch === "[" && (m = at(RE.ad, src, i)) && isAdRef(m[1]!)) {
      flush();
      out.push({ type: "ad", ref: m[1]! });
      i += m[0].length;
    } else if (ch === "`" && (m = at(RE.code, src, i))) {
      flush();
      out.push({ type: "code", text: m[1]! });
      i += m[0].length;
    } else if ((ch === "*" || (ch === "_" && !WORD.test(prev))) && (m = at(RE.strong, src, i))) {
      flush();
      out.push({ type: "strong", children: nested(m[1] ?? m[2] ?? "") });
      i += m[0].length;
    } else if (ch === "*" && (m = at(RE.emStar, src, i))) {
      flush();
      out.push({ type: "em", children: nested(m[1]!) });
      i += m[0].length;
    } else if (ch === "_" && !WORD.test(prev) && (m = at(RE.emUnderscore, src, i))) {
      flush();
      out.push({ type: "em", children: nested(m[1]!) });
      i += m[0].length;
    } else if (ch === "[" && (m = at(RE.link, src, i))) {
      flush();
      const href = safeHref(m[2]!);
      const children = nested(m[1]!);
      // An unsafe URL keeps its text and loses the link — never an <a> with javascript: in it.
      if (href) out.push({ type: "link", href, children });
      else out.push(...children);
      i += m[0].length;
    } else if (ch === "h" && !WORD.test(prev) && (m = at(RE.url, src, i))) {
      // A sentence's closing punctuation is not part of the URL.
      const raw = m[0].replace(/[.,;:!?)\]]+$/, "");
      const href = safeHref(raw);
      if (href) {
        flush();
        out.push({ type: "link", href, children: [{ type: "text", text: raw }] });
      } else {
        buf += raw;
      }
      i += raw.length || 1;
    } else if (ch === "\n") {
      flush();
      out.push({ type: "br" });
      i += 1;
    } else {
      buf += ch;
      i += 1;
    }
  }
  flush();
  return out;
}

// ─── blocks ──────────────────────────────────────────────────────────────────────────────

const FENCE = /^\s{0,3}(```|~~~)/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const HR = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^\s{0,3}>\s?/;
const LIST = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const TABLE_SEP = /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)*\|?\s*$/;

const indentOf = (s: string) => s.replace(/\t/g, "  ").length;

function splitRow(line: string): string[] {
  let row = line.trim();
  if (row.startsWith("|")) row = row.slice(1);
  if (row.endsWith("|") && !row.endsWith("\\|")) row = row.slice(0, -1);
  const cells: string[] = [];
  let cell = "";
  for (let i = 0; i < row.length; i++) {
    if (row[i] === "\\" && row[i + 1] === "|") {
      cell += "|";
      i++;
    } else if (row[i] === "|") {
      cells.push(cell.trim());
      cell = "";
    } else {
      cell += row[i];
    }
  }
  cells.push(cell.trim());
  return cells;
}

function isTableStart(lines: string[], i: number): boolean {
  const sep = lines[i + 1];
  return lines[i]!.includes("|") && sep !== undefined && sep.includes("|") && sep.includes("-") && TABLE_SEP.test(sep);
}

function startsBlock(lines: string[], i: number): boolean {
  const line = lines[i]!;
  return FENCE.test(line) || HEADING.test(line) || HR.test(line) || QUOTE.test(line) || LIST.test(line) || isTableStart(lines, i);
}

function parseBlocks(lines: string[], depth: number): MdBlock[] {
  const blocks: MdBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }
    let m: RegExpExecArray | null;
    if (FENCE.test(line)) {
      const fence = FENCE.exec(line)![1]!;
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith(fence)) body.push(lines[i++]!);
      i++; // closing fence (or end of input)
      blocks.push({ type: "code", text: body.join("\n") });
    } else if ((m = HEADING.exec(line))) {
      blocks.push({ type: "heading", level: m[1]!.length as 1 | 2 | 3 | 4 | 5 | 6, children: parseInline(m[2]!) });
      i++;
    } else if (HR.test(line)) {
      blocks.push({ type: "hr" });
      i++;
    } else if (QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i]!)) body.push(lines[i++]!.replace(QUOTE, ""));
      blocks.push({ type: "quote", children: depth >= MAX_DEPTH ? [{ type: "paragraph", children: parseInline(body.join("\n")) }] : parseBlocks(body, depth + 1) });
    } else if (isTableStart(lines, i)) {
      const header = splitRow(line);
      const align: MdAlign[] = splitRow(lines[i + 1]!).map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : c.startsWith(":") ? "left" : null));
      i += 2;
      const rows: MdInline[][][] = [];
      while (i < lines.length && rows.length < 200 && lines[i]!.trim() && lines[i]!.includes("|")) {
        const cells = splitRow(lines[i++]!);
        rows.push(header.map((_, c) => parseInline(cells[c] ?? "")));
      }
      blocks.push({ type: "table", header: header.map((h) => parseInline(h)), align: header.map((_, c) => align[c] ?? null), rows });
    } else if ((m = LIST.exec(line))) {
      const res = parseList(lines, i, depth);
      blocks.push(res.block);
      i = res.next;
    } else {
      const para: string[] = [];
      while (i < lines.length && lines[i]!.trim() && (para.length === 0 || !startsBlock(lines, i))) para.push(lines[i++]!.trim());
      blocks.push({ type: "paragraph", children: parseInline(para.join("\n")) });
    }
  }
  return blocks;
}

function parseList(lines: string[], from: number, depth: number): { block: MdBlock; next: number } {
  const first = LIST.exec(lines[from]!)!;
  const baseIndent = indentOf(first[1]!);
  const ordered = /\d/.test(first[2]!);
  const start = ordered ? Math.min(Number.parseInt(first[2]!, 10) || 1, 1_000_000) : 1;
  const items: string[][] = [];
  let i = from;
  while (i < lines.length) {
    const line = lines[i]!;
    const m = LIST.exec(line);
    if (m && indentOf(m[1]!) <= baseIndent + 1) {
      if (/\d/.test(m[2]!) !== ordered) break; // a different kind of list starts
      items.push([m[3]!]);
      i++;
      continue;
    }
    if (!line.trim()) {
      // A blank line inside a list continues it only if the list (or an item's body) resumes after it.
      let j = i + 1;
      while (j < lines.length && !lines[j]!.trim()) j++;
      const nextLine = lines[j];
      if (nextLine === undefined) break;
      const nm = LIST.exec(nextLine);
      if ((nm && indentOf(nm[1]!) <= baseIndent + 1 && /\d/.test(nm[2]!) === ordered) || indentOf(nextLine.match(/^\s*/)![0]) > baseIndent + 1) {
        i = j;
        continue;
      }
      break;
    }
    if (indentOf(line.match(/^\s*/)![0]) > baseIndent + 1 && items.length) {
      items[items.length - 1]!.push(line);
      i++;
      continue;
    }
    break;
  }
  const parsed = items.map((body) => {
    const [head, ...rest] = body;
    const minIndent = Math.min(...rest.filter((l) => l.trim()).map((l) => indentOf(l.match(/^\s*/)![0])), Number.POSITIVE_INFINITY);
    const dedented = rest.map((l) => (Number.isFinite(minIndent) ? l.replace(/\t/g, "  ").slice(minIndent) : l));
    return depth >= MAX_DEPTH ? [{ type: "paragraph" as const, children: parseInline([head, ...rest].join("\n")) }] : parseBlocks([head!, ...dedented], depth + 1);
  });
  return { block: { type: "list", ordered, start, items: parsed }, next: i };
}

export function parseMarkdown(src: string): MdBlock[] {
  const text = (src.length > MAX_SOURCE ? `${src.slice(0, MAX_SOURCE)}…` : src).replace(/\r\n?/g, "\n");
  return parseBlocks(text.split("\n"), 0);
}
