/**
 * String helpers for reading Westore's cabinet pages (westore.ge/platform). Like
 * competitors/adLibrary.ts this is plain regex work, not an HTML parser dependency. The helpers
 * are built for what those server-rendered PHP pages actually contain:
 *
 *  - attributes and class lists split over several lines, and bare boolean attributes (`selected>`);
 *  - markup inside <script>. The add-order page builds its cart rows from a JS template literal,
 *    and stats.php builds an export <table> in JS. A naive tag search would read those as page
 *    content, so every structural search here runs on a copy where script, style and textarea
 *    bodies and comments are blanked out with spaces, which keeps every offset unchanged.
 */

const VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr",
]);

/** The rest of a start tag after its name; quoted values may contain `>`. */
const ATTRS = `(?:[^>"']|"[^"]*"|'[^']*')*`;
const START_TAG = new RegExp(`<([A-Za-z][A-Za-z0-9-]*)(?=[\\s/>])${ATTRS}>`, "g");

const NAMED_ENTITIES = new Map<string, string>([
  ["amp", "&"], ["lt", "<"], ["gt", ">"], ["quot", '"'], ["apos", "'"], ["nbsp", " "],
  ["ndash", "–"], ["mdash", "—"], ["minus", "−"], ["hellip", "…"], ["bull", "•"], ["middot", "·"],
  ["laquo", "«"], ["raquo", "»"], ["bdquo", "„"], ["ldquo", "“"], ["rdquo", "”"], ["lsquo", "‘"],
  ["rsquo", "’"], ["copy", "©"], ["reg", "®"], ["trade", "™"], ["euro", "€"], ["times", "×"],
  ["deg", "°"], ["shy", "­"], ["zwnj", "‌"], ["zwj", "‍"],
]);

/** One pass, so "&amp;lt;" becomes "&lt;", never "<". Unknown or invalid references stay as written. */
export function decodeEntities(s: string): string {
  return s.replace(/&(#\d+|#[xX][0-9a-fA-F]+|[A-Za-z][A-Za-z0-9]*);/g, (whole, ref: string) => {
    if (ref[0] !== "#") return NAMED_ENTITIES.get(ref) ?? NAMED_ENTITIES.get(ref.toLowerCase()) ?? whole;
    const code = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
    const valid = code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff);
    return valid ? String.fromCodePoint(code) : whole;
  });
}

const blank = (s: string) => " ".repeat(s.length);

/**
 * Blanks comments and the bodies of `elements` (their own start and end tags stay), keeping
 * every offset, in one left-to-right pass: a "<!--" inside a script is script text, not a comment.
 */
export function maskRawText(html: string, elements: readonly string[] = ["script", "style", "textarea"]): string {
  const raw = elements.length ? `|<(${elements.join("|")})(?=[\\s/>])${ATTRS}>` : "";
  const re = new RegExp(`<!--[\\s\\S]*?(?:-->|$)${raw}`, "gi");
  let out = "";
  let copied = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    if (!m[1]) {
      out += html.slice(copied, m.index) + blank(m[0]);
      copied = re.lastIndex;
      continue;
    }
    // Like a browser: the body ends at the first matching end tag, whatever the script says.
    const close = new RegExp(`</${m[1]}\\s*>`, "gi");
    close.lastIndex = re.lastIndex;
    const end = close.exec(html);
    const bodyEnd = end ? end.index : html.length;
    out += html.slice(copied, re.lastIndex) + blank(html.slice(re.lastIndex, bodyEnd));
    copied = bodyEnd;
    re.lastIndex = end ? end.index + end[0].length : html.length;
  }
  return out + html.slice(copied);
}

/** Visible text: tags become spaces, script and style bodies are dropped, whitespace collapses. */
export function stripTags(html: string): string {
  const text = maskRawText(html, ["script", "style"]).replace(new RegExp(`</?[A-Za-z][A-Za-z0-9:-]*${ATTRS}>`, "g"), " ");
  return decodeEntities(text).replace(/\s+/g, " ").trim();
}

/** Attributes of one start tag; names lowercased, values decoded, a bare attribute is "". */
export function attrsOf(startTag: string): Record<string, string> {
  const body = startTag.replace(/^<\/?[A-Za-z][^\s/>]*/, "").replace(/\/?>$/, "");
  const attrs = new Map<string, string>();
  const re = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) {
    const name = m[1].toLowerCase();
    // HTML keeps the first of two same-named attributes.
    if (!attrs.has(name)) attrs.set(name, decodeEntities(m[2] ?? m[3] ?? m[4] ?? ""));
  }
  return Object.fromEntries(attrs);
}

export function hasClass(attrs: Record<string, string>, name: string): boolean {
  return (attrs.class ?? "").split(/\s+/).includes(name);
}

export type FoundTag = {
  attrs: Record<string, string>;
  /** Raw markup between the start and end tag; "" for void elements. */
  inner: string;
  /** Offset of the start tag's "<". */
  index: number;
  /** Offset just past the end tag (past the start tag for a void element). */
  end: number;
  /** false when the end tag is missing; `inner` then runs to the end of the input. */
  closed: boolean;
};

