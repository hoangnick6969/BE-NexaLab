import { createHash } from "node:crypto";
import { stableStringify } from "../../../common/idempotency";
import { HIDDEN_TOKEN } from "./assessment-privacy";
import { buildPassages, selectOutcomes, type LessonSource } from "./input-snapshot";
import { personalDataFindings } from "./prompt-lint";
import { PROMPT_ASSIST_ANSWER_MAX, promptAssistOutputSchema, type PromptAssistSnapshotV1 } from "./prompt-assist-prompt";
import type { TeacherPromptPurpose } from "./prompt-variables";

/**
 * TAI-08 P2 pure rules of a TEACHER_PROMPT_ASSIST job: the request and snapshot written at message creation, the history
 * window, the snapshot guard, the output pipeline (strict parse, answer masking, suggestion drop) and the redaction applied
 * when the teacher deletes a thread or the retention sweep purges it. No database, no provider.
 */
export const HISTORY_TURNS = 6;
export const HISTORY_AI_BODY_MAX = 1500;
/** Replaces deleted teacher text in AiJob.request and AiJob.inputSnapshot; digest, tokens and credit columns are kept. */
export const REDACTED_TEXT = "[deleted]";

export type PromptAssistRequest = {
  purpose: "TEACHER_PROMPT_ASSIST";
  threadId: string;
  lessonId: string;
  /** Always 1: credits settlement reads request.itemCount as requestedCount (credits.service.ts finalize). */
  itemCount: 1;
  question: string;
  promptDraft: string;
  promptPurpose: TeacherPromptPurpose | null;
};

export function buildPromptAssistRequest(input: { threadId: string; lessonId: string; question: string; promptDraft: string; promptPurpose: TeacherPromptPurpose | null }): PromptAssistRequest {
  return { purpose: "TEACHER_PROMPT_ASSIST", threadId: input.threadId, lessonId: input.lessonId, itemCount: 1, question: input.question, promptDraft: input.promptDraft, promptPurpose: input.promptPurpose };
}

type ThreadMessage = { role: string; body: string; suggestedPrompt?: string | null; status?: string | null };

/**
 * History window, oldest first: the last 6 usable turns before the new question. A TEACHER turn is a question that
 * passed PL-01/PL-02/PL-08; an AI turn is a SUCCEEDED answer (already masked) plus its suggestion (already linted),
 * truncated to 1500 characters. Pending, failed and cancelled answers carry no text and are skipped.
 */
export function buildPromptAssistHistory(messages: ThreadMessage[]): PromptAssistSnapshotV1["history"] {
  const usable = messages.filter((m) => (m.role === "TEACHER" ? m.body.length > 0 : m.role === "AI" && m.status === "SUCCEEDED" && m.body.length > 0));
  return usable.slice(-HISTORY_TURNS).map((m) => {
    if (m.role === "TEACHER") return { role: "TEACHER" as const, body: m.body };
    const text = m.suggestedPrompt ? `${m.body}\n\n[Prompt đề xuất]\n${m.suggestedPrompt}` : m.body;
    return { role: "AI" as const, body: text.slice(0, HISTORY_AI_BODY_MAX) };
  });
}

/**
 * Snapshot of one question: lesson passages and outcome statements (same builder and caps as TAI-01), the lesson's
 * subject name, the history window, the question and the attached draft. Nothing about students, rosters, submissions
 * or grades is read or written here.
 */
export function buildPromptAssistSnapshot(
  lesson: LessonSource & { subject: string | null },
  statements: Map<string, string>,
  input: { promptPurpose: TeacherPromptPurpose | null; history: PromptAssistSnapshotV1["history"]; question: string; promptDraft: string },
): { snapshot: PromptAssistSnapshotV1; digest: string } {
  const snapshot: PromptAssistSnapshotV1 = {
    lesson: {
      id: lesson.id,
      title: lesson.title,
      grade: lesson.grade,
      subject: lesson.subject,
      passages: buildPassages(lesson),
      outcomes: selectOutcomes(lesson, null, statements),
    },
    promptPurpose: input.promptPurpose,
    history: input.history,
    question: input.question,
    promptDraft: input.promptDraft,
  };
  return { snapshot, digest: createHash("sha256").update(stableStringify(snapshot)).digest("hex") };
}

