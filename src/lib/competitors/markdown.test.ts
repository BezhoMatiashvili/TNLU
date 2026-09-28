import { test } from "node:test";
import assert from "node:assert/strict";
import { adRefsIn, parseInline, parseMarkdown, safeHref, type MdBlock, type MdInline } from "./markdown";

/** Every link href anywhere in a tree. */
function hrefs(nodes: (MdBlock | MdInline)[]): string[] {
  const out: string[] = [];
  const walk = (n: MdBlock | MdInline | (MdBlock | MdInline)[]) => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (n.type === "link") out.push(n.href);
    if ("children" in n) walk(n.children as MdInline[]);
    if (n.type === "list") n.items.forEach(walk);
    if (n.type === "table") [...n.header, ...n.rows.flat()].forEach(walk);
  };
  walk(nodes);
  return out;
}
const textOf = (nodes: MdInline[]): string =>
  nodes.map((n) => (n.type === "text" || n.type === "code" ? n.text : "children" in n ? textOf(n.children) : n.type === "ad" ? `[ad ${n.ref}]` : "\n")).join("");

test("raw HTML is kept as literal text, never as markup", () => {
  const blocks = parseMarkdown('<script>alert("x")</script>\n<img src=x onerror=alert(1)>');
  assert.equal(blocks.length, 1);
  const p = blocks[0]!;
  assert.equal(p.type, "paragraph");
  assert.equal(textOf((p as { children: MdInline[] }).children), '<script>alert("x")</script>\n<img src=x onerror=alert(1)>');
});

test("only http(s) links survive; javascript:, data: and relative URLs keep their text and lose the link", () => {
  for (const bad of ["javascript:alert(1)", "JAVASCRIPT:alert(1)", " javascript:alert(1)", "data:text/html,<b>x</b>", "/competitors", "//evil.example", "vbscript:x"]) {
    const nodes = parseInline(`[click](${bad})`);
    assert.deepEqual(hrefs(nodes), [], bad);
    assert.ok(textOf(nodes).includes("click"), bad);
  }
  assert.equal(safeHref("java\nscript:alert(1)"), null);
  assert.equal(safeHref("https://example.ge/a?b=1"), "https://example.ge/a?b=1");
  assert.deepEqual(hrefs(parseInline("[Ads Manager](https://adsmanager.facebook.com)")), ["https://adsmanager.facebook.com/"]);
  assert.deepEqual(hrefs(parseInline("see https://example.ge/x.")), ["https://example.ge/x"]);
});

test("ad references become chips only for valid ids", () => {
  const id = "0b9f3a52-5c1e-4a51-9b39-7d1f0c2f7a10";
  const nodes = parseInline(`winner [[ad:${id}]] and [[ad:own:120212803535870098]] but not [[ad:../../etc]] or [[ad:<b>]]`);
  const ads = nodes.filter((n) => n.type === "ad").map((n) => (n as { ref: string }).ref);
  assert.deepEqual(ads, [id, "own:120212803535870098"]);
  assert.ok(textOf(nodes).includes("[[ad:../../etc]]"));
  assert.deepEqual(adRefsIn(`x [[ad:${id}]] y [[ad:${id}]] [[ad:1424467836186081]] [[ad:nope]]`), [id, "1424467836186081"]);
});

test("emphasis, code and snake_case", () => {
  const nodes = parseInline("**bold** and *it* and `a_b` and own_ad_claim and __strong__");
  assert.deepEqual(nodes.map((n) => n.type), ["strong", "text", "em", "text", "code", "text", "strong"]);
  assert.ok(textOf(nodes).includes("own_ad_claim"));
  assert.deepEqual(parseInline("2 * 3 * 4").map((n) => n.type), ["text"]);
  assert.deepEqual(parseInline("\\*not em\\*"), [{ type: "text", text: "*not em*" }]);
});

test("headings, nested lists, tables, code, quotes, rules", () => {
  const md = [
    "## Plan",
    "",
    "1. First step",
    "2. Second step",
    "   - detail a",
    "   - detail b",
    "",
    "| Feature | Winners | Others |",
    "|:--|--:|:-:|",
    "| price shown | 2/5 | 3/9 |",
    "",
    "```",
    "<b>not html</b>",
    "```",
    "> quoted **line**",
    "",
    "---",
    "Line one",
    "line two",
  ].join("\n");
  const blocks = parseMarkdown(md);
  assert.deepEqual(blocks.map((b) => b.type), ["heading", "list", "table", "code", "quote", "hr", "paragraph"]);
  const list = blocks[1] as Extract<MdBlock, { type: "list" }>;
  assert.equal(list.ordered, true);
  assert.equal(list.items.length, 2);
  assert.deepEqual(list.items[1]!.map((b) => b.type), ["paragraph", "list"]);
  const table = blocks[2] as Extract<MdBlock, { type: "table" }>;
  assert.deepEqual(table.align, ["left", "right", "center"]);
  assert.equal(textOf(table.rows[0]![1]!), "2/5");
  assert.equal((blocks[3] as { text: string }).text, "<b>not html</b>");
  const para = blocks[6] as Extract<MdBlock, { type: "paragraph" }>;
  assert.deepEqual(para.children.map((n) => n.type), ["text", "br", "text"]);
});

test("pathological input stays bounded", () => {
  const nested = "> ".repeat(50) + "deep";
  assert.ok(parseMarkdown(nested).length >= 1);
  const stars = "*".repeat(5_000);
  assert.ok(parseInline(stars).length >= 1);
  assert.ok(parseMarkdown("x".repeat(100_000)).length === 1);
});
