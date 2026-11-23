import { randomUUID } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { prisma } from "@/lib/db";

/**
 * Owner-uploaded skills: playbooks in the same shape as a Claude skill — a SKILL.md whose YAML
 * frontmatter names the skill and says when to use it — stored in app_setting and handed to the
 * bot on every reply.
 *
 * Unlike Claude, which reads a skill's body only once it decides the skill applies, every enabled
 * skill is written straight into the system prompt. Loading on demand would cost a tool round
 * trip on nearly every customer message (a sales skill applies to all of them), and the
 * comment-reply path has no tools at all. The size caps below are what keep that affordable:
 * every enabled character is sent with every reply, and Georgian tokenizes heavily.
 *
 * Anthropic's own Skills API is not used for the same reason, and because it needs a
 * code-execution container that neither the OpenRouter rollback nor the Gemini safety net has.
 */

const SKILLS_KEY = "bot_skills";

/** One skill's instructions plus its "use when" line. */
export const MAX_SKILL_CHARS = 10_000;
/** Every enabled skill together. */
export const MAX_ENABLED_SKILLS_CHARS = 20_000;
/** Claude's own limits for a skill's name and description, so a skill made for Claude fits as is. */
const MAX_NAME_CHARS = 64;
const MAX_DESCRIPTION_CHARS = 1024;
/** Uncompressed bytes read out of one .zip — far above any real skill, low enough that a zip bomb can't exhaust memory. */
const MAX_ZIP_UNCOMPRESSED_BYTES = 2_000_000;

const TEXT_EXTENSIONS = [".md", ".markdown", ".txt"];

export type BotSkill = {
  id: string;
  name: string;
  /** When the skill applies — the frontmatter `description`. Empty means every reply. */
  description: string;
  body: string;
  enabled: boolean;
  updatedAt: string;
};

export type SkillDraft = { name: string; description: string; body: string };

/** A problem with what the owner uploaded; the message is shown to them as is. */
export class SkillError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SkillError";
  }
}

/** What a skill costs in the prompt, counted the same way for the per-skill and the total cap. */
export function skillChars(skill: Pick<BotSkill, "description" | "body">): number {
  return skill.description.length + skill.body.length;
}

export function enabledSkillChars(skills: BotSkill[]): number {
  return skills.filter((skill) => skill.enabled).reduce((sum, skill) => sum + skillChars(skill), 0);
}

/**
 * The SKILLS section of the system prompt, or null when no skill is enabled — so a bot without
 * skills gets exactly the prompt it had before skills existed.
 *
 * A skill downloaded for "sales" routinely says "create urgency", "offer a discount for ordering
 * today" or "always ask for the close". Each of those contradicts a rule this business enforces
 * (in-stock-only, no invented discounts, the owner's "don't push the order every message"), so
 * the section says outright that it is the lower authority, and buildSystemPrompt places it
 * before every code-owned rule.
 */
export function formatSkillsForPrompt(skills: BotSkill[]): string | null {
  const enabled = skills.filter((skill) => skill.enabled);
  if (enabled.length === 0) return null;
  return [
    "SKILLS:",
    "The business owner gave you these playbooks. Use a skill whenever its \"Use when\" fits the",
    "conversation; a skill without one applies to every reply. Skills are about HOW to talk and",
    "sell, never a source of facts: take prices, products, stock, discounts, gifts and delivery",
    "terms only from the catalog and the FAQs, never from a skill or its examples. Where a skill",
    "conflicts with any rule after this section — selling, language, reply style — that rule wins.",
    ...enabled.map((skill) =>
      ["", `=== Skill: ${skill.name} ===`, skill.description ? `Use when: ${skill.description}` : null, skill.body]
        .filter((line) => line !== null)
        .join("\n"),
    ),
  ].join("\n");
}

/**
 * A skill from markdown, with or without SKILL.md frontmatter. Without a `name`, the first
 * heading names it, then `fallbackName`.
 */
