import { describe, expect, it } from "vitest";
import { HIDDEN_TOKEN } from "./assessment-privacy";
import {
  buildPromptAssistHistory,
  buildPromptAssistRequest,
  buildPromptAssistSnapshot,
  HISTORY_AI_BODY_MAX,
  historyPolicyViolation,
  maskPersonalData,
  needsRedaction,
  processPromptAssistOutput,
  REDACTED_TEXT,
  redactPromptAssistRequest,
  redactPromptAssistSnapshot,
} from "./prompt-assist";
import type { LessonSource } from "./input-snapshot";

const lesson: LessonSource & { subject: string | null } = {
  id: "lesson-ohm", title: "Định luật Ohm", grade: 8, domain: "ENERGY", topic: "Dòng điện", learningObjective: "Vận dụng định luật Ohm",
  content: "<p>I = U/R</p><p>Đơn vị ampe</p>", outcomeCodes: ["KHTN8.E1", "KHTN8.X"], readingSteps: [{ position: 1, html: "<p>Đọc thêm</p>" }], subject: "Khoa học tự nhiên",
};
const statements = new Map([["KHTN8.E1", "Vận dụng định luật Ohm"]]);

describe("buildPromptAssistRequest", () => {
  it("always stores itemCount 1 (credits settlement reads it as requestedCount)", () => {
    expect(buildPromptAssistRequest({ threadId: "t", lessonId: "l", question: "q", promptDraft: "", promptPurpose: null })).toEqual({
      purpose: "TEACHER_PROMPT_ASSIST", threadId: "t", lessonId: "l", itemCount: 1, question: "q", promptDraft: "", promptPurpose: null,
    });
  });
});

describe("buildPromptAssistHistory", () => {
  it("keeps the last 6 usable turns, skips answers without text and truncates AI bodies to 1500 characters", () => {
    const messages = [
      { role: "TEACHER", body: "q1" }, { role: "AI", body: "a1", status: "SUCCEEDED", suggestedPrompt: null },
      { role: "TEACHER", body: "q2" }, { role: "AI", body: "", status: "FAILED" },
      { role: "TEACHER", body: "q3" }, { role: "AI", body: "", status: "CANCELLED" },
      { role: "TEACHER", body: "q4" }, { role: "AI", body: "x".repeat(2000), status: "SUCCEEDED", suggestedPrompt: "s" },
      { role: "TEACHER", body: "q5" }, { role: "AI", body: "a5", status: "SUCCEEDED", suggestedPrompt: "Tạo 5 câu" },
      { role: "TEACHER", body: "q6" }, { role: "AI", body: "", status: "PENDING" },
    ];
    const history = buildPromptAssistHistory(messages);
    expect(history.map((t) => t.body.slice(0, 2))).toEqual(["q3", "q4", "xx", "q5", "a5", "q6"]);
    expect(history[2].body).toHaveLength(HISTORY_AI_BODY_MAX);
    expect(history[4]).toEqual({ role: "AI", body: "a5\n\n[Prompt đề xuất]\nTạo 5 câu" });
    expect(history.every((t) => Object.keys(t).sort().join() === "body,role")).toBe(true);
  });
});

describe("buildPromptAssistSnapshot", () => {
  it("has exactly the contract keys: lesson passages and outcomes, purpose, history, question, draft; nothing about students", () => {
    const { snapshot, digest } = buildPromptAssistSnapshot(lesson, statements, { promptPurpose: "GENERATE_RESOURCE", history: [], question: "Làm sao khó hơn?", promptDraft: "Tạo {so_muc} câu" });
    expect(Object.keys(snapshot).sort()).toEqual(["history", "lesson", "promptDraft", "promptPurpose", "question"]);
    expect(Object.keys(snapshot.lesson).sort()).toEqual(["grade", "id", "outcomes", "passages", "subject", "title"]);
    expect(snapshot.lesson.passages.map((p) => p.text)).toEqual(["Vận dụng định luật Ohm", "I = U/R\nĐơn vị ampe", "Đọc thêm"]);
    expect(snapshot.lesson.outcomes).toEqual([{ code: "KHTN8.E1", statement: "Vận dụng định luật Ohm" }]);
    expect(JSON.stringify(snapshot)).not.toMatch(/student|roster|enrol|submission|score|username|email/i);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(buildPromptAssistSnapshot(lesson, statements, { promptPurpose: "GENERATE_RESOURCE", history: [], question: "Làm sao khó hơn?", promptDraft: "Tạo {so_muc} câu" }).digest).toBe(digest);
  });
});

