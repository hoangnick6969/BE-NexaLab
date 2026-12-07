/**
 * TAI-08 (TAI8-T1) prompt variables, pure and dependency-free. The FE keeps a copy with the same signatures
 * (FE `src/features/ai-workspace/prompt-variables.ts`): the preview the teacher sees is exactly what is sent.
 *
 * Syntax: `{name}` is a variable; `{{` and `}}` produce literal braces. Any `{…}` whose name is not in the allowlist is
 * an unknown variable (PL-06, `PROMPT_UNKNOWN_VARIABLE` on the server) and stays in the text as typed. A known variable
 * with no value for the current settings resolves to "" and is reported in `empty` (PL-09 warning, never an error).
 * No variable can read student, roster, grade or submission data.
 */
export const PROMPT_VARIABLES = ["bai_hoc", "khoi", "mon", "so_muc", "muc_do", "loai"] as const;
export type PromptVariable = (typeof PROMPT_VARIABLES)[number];

export const TEACHER_PROMPT_PURPOSES = ["GENERATE_RESOURCE", "GENERATE_ASSESSMENT", "DRAFT_LAB_CHALLENGE"] as const;
export type TeacherPromptPurpose = (typeof TEACHER_PROMPT_PURPOSES)[number];

/** Same limit as `instruction` in the create body: a resolved text longer than this cannot run (PL-07). */
export const MAX_RESOLVED_LENGTH = 1000;

export type PromptResolveContext = {
  lessonTitle?: string;
  grade?: number;
  subject?: string;
  itemCount?: number;
  difficulty?: "FOUNDATION" | "STANDARD" | "ADVANCED" | null;
  targetKind?: "DECK" | "STUDY_QUIZ" | "TEST";
  assessmentType?: "REGULAR_15M" | "MIDTERM_45M";
  sections?: { mcqCount: number; writtenCount: number; lab: unknown | null };
  proposalCount?: number;
};

export type PromptResolution = { text: string; unknown: string[]; empty: string[] };

export type PromptSegment =
  | { kind: "text"; value: string; start: number; end: number }
  | { kind: "variable"; name: string; start: number; end: number };

export const DIFFICULTY_LABEL = { FOUNDATION: "Cơ bản", STANDARD: "Vừa", ADVANCED: "Nâng cao" } as const;
export const TARGET_KIND_LABEL = { DECK: "Thẻ ghi nhớ", STUDY_QUIZ: "Quiz", TEST: "Bài kiểm tra" } as const;
export const ASSESSMENT_TYPE_LABEL = { REGULAR_15M: "Kiểm tra 15 phút", MIDTERM_45M: "Kiểm tra giữa kỳ" } as const;
export const LAB_CHALLENGE_LABEL = "Thử thách lab";

const ALLOWED = new Set<string>(PROMPT_VARIABLES);
/** `{` + 1..64 characters without braces or line breaks + `}`, read at one position (sticky). */
const VARIABLE_AT = /\{([^{}\r\n]{1,64})\}/y;

export const isPromptVariable = (name: string): name is PromptVariable => ALLOWED.has(name);

/**
 * Splits a template into literal text and variable references. Offsets are UTF-16 indexes into `body`; an escaped
 * brace (`{{` / `}}`) is one literal brace whose range covers both characters.
 */
export function scanPrompt(body: string): PromptSegment[] {
  const out: PromptSegment[] = [];
  let text = "";
  let textStart = 0;
  const flush = (end: number) => {
    if (text) out.push({ kind: "text", value: text, start: textStart, end });
    text = "";
  };
  let i = 0;
  while (i < body.length) {
    const ch = body[i];
    if ((ch === "{" || ch === "}") && body[i + 1] === ch) {
      if (!text) textStart = i;
      text += ch;
      i += 2;
      continue;
    }
    if (ch === "{") {
      VARIABLE_AT.lastIndex = i;
      const match = VARIABLE_AT.exec(body);
      if (match) {
        flush(i);
        out.push({ kind: "variable", name: match[1], start: i, end: i + match[0].length });
        i += match[0].length;
        textStart = i;
        continue;
      }
    }
    if (!text) textStart = i;
    text += ch;
    i += 1;
  }
  flush(body.length);
  return out;
}

const sectionSlots = (sections: NonNullable<PromptResolveContext["sections"]>) =>
  sections.mcqCount + sections.writtenCount + (sections.lab ? 1 : 0);

const numberText = (value: number | undefined | null) => (typeof value === "number" && Number.isFinite(value) ? String(value) : "");

/** Value of one allowlisted variable for a purpose and settings; "" when the settings give it no value. */
export function variableValue(name: PromptVariable, purpose: TeacherPromptPurpose, ctx: PromptResolveContext): string {
  switch (name) {
    case "bai_hoc":
      return ctx.lessonTitle?.trim() ?? "";
    case "khoi":
      return numberText(ctx.grade);
    case "mon":
      return ctx.subject?.trim() ?? "";
    case "so_muc":
      if (purpose === "GENERATE_RESOURCE") return numberText(ctx.itemCount);
      if (purpose === "GENERATE_ASSESSMENT") return ctx.sections ? String(sectionSlots(ctx.sections)) : "";
      return numberText(ctx.proposalCount);
    case "muc_do":
      return purpose === "GENERATE_RESOURCE" && ctx.difficulty ? DIFFICULTY_LABEL[ctx.difficulty] ?? "" : "";
    case "loai":
      if (purpose === "GENERATE_RESOURCE") return ctx.targetKind ? TARGET_KIND_LABEL[ctx.targetKind] ?? "" : "";
      if (purpose === "GENERATE_ASSESSMENT") return ctx.assessmentType ? ASSESSMENT_TYPE_LABEL[ctx.assessmentType] ?? "" : "";
      return LAB_CHALLENGE_LABEL;
  }
}

/**
 * Resolves a template for a purpose. `text` is trimmed, as the create body trims `instruction`, so the preview equals
 * the stored `request.instruction`. `unknown` and `empty` list each variable name once, in order of first use.
 */
export function resolvePrompt(body: string, purpose: TeacherPromptPurpose, ctx: PromptResolveContext): PromptResolution {
  const unknown: string[] = [];
  const empty: string[] = [];
  let text = "";
  for (const segment of scanPrompt(body)) {
    if (segment.kind === "text") {
      text += segment.value;
      continue;
    }
    if (!isPromptVariable(segment.name)) {
      if (!unknown.includes(segment.name)) unknown.push(segment.name);
      text += body.slice(segment.start, segment.end);
      continue;
    }
    const value = variableValue(segment.name, purpose, ctx);
    if (!value && !empty.includes(segment.name)) empty.push(segment.name);
    text += value;
  }
  return { text: text.trim(), unknown, empty };
}