/** Last guard before the provider call: PL-01/PL-02 on every history body. A match fails the job INPUT_POLICY_REJECTED. */
export function historyPolicyViolation(snapshot: PromptAssistSnapshotV1): boolean {
  return (snapshot.history ?? []).some((turn) => personalDataFindings(String(turn.body ?? "")).length > 0);
}

/** Shape check of a stored snapshot (a hand-edited or redacted row must not reach the provider). */
export function isPromptAssistSnapshot(value: unknown): value is PromptAssistSnapshotV1 {
  const s = value as PromptAssistSnapshotV1 | null;
  return !!s && typeof s === "object" && !!s.lesson && typeof s.lesson.id === "string" && Array.isArray(s.lesson.passages) && Array.isArray(s.history) && typeof s.question === "string" && typeof s.promptDraft === "string";
}

/** PL-01/PL-02 matches replaced by HIDDEN_TOKEN, right to left so earlier offsets stay valid. */
export function maskPersonalData(text: string): { text: string; masked: number } {
  const findings = personalDataFindings(text);
  let out = text;
  for (const finding of [...findings].sort((a, b) => b.start - a.start)) out = out.slice(0, finding.start) + HIDDEN_TOKEN + out.slice(finding.end);
  return { text: out, masked: findings.length };
}

export type PromptAssistOutput =
  | { ok: true; answer: string; suggestedPrompt: string | null; flags: string[] }
  | { ok: false; code: "OUTPUT_SCHEMA_INVALID" | "OUTPUT_VALIDATION_FAILED" };

/**
 * Output pipeline: text that is not JSON is OUTPUT_SCHEMA_INVALID (retryable, as for the other purposes); JSON that fails
 * the strict `prompt-assist-output@1` schema is OUTPUT_VALIDATION_FAILED. PL-01/PL-02 in the answer are masked with
 * [ĐÃ_ẨN]; a suggestion with PL-01/PL-02 is dropped (null) and the answer is kept.
 */
export function processPromptAssistOutput(text: string): PromptAssistOutput {
  let raw: unknown;
  try {
    raw = JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""));
  } catch {
    return { ok: false, code: "OUTPUT_SCHEMA_INVALID" };
  }
  const parsed = promptAssistOutputSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, code: "OUTPUT_VALIDATION_FAILED" };
  const flags: string[] = [];
  const masked = maskPersonalData(parsed.data.answer);
  if (masked.masked > 0) flags.push("ANSWER_PERSONAL_DATA_MASKED");
  let suggestedPrompt = parsed.data.suggestedPrompt;
  if (suggestedPrompt !== null && personalDataFindings(suggestedPrompt).length > 0) {
    suggestedPrompt = null;
    flags.push("SUGGESTION_DROPPED_PERSONAL_DATA");
  }
  return { ok: true, answer: masked.text.slice(0, PROMPT_ASSIST_ANSWER_MAX), suggestedPrompt, flags };
}

/** request.question / request.promptDraft -> "[deleted]"; every other key is kept. */
export function redactPromptAssistRequest(request: unknown): Record<string, unknown> {
  const out = { ...((request ?? {}) as Record<string, unknown>) };
  if ("question" in out) out.question = REDACTED_TEXT;
  if ("promptDraft" in out) out.promptDraft = REDACTED_TEXT;
  return out;
}

/** inputSnapshot.question / promptDraft / history[].body -> "[deleted]"; lesson data and the history shape are kept. */
export function redactPromptAssistSnapshot(snapshot: unknown): Record<string, unknown> {
  const out = { ...((snapshot ?? {}) as Record<string, unknown>) };
  if ("question" in out) out.question = REDACTED_TEXT;
  if ("promptDraft" in out) out.promptDraft = REDACTED_TEXT;
  if (Array.isArray(out.history)) out.history = (out.history as Array<Record<string, unknown>>).map((turn) => ({ ...turn, body: REDACTED_TEXT }));
  return out;
}

/** True when the job still holds teacher text (so an already redacted row is not written again). */
export function needsRedaction(request: unknown, snapshot: unknown): boolean {
  const r = (request ?? {}) as Record<string, unknown>;
  const s = (snapshot ?? {}) as Record<string, unknown>;
  const history = Array.isArray(s.history) ? (s.history as Array<Record<string, unknown>>) : [];
  return [r.question, r.promptDraft, s.question, s.promptDraft, ...history.map((turn) => turn.body)].some((value) => typeof value === "string" && value !== REDACTED_TEXT);
}