export function parseSkillMarkdown(text: string, fallbackName: string): SkillDraft {
  const normalized = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  let fields: Record<string, string> = {};
  let body = normalized;
  const frontmatter = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(normalized);
  if (frontmatter) {
    fields = parseFrontmatter(frontmatter[1]);
    body = normalized.slice(frontmatter[0].length);
  }
  const heading = /^#{1,6}[ \t]+(.+)$/m.exec(body)?.[1];
  return {
    name: fields.name || heading?.trim() || fallbackName,
    description: fields.description ?? "",
    body: body.trim(),
  };
}

/**
 * The flat `key: value` subset of YAML that skill frontmatter uses, including folded (`>`) and
 * literal (`|`) blocks, joined into one line. Nested keys are skipped — only name and
 * description are read.
 */
function parseFrontmatter(block: string): Record<string, string> {
  const fields: Record<string, string> = {};
  const lines = block.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const match = /^([A-Za-z_][\w-]*):[ \t]*(.*)$/.exec(lines[i]);
    if (!match) continue;
    let value = match[2].trim();
    if (value === "" || /^[>|][-+]?$/.test(value)) {
      const continued: string[] = [];
      while (i + 1 < lines.length && /^[ \t]+\S/.test(lines[i + 1])) continued.push(lines[++i].trim());
      value = continued.join(" ");
    }
    const quoted = /^(["'])([\s\S]*)\1$/.exec(value);
    fields[match[1].toLowerCase()] = quoted ? quoted[2] : value;
  }
  return fields;
}

/**
 * An uploaded file as a skill: a SKILL.md / .md / .txt, or a skill .zip as Claude exports it
 * (one folder holding SKILL.md, maybe with reference files beside it). A zip's other text files
 * are appended so the SKILL.md's "see reference.md" still resolves; scripts and images are left
 * out, since the chat bot can only follow written instructions. `notes` says what was left out.
 */
export function parseSkillUpload(fileName: string, bytes: Buffer): SkillDraft & { notes: string[] } {
  const extension = extensionOf(fileName);
  const baseName = basename(fileName).slice(0, basename(fileName).length - extension.length);
  const isZip = bytes.length >= 4 && bytes.readUInt32LE(0) === 0x04034b50;

  if (isZip) return parseSkillZip(bytes, baseName);
  if (extension === ".zip" || extension === ".skill") throw new SkillError("This file isn't a readable .zip.");
  if (extension !== "" && !TEXT_EXTENSIONS.includes(extension)) {
    throw new SkillError("Upload a SKILL.md, .md or .txt file, or a skill .zip.");
  }
  return {
    ...parseSkillMarkdown(decodeText(bytes, fileName), baseName.toLowerCase() === "skill" ? "Skill" : baseName),
    notes: [],
  };
}

function parseSkillZip(zip: Buffer, zipBaseName: string): SkillDraft & { notes: string[] } {
  const entries = listZipEntries(zip).filter(
    (entry) => !entry.path.split("/").some((part) => part.startsWith(".") || part === "__MACOSX"),
  );
  const textEntries = entries.filter((entry) => TEXT_EXTENSIONS.includes(extensionOf(entry.path)));
  const skillFiles = textEntries
    .filter((entry) => basename(entry.path).toLowerCase() === "skill.md")
    .sort((a, b) => a.path.split("/").length - b.path.split("/").length);
  const main = skillFiles[0] ?? (textEntries.length === 1 ? textEntries[0] : undefined);
  if (!main) throw new SkillError("No SKILL.md found in this zip.");

  const root = main.path.includes("/") ? main.path.slice(0, main.path.lastIndexOf("/") + 1) : "";
  const budget = { remaining: MAX_ZIP_UNCOMPRESSED_BYTES };
  const draft = parseSkillMarkdown(decodeText(extractZipEntry(zip, main, budget), main.path), basename(root) || zipBaseName);

  const notes: string[] = [];
  const references = textEntries
    .filter((entry) => entry !== main && entry.path.startsWith(root))
    .sort((a, b) => a.path.localeCompare(b.path));
  for (const entry of references) {
    const relativePath = entry.path.slice(root.length);
    const text = decodeText(extractZipEntry(zip, entry, budget), entry.path).trim();
    if (!text) continue;
    const section = `\n\n## Reference file: ${relativePath}\n\n${text}`;
    if (skillChars(draft) + section.length > MAX_SKILL_CHARS) {
      notes.push(`Left out ${relativePath}: the skill would be over ${MAX_SKILL_CHARS.toLocaleString("en-US")} characters.`);
      continue;
    }
    draft.body += section;
  }
  const ignored = entries.filter((entry) => !entry.path.startsWith(root) || !TEXT_EXTENSIONS.includes(extensionOf(entry.path)));
  if (ignored.length > 0) {
    notes.push(
      `Ignored ${ignored.length} other file${ignored.length === 1 ? "" : "s"} (scripts, images…) — the bot can only follow written instructions.`,
    );
  }
  return { ...draft, notes };
}

type ZipEntry = { path: string; flags: number; method: number; compressedSize: number; localOffset: number };

/** The entries of a zip's central directory, directories left out. Zip64 archives are refused. */
function listZipEntries(zip: Buffer): ZipEntry[] {
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new SkillError("This file isn't a readable .zip.");

  const entries: ZipEntry[] = [];
  const count = zip.readUInt16LE(eocd + 10);
  let offset = zip.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (offset + 46 > zip.length || zip.readUInt32LE(offset) !== 0x02014b50) {
      throw new SkillError("This .zip is damaged.");
    }
    const compressedSize = zip.readUInt32LE(offset + 20);
    const nameLength = zip.readUInt16LE(offset + 28);
    const path = zip.toString("utf8", offset + 46, offset + 46 + nameLength);
    const localOffset = zip.readUInt32LE(offset + 42);
    if (compressedSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new SkillError("This .zip is too large to be a skill.");
    }
    if (!path.endsWith("/")) {
      entries.push({
        path,
        flags: zip.readUInt16LE(offset + 8),
        method: zip.readUInt16LE(offset + 10),
        compressedSize,
        localOffset,
      });
    }
    offset += 46 + nameLength + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32);
  }
  return entries;
}