/**
 * Every `tag` element in document order, each with its own inner markup: start and end tags of
 * that name are paired with a stack, so nested same-name elements (div in div) stay balanced.
 */
export function findTags(html: string, tag: string, where?: (attrs: Record<string, string>) => boolean): FoundTag[] {
  const name = tag.toLowerCase();
  if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new Error(`findTags: "${tag}" is not a tag name.`);
  const isVoid = VOID_TAGS.has(name);
  const masked = maskRawText(html);
  const re = new RegExp(`<(/?)${name}(?=[\\s/>])${ATTRS}>`, "gi");
  const found: (FoundTag & { from: number })[] = [];
  const open: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(masked))) {
    const end = m.index + m[0].length;
    if (m[1]) {
      const i = open.pop();
      if (i !== undefined) Object.assign(found[i], { inner: html.slice(found[i].from, m.index), end, closed: true });
      continue;
    }
    found.push({ attrs: attrsOf(html.slice(m.index, end)), inner: "", index: m.index, end, closed: isVoid, from: end });
    if (!isVoid) open.push(found.length - 1);
  }
  for (const i of open) Object.assign(found[i], { inner: html.slice(found[i].from), end: html.length });
  return found
    .filter((f) => !where || where(f.attrs))
    .map((f) => ({ attrs: f.attrs, inner: f.inner, index: f.index, end: f.end, closed: f.closed }));
}

/** Every element carrying class `cls`, whatever its tag, in document order. */
export function findByClass(html: string, cls: string): FoundTag[] {
  const tags = new Set<string>();
  for (const m of maskRawText(html).matchAll(START_TAG)) {
    if (hasClass(attrsOf(m[0]), cls)) tags.add(m[1].toLowerCase());
  }
  return [...tags]
    .flatMap((tag) => findTags(html, tag, (a) => hasClass(a, cls)))
    .sort((a, b) => a.index - b.index);
}

export type TableRow = {
  /** Each cell's visible text (td and th, in order). */
  cells: string[];
  rawCells: string[];
  cellAttrs: Record<string, string>[];
};

/** The rows of a table (or of a thead/tbody fragment). Nested tables are not expected. */
export function tableRows(html: string): TableRow[] {
  return findTags(html, "tr").map((tr) => {
    const cells = [...findTags(tr.inner, "td"), ...findTags(tr.inner, "th")].sort((a, b) => a.index - b.index);
    return {
      cells: cells.map((c) => stripTags(c.inner)),
      rawCells: cells.map((c) => c.inner),
      cellAttrs: cells.map((c) => c.attrs),
    };
  });
}

/** What a page looked like, for logs and errors. Never content: size, title, and landmark names. */
export type Fingerprint = { bytes: number; title: string | null; markers: string[] };

/** alert-warning is not here: Westore styles standing notices with it. */
const ERROR_CLASSES = ["alert-danger", "alert-error", "invalid-feedback"];

/** Fixed landmarks of the cabinet pages; a fingerprint lists which ones a page has. */
const LANDMARKS: [name: string, test: (tag: string, a: Record<string, string>) => boolean][] = [
  ["login-form", (t, a) => (t === "form" && a.id === "clientLoginForm") || (t === "input" && a.name === "client-login")],
  ["order-form", (t, a) => t === "form" && a.id === "order-form"],
  ["csrf-input", (t, a) => t === "input" && a.name === "csrf"],
  ["product-select", (t, a) => t === "select" && a.id === "product-select"],
  ["city-select", (t, a) => t === "select" && a.name === "city"],
  ["status-select", (t, a) => t === "select" && a.name === "status"],
  ["orders-table", (t, a) => t === "table" && hasClass(a, "orders-table")],
  ["stock-table", (t, a) => t === "table" && a.id === "stockTable"],
  ["stats-form", (t, a) => t === "form" && a.id === "statsFilterForm"],
  ["stat-card", (_t, a) => hasClass(a, "stat-card")],
  ["kpi-card", (_t, a) => hasClass(a, "kpi-card")],
  ["hero-title", (_t, a) => hasClass(a, "hero-title")],
  ["info-box", (_t, a) => hasClass(a, "info-box")],
  ["timeline", (_t, a) => hasClass(a, "horizontal-timeline")],
  ["error-alert", (_t, a) => ERROR_CLASSES.some((c) => hasClass(a, c))],
];

export function fingerprint(html: string): Fingerprint {
  const markers = new Set<string>();
  if (/^\s*[[{]/.test(html)) markers.add("json");
  if (/<html[\s>]/i.test(html)) markers.add("html");
  for (const m of maskRawText(html).matchAll(START_TAG)) {
    const tag = m[1].toLowerCase();
    const attrs = attrsOf(m[0]);
    for (const [name, test] of LANDMARKS) if (test(tag, attrs)) markers.add(name);
  }
  if (/\bconst\s+csrf\s*=/.test(html)) markers.add("csrf-const");
  if (/\bSwal\.fire\(/.test(html)) markers.add("swal");
  const title = findTags(html, "title")[0];
  return {
    bytes: Buffer.byteLength(html, "utf8"),
    title: title ? stripTags(title.inner).slice(0, 80) || null : null,
    markers: [...markers],
  };
}