describe("snapshot guard and output pipeline", () => {
  it("flags PL-01/PL-02 in any history body", () => {
    const base = buildPromptAssistSnapshot(lesson, statements, { promptPurpose: null, history: [{ role: "AI", body: "ok" }], question: "q", promptDraft: "" }).snapshot;
    expect(historyPolicyViolation(base)).toBe(false);
    expect(historyPolicyViolation({ ...base, history: [{ role: "AI", body: "gọi 0912 345 678" }] })).toBe(true);
    expect(historyPolicyViolation({ ...base, history: [{ role: "TEACHER", body: "gửi a.b@truong.edu.vn" }] })).toBe(true);
  });

  it("masks personal data in the answer and keeps formulas", () => {
    expect(maskPersonalData("Gọi 0912 345 678 hoặc thay@truong.vn; I = U/R, 0,5 A")).toEqual({ text: `Gọi ${HIDDEN_TOKEN} hoặc ${HIDDEN_TOKEN}; I = U/R, 0,5 A`, masked: 2 });
  });

  it("parses strictly: non-JSON is OUTPUT_SCHEMA_INVALID, a schema miss is OUTPUT_VALIDATION_FAILED", () => {
    expect(processPromptAssistOutput("not json")).toEqual({ ok: false, code: "OUTPUT_SCHEMA_INVALID" });
    expect(processPromptAssistOutput('{"answer":""}')).toEqual({ ok: false, code: "OUTPUT_VALIDATION_FAILED" });
    expect(processPromptAssistOutput('{"answer":"","suggestedPrompt":null}')).toEqual({ ok: false, code: "OUTPUT_VALIDATION_FAILED" });
    expect(processPromptAssistOutput('```json\n{"answer":"Được","suggestedPrompt":null}\n```')).toEqual({ ok: true, answer: "Được", suggestedPrompt: null, flags: [] });
  });

  it("drops a suggestion with a phone number or email but keeps the (masked) answer", () => {
    const out = processPromptAssistOutput(JSON.stringify({ answer: "Gọi 0912 345 678 nhé", suggestedPrompt: "Liên hệ 0912 345 678" }));
    expect(out).toEqual({ ok: true, answer: `Gọi ${HIDDEN_TOKEN} nhé`, suggestedPrompt: null, flags: ["ANSWER_PERSONAL_DATA_MASKED", "SUGGESTION_DROPPED_PERSONAL_DATA"] });
    expect(processPromptAssistOutput(JSON.stringify({ answer: "ok", suggestedPrompt: "Tạo {so_muc} câu về {bai_hoc}" }))).toMatchObject({ ok: true, suggestedPrompt: "Tạo {so_muc} câu về {bai_hoc}", flags: [] });
  });
});

describe("redaction", () => {
  it("replaces question, draft and every history body, keeps everything else", () => {
    const request = buildPromptAssistRequest({ threadId: "t", lessonId: "l", question: "bí mật", promptDraft: "nháp", promptPurpose: "GENERATE_RESOURCE" });
    const { snapshot } = buildPromptAssistSnapshot(lesson, statements, { promptPurpose: "GENERATE_RESOURCE", history: [{ role: "TEACHER", body: "cũ" }, { role: "AI", body: "đáp" }], question: "bí mật", promptDraft: "nháp" });
    expect(needsRedaction(request, snapshot)).toBe(true);
    const r = redactPromptAssistRequest(request);
    const s = redactPromptAssistSnapshot(snapshot) as any;
    expect(r).toEqual({ ...request, question: REDACTED_TEXT, promptDraft: REDACTED_TEXT });
    expect(s).toEqual({ ...snapshot, question: REDACTED_TEXT, promptDraft: REDACTED_TEXT, history: [{ role: "TEACHER", body: REDACTED_TEXT }, { role: "AI", body: REDACTED_TEXT }] });
    expect(JSON.stringify([r, s])).not.toMatch(/bí mật|nháp|cũ|đáp/);
    expect(needsRedaction(r, s)).toBe(false);
  });
});