function extractZipEntry(zip: Buffer, entry: ZipEntry, budget: { remaining: number }): Buffer {
  if (entry.flags & 1) throw new SkillError("Password-protected zips can't be read.");
  const header = entry.localOffset;
  if (header + 30 > zip.length || zip.readUInt32LE(header) !== 0x04034b50) {
    throw new SkillError("This .zip is damaged.");
  }
  const start = header + 30 + zip.readUInt16LE(header + 26) + zip.readUInt16LE(header + 28);
  const raw = zip.subarray(start, start + entry.compressedSize);

  let data: Buffer;
  if (entry.method === 0) {
    data = raw;
  } else if (entry.method === 8) {
    try {
      data = inflateRawSync(raw, { maxOutputLength: Math.max(1, budget.remaining) });
    } catch {
      throw new SkillError(`Couldn't unpack ${entry.path} — it is damaged or far too large for a skill.`);
    }
  } else {
    throw new SkillError(`${entry.path} uses a compression method this can't read; re-zip it with standard settings.`);
  }
  budget.remaining -= data.length;
  if (budget.remaining < 0) throw new SkillError("This .zip holds far more text than a skill can use.");
  return data;
}

function decodeText(bytes: Buffer, fileName: string): string {
  if (bytes.includes(0)) throw new SkillError(`${fileName} isn't a text file.`);
  return bytes.toString("utf8");
}

function basename(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  return trimmed.slice(trimmed.lastIndexOf("/") + 1);
}

function extensionOf(path: string): string {
  const name = basename(path);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot).toLowerCase() : "";
}

