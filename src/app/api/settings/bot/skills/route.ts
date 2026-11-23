import { NextRequest, NextResponse } from "next/server";
import {
  MAX_ENABLED_SKILLS_CHARS,
  MAX_SKILL_CHARS,
  SkillError,
  deleteSkill,
  enabledSkillChars,
  listSkills,
  parseSkillMarkdown,
  parseSkillUpload,
  saveSkill,
  setSkillEnabled,
  skillChars,
  type BotSkill,
} from "@/lib/bot/skills";

/** A skill is text; a zip far bigger than this is not a skill. */
const MAX_UPLOAD_BYTES = 2_000_000;

function skillsResponse(skills: BotSkill[], extra: Record<string, unknown> = {}) {
  return NextResponse.json({
    skills: skills.map((skill) => ({ ...skill, chars: skillChars(skill) })),
    enabledChars: enabledSkillChars(skills),
    limits: { skillChars: MAX_SKILL_CHARS, enabledChars: MAX_ENABLED_SKILLS_CHARS },
    ...extra,
  });
}

function skillErrorResponse(error: unknown) {
  if (error instanceof SkillError) return NextResponse.json({ error: error.message }, { status: 400 });
  throw error;
}

export async function GET() {
  return skillsResponse(await listSkills());
}

/**
 * Multipart with a `file` (SKILL.md, .md, .txt or a skill .zip), or JSON `{name, description,
 * body}` from the write-a-skill form. Either way a skill with the same name is replaced.
 */
export async function POST(request: NextRequest) {
  try {
    let draft: { name: string; description: string; body: string };
    let notes: string[] = [];
    if ((request.headers.get("content-type") ?? "").startsWith("multipart/form-data")) {
      const form = await request.formData();
      const file = form.get("file");
      if (!(file instanceof File)) return NextResponse.json({ error: "Choose a file to upload." }, { status: 400 });
      if (file.size > MAX_UPLOAD_BYTES) {
        return NextResponse.json({ error: "That file is too large to be a skill." }, { status: 400 });
      }
      ({ notes, ...draft } = parseSkillUpload(file.name, Buffer.from(await file.arrayBuffer())));
    } else {
      const body = await request.json().catch(() => ({}));
      const text = typeof body.body === "string" ? body.body : "";
      // Pasted text may itself be a whole SKILL.md; fields typed into the form win over its frontmatter.
      const parsed = parseSkillMarkdown(text, "");
      draft = {
        name: (typeof body.name === "string" && body.name.trim()) || parsed.name,
        description: (typeof body.description === "string" && body.description.trim()) || parsed.description,
        body: parsed.body,
      };
    }
    const { skills, replaced } = await saveSkill(draft);
    return skillsResponse(skills, { replaced, notes });
  } catch (error) {
    return skillErrorResponse(error);
  }
}

export async function PATCH(request: NextRequest) {
  const body = await request.json().catch(() => ({}));
  if (typeof body.id !== "string" || typeof body.enabled !== "boolean") {
    return NextResponse.json({ error: "id (string) and enabled (boolean) are required." }, { status: 400 });
  }
  try {
    return skillsResponse(await setSkillEnabled(body.id, body.enabled));
  } catch (error) {
    return skillErrorResponse(error);
  }
}

export async function DELETE(request: NextRequest) {
  const id = request.nextUrl.searchParams.get("id");
  if (!id) return NextResponse.json({ error: "id is required." }, { status: 400 });
  return skillsResponse(await deleteSkill(id));
}
