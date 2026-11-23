import { test } from "node:test";
import assert from "node:assert/strict";
import { deflateRawSync } from "node:zlib";
import {
  MAX_SKILL_CHARS,
  SkillError,
  formatSkillsForPrompt,
  parseSkillMarkdown,
  parseSkillUpload,
  type BotSkill,
} from "./skills";

/** A minimal zip writer (no CRCs — the reader never checks them), deflating unless told to store. */
function zip(files: Record<string, string>, { store = false } = {}): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [path, text] of Object.entries(files)) {
    const name = Buffer.from(path, "utf8");
    const raw = Buffer.from(text, "utf8");
    const data = store ? raw : deflateRawSync(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(store ? 0 : 8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(store ? 0 : 8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, data);
    centrals.push(central, name);
    offset += 30 + name.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const SKILL_MD = [
  "---",
  "name: sales-closer",
  "description: >",
  "  Use when the customer hesitates",
  "  or says it is too expensive.",
  "license: MIT",
  "---",
  "",
  "# Closing",
  "",
  "Acknowledge the doubt, then answer it with one fact. See objections.md.",
].join("\n");

function skill(overrides: Partial<BotSkill>): BotSkill {
  return { id: "1", name: "Sales", description: "", body: "Be warm.", enabled: true, updatedAt: "", ...overrides };
}

test("SKILL.md frontmatter gives the name and the folded description, and is stripped from the body", () => {
  const draft = parseSkillMarkdown(SKILL_MD, "fallback");
  assert.equal(draft.name, "sales-closer");
  assert.equal(draft.description, "Use when the customer hesitates or says it is too expensive.");
  assert.ok(draft.body.startsWith("# Closing"));
  assert.ok(!draft.body.includes("license"));
});

test("plain markdown is named by its first heading, then by the fallback", () => {
  assert.equal(parseSkillMarkdown("intro\n\n## გაყიდვები\n\ntext", "file").name, "გაყიდვები");
  assert.equal(parseSkillMarkdown("just text", "file").name, "file");
  assert.equal(parseSkillMarkdown("﻿---\r\nname: 'quoted'\r\n---\r\nbody", "x").name, "quoted");
});

test("a .md upload is read as a skill; SKILL.md without a name falls back to 'Skill'", () => {
  const draft = parseSkillUpload("SKILL.md", Buffer.from("Always greet by name."));
  assert.equal(draft.name, "Skill");
  assert.equal(draft.body, "Always greet by name.");
  assert.deepEqual(draft.notes, []);
});

test("a skill zip as Claude exports it: SKILL.md in a folder, references appended, scripts ignored", () => {
  const bytes = zip({
    "sales-closer/SKILL.md": SKILL_MD,
    "sales-closer/objections.md": "Too expensive: mention cash on delivery.",
    "sales-closer/scripts/score.py": "print(1)",
    "__MACOSX/sales-closer/._SKILL.md": "junk",
  });
  const draft = parseSkillUpload("sales-closer.zip", bytes);
  assert.equal(draft.name, "sales-closer");
  assert.ok(draft.body.includes("## Reference file: objections.md\n\nToo expensive: mention cash on delivery."));
  assert.ok(!draft.body.includes("print(1)"));
  assert.deepEqual(draft.notes, ["Ignored 1 other file (scripts, images…) — the bot can only follow written instructions."]);
});

test("stored (uncompressed) zip entries and a .skill extension both work", () => {
  const draft = parseSkillUpload("closer.skill", zip({ "SKILL.md": "Keep it short." }, { store: true }));
  assert.equal(draft.name, "closer");
  assert.equal(draft.body, "Keep it short.");
});

test("a reference that would push the skill over the cap is left out with a note", () => {
  const bytes = zip({ "s/SKILL.md": "Main rules.", "s/huge.md": "x".repeat(MAX_SKILL_CHARS) });
  const draft = parseSkillUpload("s.zip", bytes);
  assert.equal(draft.body, "Main rules.");
  assert.match(draft.notes[0], /^Left out huge\.md/);
});

test("uploads that are not skills are refused with a readable reason", () => {
  assert.throws(() => parseSkillUpload("photo.png", Buffer.from("x")), SkillError);
  assert.throws(() => parseSkillUpload("bad.zip", Buffer.from("not a zip")), /isn't a readable \.zip/);
  assert.throws(() => parseSkillUpload("empty.zip", zip({ "a.py": "x" })), /No SKILL\.md/);
  assert.throws(() => parseSkillUpload("bin.md", Buffer.from([0x61, 0x00, 0x62])), /isn't a text file/);
});

test("the prompt section is absent without enabled skills, so the prompt is unchanged", () => {
  assert.equal(formatSkillsForPrompt([]), null);
  assert.equal(formatSkillsForPrompt([skill({ enabled: false })]), null);
});

test("the prompt section lists enabled skills under the precedence rule", () => {
  const text = formatSkillsForPrompt([
    skill({ name: "Sales", description: "the customer hesitates", body: "Answer the doubt." }),
    skill({ id: "2", name: "Off", body: "never shown", enabled: false }),
    skill({ id: "3", name: "Tone", body: "Use თქვენ." }),
  ]);
  assert.ok(text);
  assert.ok(text.startsWith("SKILLS:"));
  assert.match(text, /that rule wins/);
  assert.ok(text.includes("=== Skill: Sales ===\nUse when: the customer hesitates\nAnswer the doubt."));
  assert.ok(text.includes("=== Skill: Tone ===\nUse თქვენ."));
  assert.ok(!text.includes("never shown"));
});