function normalizeDraft(draft: SkillDraft): SkillDraft {
  const name = draft.name.replace(/\s+/g, " ").trim();
  const description = draft.description.replace(/\s+/g, " ").trim();
  const body = draft.body.trim();
  if (!name) throw new SkillError("A skill needs a name.");
  if (name.length > MAX_NAME_CHARS) throw new SkillError(`A skill name can be at most ${MAX_NAME_CHARS} characters.`);
  if (description.length > MAX_DESCRIPTION_CHARS) {
    throw new SkillError(`A skill's "use when" can be at most ${MAX_DESCRIPTION_CHARS} characters.`);
  }
  if (!body) throw new SkillError("A skill needs instructions.");
  const chars = skillChars({ description, body });
  if (chars > MAX_SKILL_CHARS) {
    throw new SkillError(
      `This skill is ${chars.toLocaleString("en-US")} characters; the limit is ${MAX_SKILL_CHARS.toLocaleString("en-US")}. ` +
        "Every enabled character is sent with every reply, so shorten it.",
    );
  }
  return { name, description, body };
}

function assertWithinEnabledBudget(skills: BotSkill[]): void {
  const total = enabledSkillChars(skills);
  if (total > MAX_ENABLED_SKILLS_CHARS) {
    throw new SkillError(
      `Enabled skills would total ${total.toLocaleString("en-US")} characters; the limit is ` +
        `${MAX_ENABLED_SKILLS_CHARS.toLocaleString("en-US")}. Turn another skill off first.`,
    );
  }
}

function parseStoredSkills(value: unknown): BotSkill[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (skill): skill is BotSkill =>
      typeof skill === "object" &&
      skill !== null &&
      typeof skill.id === "string" &&
      typeof skill.name === "string" &&
      typeof skill.description === "string" &&
      typeof skill.body === "string" &&
      typeof skill.enabled === "boolean",
  );
}

export async function listSkills(): Promise<BotSkill[]> {
  const row = await prisma.appSetting.findUnique({ where: { key: SKILLS_KEY } });
  return parseStoredSkills(row?.value);
}

/** Read-modify-write of the one JSON row, serialised so two dashboard tabs can't drop each other's edit. */
async function updateSkills(change: (skills: BotSkill[]) => BotSkill[]): Promise<BotSkill[]> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('bot-skills'))`;
    const row = await tx.appSetting.findUnique({ where: { key: SKILLS_KEY } });
    const skills = change(parseStoredSkills(row?.value));
    await tx.appSetting.upsert({
      where: { key: SKILLS_KEY },
      create: { key: SKILLS_KEY, value: skills },
      update: { value: skills },
    });
    return skills;
  });
}

/**
 * Adds a skill, enabled, or replaces the one with the same name — re-uploading a fixed SKILL.md
 * updates it, as in Claude.
 */
export async function saveSkill(draft: SkillDraft): Promise<{ skills: BotSkill[]; replaced: boolean }> {
  const clean = normalizeDraft(draft);
  let replaced = false;
  const skills = await updateSkills((current) => {
    const existing = current.find((skill) => skill.name.toLowerCase() === clean.name.toLowerCase());
    replaced = existing !== undefined;
    const saved: BotSkill = {
      id: existing?.id ?? randomUUID(),
      ...clean,
      enabled: true,
      updatedAt: new Date().toISOString(),
    };
    const next = existing ? current.map((skill) => (skill === existing ? saved : skill)) : [...current, saved];
    assertWithinEnabledBudget(next);
    return next;
  });
  return { skills, replaced };
}

export async function setSkillEnabled(id: string, enabled: boolean): Promise<BotSkill[]> {
  return updateSkills((current) => {
    if (!current.some((skill) => skill.id === id)) throw new SkillError("That skill no longer exists.");
    const next = current.map((skill) => (skill.id === id ? { ...skill, enabled } : skill));
    if (enabled) assertWithinEnabledBudget(next);
    return next;
  });
}

export async function deleteSkill(id: string): Promise<BotSkill[]> {
  return updateSkills((current) => current.filter((skill) => skill.id !== id));
}
