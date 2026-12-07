import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { z } from "zod";
import { assessmentDraftObject } from "./assessment-blueprint";
import { MAX_CARDS_PER_JOB } from "./ai-job-contract";
import { MAX_PROPOSALS_PER_JOB } from "./lab-challenge-contract";
import { MAX_RESOLVED_LENGTH, TEACHER_PROMPT_PURPOSES, type TeacherPromptPurpose } from "./prompt-variables";
import type { PromptLintFinding } from "./prompt-lint";

/** TAI-08 P1 prompt library contract (implementation-contract.md "HTTP contract", "Defaults schema per purpose"). */
export const MAX_ACTIVE_PROMPTS = 200;
/** Versions kept per prompt besides v1 (older ones are pruned and answer 404 PROMPT_VERSION_NOT_FOUND). */
export const KEPT_PROMPT_VERSIONS = 50;
export const PROMPT_TITLE_MAX = 120;
export const PROMPT_BODY_MAX = 1000;
export const BODY_PREVIEW_LENGTH = 160;
export const DUPLICATE_SUFFIX = "bản sao";

/**
 * Uniqueness key of a prompt title (TeacherPrompt.titleKey, unique per owner among non-archived prompts): trimmed, every
 * whitespace run collapsed to one space, Unicode NFC, then lower-cased with the Vietnamese locale. Diacritics are kept, so
 * "BẢN" and "bản" are the same title while "bàn" and "bản" are not. Computed here rather than with SQL lower(), which folds
 * only ASCII on a C-locale database.
 */
export function promptTitleKey(title: string): string {
  return title.normalize("NFC").trim().replace(/\s+/g, " ").toLocaleLowerCase("vi");
}

const purpose = z.enum(TEACHER_PROMPT_PURPOSES);
const title = z.string().trim().min(1).max(PROMPT_TITLE_MAX);
/** Not trimmed: lint offsets are reported against the exact text the teacher typed. */
const body = z.string().max(PROMPT_BODY_MAX).refine((value) => value.trim().length > 0, { message: "Nội dung prompt không được để trống" });
const expectedVersion = z.number().int().min(1);

const targetKind = z.enum(["DECK", "STUDY_QUIZ", "TEST"]);
const difficulty = z.enum(["FOUNDATION", "STANDARD", "ADVANCED"]);
const assessmentShape = assessmentDraftObject.shape;

/**
 * Request-form defaults per purpose: strict, every key optional, same types and ranges as the matching createAiJobBody
 * branch. Cross-field rules (non-DECK itemCount <= 20, matrix sums to 100, two sections) are checked at run time.
 */
export const PROMPT_DEFAULTS: Record<TeacherPromptPurpose, z.ZodTypeAny> = {
  GENERATE_RESOURCE: z
    .object({ targetKind: targetKind.optional(), itemCount: z.number().int().min(1).max(MAX_CARDS_PER_JOB).optional(), difficulty: difficulty.optional() })
    .strict(),
  GENERATE_ASSESSMENT: z
    .object({ assessmentType: assessmentShape.assessmentType.optional(), matrix: assessmentShape.matrix.optional(), sections: assessmentShape.sections.optional() })
    .strict(),
  DRAFT_LAB_CHALLENGE: z.object({ proposalCount: z.number().int().min(1).max(MAX_PROPOSALS_PER_JOB).optional() }).strict(),
};

/** Parses defaults for a purpose with issue paths under `defaults` (400 VALIDATION_FAILED through the ZodError filter). */
export function parsePromptDefaults(forPurpose: TeacherPromptPurpose, value: unknown): Record<string, unknown> {
  return z.object({ defaults: PROMPT_DEFAULTS[forPurpose] }).strict().parse({ defaults: value ?? {} }).defaults;
}

const createBranch = <P extends TeacherPromptPurpose>(p: P) =>
  z.object({ purpose: z.literal(p), title, body, defaults: PROMPT_DEFAULTS[p].default({}) }).strict();
export const createPromptBody = z.discriminatedUnion("purpose", [
  createBranch("GENERATE_RESOURCE"),
  createBranch("GENERATE_ASSESSMENT"),
  createBranch("DRAFT_LAB_CHALLENGE"),
]);

export const updatePromptBody = z
  .object({ expectedVersion, title: title.optional(), body: body.optional(), defaults: z.unknown().optional(), pinned: z.boolean().optional() })
  .strict();

export const restorePromptBody = z.object({ expectedVersion }).strict();

export const listPromptsQuery = z.object({
  purpose: purpose.optional(),
  q: z.string().trim().max(PROMPT_TITLE_MAX).optional(),
  archived: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
});

export const promptRunBody = z.object({ aiJobId: z.string().trim().min(1).max(64) }).strict();

const resolveBase = { classId: z.string().trim().min(1).max(64), lessonId: z.string().trim().min(1).max(64) };
/** Resolve settings: only the keys of the prompt's purpose (any other key is 400 VALIDATION_FAILED). */
export const RESOLVE_BODY: Record<TeacherPromptPurpose, z.ZodTypeAny> = {
  GENERATE_RESOURCE: z
    .object({ ...resolveBase, itemCount: z.number().int().min(1).max(MAX_CARDS_PER_JOB).optional(), difficulty: difficulty.nullable().optional(), targetKind: targetKind.optional() })
    .strict(),
  GENERATE_ASSESSMENT: z.object({ ...resolveBase, assessmentType: assessmentShape.assessmentType.optional(), sections: assessmentShape.sections.optional() }).strict(),
  DRAFT_LAB_CHALLENGE: z.object({ ...resolveBase, proposalCount: z.number().int().min(1).max(MAX_PROPOSALS_PER_JOB).optional() }).strict(),
};

