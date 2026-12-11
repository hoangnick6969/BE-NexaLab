import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { z } from "zod";
import type { PromptLintFinding } from "./prompt-lint";

/** TAI-08 P2 Q&A threads contract (implementation-contract.md "P2 — Q&A threads", data contract limits). */
export const MAX_THREADS_PER_TEACHER = 100;
export const MAX_MESSAGES_PER_THREAD = 200;
export const THREAD_TITLE_MAX = 120;
/** A thread created without a title gets this one, replaced by the first question (truncated to 60 chars). */
export const DEFAULT_THREAD_TITLE = "Cuộc hỏi đáp mới";
export const AUTO_TITLE_LENGTH = 60;
export const QUESTION_MAX = 2000;
export const PROMPT_DRAFT_MAX = 1000;
export const PREVIEW_LENGTH = 120;
export const MESSAGE_STATUSES = ["PENDING", "RUNNING", "SUCCEEDED", "FAILED", "CANCELLED"] as const;
export type PromptMessageStatus = (typeof MESSAGE_STATUSES)[number];

const id = z.string().trim().min(1).max(64);
const title = z.string().trim().min(1).max(THREAD_TITLE_MAX);

export const createThreadBody = z.object({ classId: id, lessonId: id, promptId: id.optional(), title: title.optional() }).strict();
export const renameThreadBody = z.object({ title }).strict();
export const listThreadsQuery = z.object({ promptId: id.optional() });
/** promptDraft is optional and may be empty ("Đính kèm prompt hiện tại" unchecked). Neither text is trimmed away inside. */
export const askBody = z
  .object({
    question: z.string().trim().min(1).max(QUESTION_MAX),
    promptDraft: z.string().max(PROMPT_DRAFT_MAX).default(""),
    /** TAI-05: the estimate the teacher confirmed. Required while AI_CREDITS_ENABLED=true, ignored otherwise. */
    confirmedCredits: z.number().int().min(0).max(100_000).optional(),
  })
  .strict();

/** First question -> thread title (whitespace collapsed, at most 60 characters). */
export const autoTitle = (question: string) => question.replace(/\s+/g, " ").trim().slice(0, AUTO_TITLE_LENGTH).trim() || DEFAULT_THREAD_TITLE;

// ---------- views ----------

type ThreadRow = { id: string; title: string; promptId: string | null; classId: string; lessonId: string; createdAt: Date; updatedAt: Date };
type MessageRow = {
  id: string; threadId: string; role: string; body: string; suggestedPrompt: string | null; aiJobId: string | null; status: string | null; createdAt: Date;
};

/** PromptThread view (create, rename and the head of GET /me/prompt-threads/:id). */
export function toThreadView(row: ThreadRow) {
  return {
    id: row.id,
    title: row.title,
    promptId: row.promptId,
    classId: row.classId,
    lessonId: row.lessonId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Thread list entry: the contract fields plus `lastMessagePreview` (first 120 chars of the newest non-empty message). */
export function toThreadSummary(row: ThreadRow, lastMessage: string | null) {
  return {
    id: row.id,
    title: row.title,
    promptId: row.promptId,
    classId: row.classId,
    lessonId: row.lessonId,
    updatedAt: row.updatedAt.toISOString(),
    lastMessagePreview: lastMessage === null ? null : lastMessage.replace(/\s+/g, " ").trim().slice(0, PREVIEW_LENGTH),
  };
}

/**
 * PromptMessage view. TEACHER: body = question, everything AI-only is null. AI: body = answer ("" until SUCCEEDED),
 * suggestedPrompt, status mirrored from the job, and the job's failureCode when it FAILED (the client maps it to text).
 */
export function toMessageView(row: MessageRow, failureCode: string | null = null) {
  return {
    id: row.id,
    threadId: row.threadId,
    role: row.role as "TEACHER" | "AI",
    body: row.body,
    suggestedPrompt: row.suggestedPrompt,
    status: (row.status ?? null) as PromptMessageStatus | null,
    aiJobId: row.aiJobId,
    failureCode: row.role === "AI" && row.status === "FAILED" ? failureCode : null,
    createdAt: row.createdAt.toISOString(),
  };
}

// ---------- errors ----------

export const threadNotFound = () => new NotFoundException({ code: "THREAD_NOT_FOUND", message: "Không tìm thấy cuộc hỏi đáp" });
export const messageNotFound = () => new NotFoundException({ code: "NOT_FOUND", message: "Không tìm thấy câu trả lời" });
export const threadLimitReached = () =>
  new ConflictException({ code: "THREAD_LIMIT_REACHED", message: `Tối đa ${MAX_THREADS_PER_TEACHER} cuộc hỏi đáp. Hãy xoá bớt cuộc cũ.`, details: { limit: MAX_THREADS_PER_TEACHER } });
export const threadFull = () =>
  new ConflictException({ code: "THREAD_FULL", message: `Cuộc hỏi đáp đã đủ ${MAX_MESSAGES_PER_THREAD} tin nhắn. Hãy mở cuộc mới.`, details: { limit: MAX_MESSAGES_PER_THREAD } });
/** First PL-01/PL-02/PL-08 match in a Q&A field: field, rule and range only, never the matched text. */
export const qaContainsPersonalData = (field: "question" | "promptDraft", match: PromptLintFinding) =>
  new BadRequestException({
    code: "PROMPT_CONTAINS_PERSONAL_DATA",
    message:
      match.code === "PL-08"
        ? "Nội dung có tên hoặc tên đăng nhập của học sinh trong lớp. Hãy xoá trước khi gửi."
        : "Nội dung có thông tin cá nhân (email hoặc số điện thoại). Hãy xoá trước khi gửi.",
    details: { field, rule: match.code, start: match.start, end: match.end },
  });