/** Version route parameter: a positive integer, otherwise the version cannot exist. */
export const versionParam = (raw: string) => (/^[1-9]\d{0,8}$/.test(raw) ? Number(raw) : null);

// ---------- views ----------

type PromptRow = {
  id: string; purpose: string; title: string; body: string; defaults: unknown; pinned: boolean; archivedAt: Date | null;
  version: number; lastRunAt: Date | null; createdAt: Date; updatedAt: Date;
};

export function toPromptView(row: PromptRow) {
  return {
    id: row.id,
    purpose: row.purpose as TeacherPromptPurpose,
    title: row.title,
    body: row.body,
    defaults: (row.defaults ?? {}) as Record<string, unknown>,
    pinned: row.pinned,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    version: row.version,
    lastRunAt: row.lastRunAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** PromptSummary: the Prompt without `body`, plus `bodyPreview` (first 160 characters). */
export function toPromptSummary(row: PromptRow) {
  const { body: full, ...rest } = toPromptView(row);
  return { ...rest, bodyPreview: full.length > BODY_PREVIEW_LENGTH ? full.slice(0, BODY_PREVIEW_LENGTH) : full };
}

export function toPromptVersionView(row: { version: number; title: string; body: string; defaults: unknown; createdAt: Date }) {
  return { version: row.version, title: row.title, body: row.body, defaults: (row.defaults ?? {}) as Record<string, unknown>, createdAt: row.createdAt.toISOString() };
}

// ---------- errors ----------

export const promptNotFound = () => new NotFoundException({ code: "PROMPT_NOT_FOUND", message: "Không tìm thấy prompt" });
export const promptVersionNotFound = () => new NotFoundException({ code: "PROMPT_VERSION_NOT_FOUND", message: "Không tìm thấy phiên bản này của prompt" });
export const promptTitleTaken = () => new ConflictException({ code: "PROMPT_TITLE_TAKEN", message: "Bạn đã có prompt khác cùng tên" });
export const promptVersionConflict = (currentVersion?: number) =>
  new ConflictException({
    code: "PROMPT_VERSION_CONFLICT",
    message: "Prompt đã được sửa ở nơi khác",
    ...(currentVersion !== undefined ? { details: { currentVersion } } : {}),
  });
export const promptLimitReached = () =>
  new ConflictException({ code: "PROMPT_LIMIT_REACHED", message: `Tối đa ${MAX_ACTIVE_PROMPTS} prompt chưa lưu trữ`, details: { limit: MAX_ACTIVE_PROMPTS } });
/** First PL-01/PL-02 match: field, rule and range only, never the matched text. */
export const promptContainsPersonalData = (field: string, match: PromptLintFinding) =>
  new BadRequestException({
    code: "PROMPT_CONTAINS_PERSONAL_DATA",
    message: "Prompt có thông tin cá nhân (email hoặc số điện thoại). Hãy xoá trước khi lưu.",
    details: { field, rule: match.code, start: match.start, end: match.end },
  });
export const promptUnknownVariable = (variables: string[]) =>
  new BadRequestException({ code: "PROMPT_UNKNOWN_VARIABLE", message: "Prompt có thông tin tự điền không tồn tại", details: { variables } });
export const promptTooLongResolved = (length: number) =>
  new BadRequestException({
    code: "PROMPT_TOO_LONG_RESOLVED",
    message: `Nội dung sau khi điền dài quá ${MAX_RESOLVED_LENGTH} ký tự`,
    details: { length, max: MAX_RESOLVED_LENGTH },
  });
export const promptRunPurposeMismatch = () =>
  new BadRequestException({ code: "VALIDATION_FAILED", message: "Yêu cầu AI không cùng mục đích với prompt", details: [{ path: "aiJobId", message: "purpose mismatch" }] });

/** Prompt templates summary for GET /ai/prompt-templates: code-owned system prompts, described, never their text. */
export const PROMPT_TEMPLATE_SUMMARIES: Record<TeacherPromptPurpose, { summaryVi: string; summaryEn: string }> = {
  GENERATE_RESOURCE: {
    summaryVi: "Soạn thẻ ghi nhớ, quiz hoặc bài kiểm tra trắc nghiệm từ nội dung bài học đã chọn; mỗi mục được kiểm tra trước khi giáo viên duyệt.",
    summaryEn: "Drafts flashcards, a study quiz or a multiple-choice test from the selected lesson; every item is validated before teacher review.",
  },
  GENERATE_ASSESSMENT: {
    summaryVi: "Soạn đề kiểm tra 15 phút hoặc giữa kỳ theo ma trận Nhận biết / Thông hiểu / Vận dụng; điểm do hệ thống phân bổ.",
    summaryEn: "Drafts a 15-minute or midterm paper following the Recall / Understand / Apply matrix; points are allocated by the server.",
  },
  DRAFT_LAB_CHALLENGE: {
    summaryVi: "Đề xuất thử thách cho phòng lab có sẵn, chỉ trong phạm vi tham số đã được duyệt; không sinh mô phỏng mới.",
    summaryEn: "Proposes challenges for an existing lab within approved parameter ranges; never generates new simulations.",
  },
};
