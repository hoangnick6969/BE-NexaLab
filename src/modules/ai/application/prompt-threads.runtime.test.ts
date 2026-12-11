import { beforeEach, describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { parseAiCreditsConfig } from "../../../config/ai-credits";
import { FAKE_PROMPT_ASSIST_SUFFIX, FakeAiProvider } from "../infrastructure/fake-provider";
import { HIDDEN_TOKEN } from "./assessment-privacy";
import { parseAiConfig } from "./ai-config";
import { AiJobRunner, RUNNER_TIMINGS } from "./ai-job-runner";
import { AiJobsService } from "./ai-jobs.service";
import { AiProviderError, type AiGenerateInput, type AiProvider } from "./ai-provider";
import { AiCreditsService } from "./credits.service";
import { makeCreditsStore, type CreditsStore, type Row } from "./credits-test-kit";
import { REDACTED_TEXT } from "./prompt-assist";
import { DEFAULT_THREAD_TITLE } from "./prompt-threads-contract";
import { PromptThreadsService } from "./prompt-threads.service";

/**
 * TAI8-T5 proof without a database: thread routes, the message transaction, the TEACHER_PROMPT_ASSIST runner branch and
 * the "no stuck message" mirroring on claim / retry / success / terminal failure / lease requeue / lease expiry / cancel /
 * watchdog, credits (estimate 1, settle <= 1 and > 0, refunds), quota, privacy, deletion with redaction and retention.
 * Services and runner are the real ones; Prisma is the in-memory credits kit (serialized transactions with rollback).
 * Cascades and SET NULL are database behaviour: scripts/tai08-p2-integration.mjs proves them on an isolated database.
 */
const TEACHER = { sub: "teacher-owner", role: "TEACHER" };
const OUTSIDER = { sub: "teacher-outsider", role: "TEACHER" };
let seq = 0;
const key = () => `tai08-p2-${++seq}-key`;
const req = (user: Row = TEACHER, idempotencyKey: string | null = null) => ({ user, headers: idempotencyKey ? { "idempotency-key": idempotencyKey } : {} });
const codeOf = (p: Promise<unknown>) => p.then(() => null, (e: any) => e.response?.code ?? (e instanceof ZodError ? "ZOD" : String(e)));

let store: CreditsStore;
let provider: FakeAiProvider;
let credits: AiCreditsService;
let threads: PromptThreadsService;
let plain: PromptThreadsService;
let runner: AiJobRunner;
const aiConfig = parseAiConfig({ AI_PROVIDER: "fake", AI_PROVIDER_MIN_INTERVAL_MS: "0" } as any);

beforeEach(async () => {
  process.env.JWT_SECRET ??= "tai08-p2-runtime-only";
  store = makeCreditsStore();
  store.classroom.rows.push({ id: "class-a", teacherId: TEACHER.sub, status: "ACTIVE", name: "8A" }, { id: "class-b", teacherId: OUTSIDER.sub, status: "ACTIVE", name: "8B" });
  store.user.rows.push(
    { id: TEACHER.sub, role: "TEACHER", status: "active", fullName: "Cô Lan" },
    { id: OUTSIDER.sub, role: "TEACHER", status: "active", fullName: "Thầy Nam" },
    { id: "student-1", role: "STUDENT", status: "active", fullName: "Trần Thị Bích", username: "tranbich.8a" },
  );
  store.enrollment.rows.push({ classId: "class-a", studentId: "student-1", status: "approved" });
  store.lessonRows.push(
    { id: "lesson-ohm", title: "Định luật Ohm", grade: 8, domain: "ENERGY", topic: "Dòng điện", learningObjective: "Vận dụng định luật Ohm", content: "<p>I = U/R</p>", outcomeCodes: ["KHTN8.E1"], scope: "SHARED_LIBRARY", status: "published", authorId: "admin" },
    { id: "lesson-private", title: "Bài riêng", grade: 8, domain: null, topic: "x", learningObjective: "x", content: "x", outcomeCodes: [], scope: "TEACHER_PRIVATE", status: "draft", authorId: TEACHER.sub },
  );
  store.curriculumOutcome.rows.push({ id: "KHTN8.E1", code: "KHTN8.E1", statement: "Vận dụng định luật Ohm" });
  provider = new FakeAiProvider();
  credits = new AiCreditsService(store as any, parseAiCreditsConfig({ AI_CREDITS_ENABLED: "true" }));
  await credits.ensureBaselinePricing();
  threads = new PromptThreadsService(store as any, aiConfig, provider, credits);
  plain = new PromptThreadsService(store as any, aiConfig, provider);
  runner = new AiJobRunner(store as any, aiConfig, provider, credits);
});

const job = (id: string) => store.aiJob.rows.find((r: Row) => r.id === id)!;
const message = (id: string) => store.promptMessage.rows.find((r: Row) => r.id === id)!;
const aiMessageOf = (jobId: string) => store.promptMessage.rows.find((r: Row) => r.aiJobId === jobId)!;
const available = (owner = TEACHER.sub) => store.creditAccount.rows.find((a: Row) => a.kind === "TEACHER_AVAILABLE" && a.ownerId === owner)?.balance ?? 0;
const reserved = (owner = TEACHER.sub) => store.creditAccount.rows.find((a: Row) => a.kind === "TEACHER_RESERVED" && a.ownerId === owner)?.balance ?? 0;
const newThread = (service = plain, patch: Row = {}, user = TEACHER) => service.create(req(user), { classId: "class-a", lessonId: "lesson-ohm", ...patch }) as Promise<any>;
const ask = (threadId: string, body: Row = {}, service = plain, k = key(), user = TEACHER) =>
  service.ask(threadId, req(user, k), { question: "Làm sao để câu hỏi khó hơn?", promptDraft: "Tạo {so_muc} câu hỏi về {bai_hoc}", ...body }) as Promise<any>;

describe("threads", () => {
  it("creates, lists, renames and reads a thread; the first question becomes the default title", async () => {
    const thread = await newThread();
    expect(thread).toMatchObject({ title: DEFAULT_THREAD_TITLE, promptId: null, classId: "class-a", lessonId: "lesson-ohm" });
    expect(Object.keys(thread).sort()).toEqual(["classId", "createdAt", "id", "lessonId", "promptId", "title", "updatedAt"]);
    await ask(thread.id, { question: "Làm sao để câu hỏi khó hơn cho học sinh khá giỏi mà vẫn bám sát bài học?" });
    const listed = (await plain.list(req(), {})).threads;
    expect(listed).toEqual([expect.objectContaining({ id: thread.id, title: "Làm sao để câu hỏi khó hơn cho học sinh khá giỏi mà vẫn bám", lastMessagePreview: "Làm sao để câu hỏi khó hơn cho học sinh khá giỏi mà vẫn bám sát bài học?" })]);
    expect(Object.keys(listed[0]).sort()).toEqual(["classId", "id", "lastMessagePreview", "lessonId", "promptId", "title", "updatedAt"]);
    expect((await plain.rename(thread.id, req(), { title: "Ohm nâng cao" })).title).toBe("Ohm nâng cao");
    expect(await codeOf(plain.rename(thread.id, req(), { title: "" }))).toBe("ZOD");
    const view: any = await plain.get(thread.id, req());
    expect(view.messages.map((m: Row) => [m.role, m.status])).toEqual([["TEACHER", null], ["AI", "PENDING"]]);
    expect(Object.keys(view.messages[1]).sort()).toEqual(["aiJobId", "body", "createdAt", "failureCode", "id", "role", "status", "suggestedPrompt", "threadId"]);
  });

  it("maps creation denials: foreign class 403, archived 409, unavailable lesson 400, foreign prompt 404, limit 100", async () => {
    expect(await codeOf(newThread(plain, { classId: "class-b" }))).toBe("CLASS_ACCESS_DENIED");
    store.classroom.rows.push({ id: "class-old", teacherId: TEACHER.sub, status: "ARCHIVED" });
    expect(await codeOf(newThread(plain, { classId: "class-old" }))).toBe("CLASS_ARCHIVED");
    expect(await codeOf(newThread(plain, { lessonId: "lesson-missing" }))).toBe("LESSON_NOT_AVAILABLE");
    store.teacherPrompt.rows.push({ id: "prompt-other", ownerId: OUTSIDER.sub, purpose: "GENERATE_RESOURCE" }, { id: "prompt-own", ownerId: TEACHER.sub, purpose: "GENERATE_ASSESSMENT" });
    expect(await codeOf(newThread(plain, { promptId: "prompt-other" }))).toBe("PROMPT_NOT_FOUND");
    expect((await newThread(plain, { promptId: "prompt-own", title: "Đề giữa kỳ" })).promptId).toBe("prompt-own");
    for (let i = store.promptThread.rows.length; i < 100; i++) store.promptThread.rows.push({ id: `t-${i}`, ownerId: TEACHER.sub, classId: "class-a", lessonId: "lesson-ohm", title: "x", promptId: null, createdAt: new Date(), updatedAt: new Date() });
    expect(await codeOf(newThread())).toBe("THREAD_LIMIT_REACHED");
    expect((await newThread(plain, { classId: "class-b" }, OUTSIDER)).classId).toBe("class-b");
  });

  it("answers 404 THREAD_NOT_FOUND to another teacher on every :id route and changes nothing", async () => {
    const thread = await newThread();
    const { aiMessage } = await ask(thread.id);
    const calls = [
      plain.get(thread.id, req(OUTSIDER)), plain.rename(thread.id, req(OUTSIDER), { title: "x" }), plain.remove(thread.id, req(OUTSIDER)),
      plain.estimate(thread.id, req(OUTSIDER)), ask(thread.id, {}, plain, key(), OUTSIDER), plain.cancelMessage(thread.id, aiMessage.id, req(OUTSIDER)),
    ];
    for (const call of calls) expect(await codeOf(call)).toBe("THREAD_NOT_FOUND");
    expect(await codeOf(plain.get("missing", req()))).toBe("THREAD_NOT_FOUND");
    expect(store.aiJob.rows).toHaveLength(1);
    expect(job(aiMessage.aiJobId).status).toBe("PENDING");
    expect((await plain.list(req(OUTSIDER), {})).threads).toEqual([]);
  });
});

describe("message transaction", () => {
  it("writes TEACHER message, job and PENDING AI message with the contract request and snapshot; replays the key; 409 on reuse", async () => {
    const thread = await newThread();
    const k = key();
    const first = await ask(thread.id, {}, plain, k);
    expect(first.teacherMessage).toMatchObject({ role: "TEACHER", body: "Làm sao để câu hỏi khó hơn?", status: null, aiJobId: null, suggestedPrompt: null });
    expect(first.aiMessage).toMatchObject({ role: "AI", body: "", status: "PENDING", failureCode: null });
    const replay = await ask(thread.id, {}, plain, k);
    expect(replay).toEqual(first);
    expect(await codeOf(ask(thread.id, { question: "Câu khác" }, plain, k))).toBe("IDEMPOTENCY_KEY_REUSED");
    expect(await codeOf(plain.ask(thread.id, req(), { question: "x" }))).toBe("IDEMPOTENCY_KEY_REQUIRED");
    expect(await codeOf(ask(thread.id, { question: "" }))).toBe("ZOD");
    expect(await codeOf(ask(thread.id, { question: "x".repeat(2001) }))).toBe("ZOD");
    expect(await codeOf(ask(thread.id, { promptDraft: "x".repeat(1001) }))).toBe("ZOD");
    expect(await codeOf(ask(thread.id, { extra: 1 }))).toBe("ZOD");
    expect(store.aiJob.rows).toHaveLength(1);
    expect(store.promptMessage.rows).toHaveLength(2);
    const row = job(first.aiMessage.aiJobId);
    expect(row).toMatchObject({ purpose: "TEACHER_PROMPT_ASSIST", targetKind: null, classId: "class-a", lessonId: "lesson-ohm", promptVersion: "prompt-assist@1", outputSchemaVersion: "prompt-assist-output@1", status: "PENDING" });
    expect(row.request).toEqual({ purpose: "TEACHER_PROMPT_ASSIST", threadId: thread.id, lessonId: "lesson-ohm", itemCount: 1, question: "Làm sao để câu hỏi khó hơn?", promptDraft: "Tạo {so_muc} câu hỏi về {bai_hoc}", promptPurpose: null });
    expect(Object.keys(row.inputSnapshot).sort()).toEqual(["history", "lesson", "promptDraft", "promptPurpose", "question"]);
    expect(Object.keys(row.inputSnapshot.lesson).sort()).toEqual(["grade", "id", "outcomes", "passages", "subject", "title"]);
    expect(JSON.stringify(row.inputSnapshot)).not.toMatch(/student|Trần Thị Bích|tranbich|roster|submission|score/i);
    expect(store.auditLog.rows.find((a: Row) => a.action === "ai_job.create").after).toMatchObject({ purpose: "TEACHER_PROMPT_ASSIST", itemCount: 1 });
    expect(JSON.stringify(store.auditLog.rows)).not.toContain("khó hơn");
  });

  it("sends the history of the thread and the attached prompt's purpose with the next question", async () => {
    store.teacherPrompt.rows.push({ id: "prompt-own", ownerId: TEACHER.sub, purpose: "GENERATE_ASSESSMENT" });
    const thread = await newThread(plain, { promptId: "prompt-own" });
    const first = await ask(thread.id, { question: "Câu một" });
    await runner.runOnce();
    const second = await ask(thread.id, { question: "Câu hai", promptDraft: "" });
    const snapshot = job(second.aiMessage.aiJobId).inputSnapshot;
    expect(snapshot.promptPurpose).toBe("GENERATE_ASSESSMENT");
    expect(snapshot.history.map((t: Row) => t.role)).toEqual(["TEACHER", "AI"]);
    expect(snapshot.history[0].body).toBe("Câu một");
    expect(snapshot.history[1].body).toBe(`${message(first.aiMessage.id).body}\n\n[Prompt đề xuất]\n${message(first.aiMessage.id).suggestedPrompt}`);
    expect(snapshot.promptDraft).toBe("");
  });

  it("rejects email, phone or an enrolled student's name or username in question or draft (400, no echo, nothing written)", async () => {
    const thread = await newThread();
    const cases: Array<[Row, string, string]> = [
      [{ question: "Gửi cho tôi qua co.lan@truong.edu.vn" }, "question", "PL-01"],
      [{ promptDraft: "Gọi 0912 345 678 khi xong" }, "promptDraft", "PL-02"],
      [{ question: "Em tran thi bich hay sai câu này" }, "question", "PL-08"],
      [{ promptDraft: "Cho tài khoản TRANBICH.8A làm thử" }, "promptDraft", "PL-08"],
    ];
    for (const [body, field, rule] of cases) {
      const error = await ask(thread.id, body).then(() => null, (e: any) => e);
      expect(error?.status).toBe(400);
      expect(error.response).toMatchObject({ code: "PROMPT_CONTAINS_PERSONAL_DATA", details: { field, rule } });
      expect(JSON.stringify(error.response)).not.toMatch(/truong\.edu|0912|tran thi bich|TRANBICH/i);
    }
    expect(await codeOf(ask(thread.id, { question: "Học sinh An làm sai, I = U/R, 0,5 A" }))).toBeNull();
    expect(store.aiJob.rows).toHaveLength(1);
  });

  it("re-checks the class and lesson: archived class 409, withdrawn lesson 400", async () => {
    const thread = await newThread(plain, { lessonId: "lesson-private" });
    store.lessonRows.find((l: Row) => l.id === "lesson-private").authorId = OUTSIDER.sub;
    expect(await codeOf(ask(thread.id))).toBe("LESSON_NOT_AVAILABLE");
    const other = await newThread();
    store.classroom.rows[0].status = "ARCHIVED";
    expect(await codeOf(ask(other.id))).toBe("CLASS_ARCHIVED");
    expect(store.aiJob.rows).toHaveLength(0);
    expect(store.promptMessage.rows).toHaveLength(0);
  });

  it("refuses at 199 messages + 1 question (THREAD_FULL) and accepts at 198", async () => {
    const thread = await newThread();
    const at = Date.now() - 60_000;
    for (let i = 0; i < 198; i++) store.promptMessage.rows.push({ id: `m-${i}`, threadId: thread.id, role: i % 2 ? "AI" : "TEACHER", body: `b${i}`, status: i % 2 ? "SUCCEEDED" : null, aiJobId: null, suggestedPrompt: null, createdAt: new Date(at + i) });
    await ask(thread.id);
    expect(store.promptMessage.rows.filter((m: Row) => m.threadId === thread.id)).toHaveLength(200);
    store.promptMessage.rows.splice(store.promptMessage.rows.length - 1, 1);
    expect(await codeOf(ask(thread.id, { question: "câu khác" }))).toBe("THREAD_FULL");
  });

  it("enforces 50/day and 1 at a time without touching the GENERATE_RESOURCE quota; GET me/ai-quota reports 50/1", async () => {
    const jobs = new AiJobsService(store as any, aiConfig, provider);
    const thread = await newThread();
    const first = await ask(thread.id);
    expect(await codeOf(ask(thread.id, { question: "song song" }))).toBe("AI_QUOTA_EXCEEDED");
    expect(await jobs.quota({ user: TEACHER }, { purpose: "TEACHER_PROMPT_ASSIST" })).toMatchObject({ dailyLimit: 50, concurrencyLimit: 1, activeJobs: 1, usedLast24h: 1 });
    await runner.runOnce();
    expect(message(first.aiMessage.id).status).toBe("SUCCEEDED");
    for (let i = 0; i < 48; i++) store.aiJob.rows.push({ id: `old-${i}`, actorId: TEACHER.sub, purpose: "TEACHER_PROMPT_ASSIST", status: "SUCCEEDED", createdAt: new Date(Date.now() - 3600_000) });
    store.aiJob.rows.push({ id: "runner-down", actorId: TEACHER.sub, purpose: "TEACHER_PROMPT_ASSIST", status: "FAILED", failureCode: "RUNNER_UNAVAILABLE", createdAt: new Date() });
    const fiftieth = await ask(thread.id, { question: "câu 50" });
    await runner.runOnce();
    expect(message(fiftieth.aiMessage.id).status).toBe("SUCCEEDED");
    const error = await ask(thread.id, { question: "câu 51" }).then(() => null, (e: any) => e);
    expect(error.status).toBe(429);
    expect(error.response).toMatchObject({ code: "AI_QUOTA_EXCEEDED", purpose: "TEACHER_PROMPT_ASSIST", details: { purpose: "TEACHER_PROMPT_ASSIST" } });
    expect(error.response.details.resetsAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(await jobs.quota({ user: TEACHER }, { purpose: "TEACHER_PROMPT_ASSIST" })).toMatchObject({ dailyLimit: 50, usedLast24h: 50, concurrencyLimit: 1, activeJobs: 0 });
    expect(await jobs.quota({ user: TEACHER }, { purpose: "GENERATE_RESOURCE" })).toMatchObject({ dailyLimit: 20, usedLast24h: 0, concurrencyLimit: 2 });
  });

  it("answers 503 AI_PROVIDER_NOT_CONFIGURED when this process runs no runner (disabled or no provider), after the input checks", async () => {
    const thread = await newThread();
    for (const service of [
      new PromptThreadsService(store as any, parseAiConfig({ AI_PROVIDER: "fake", AI_RUNNER_ENABLED: "false" } as any), provider),
      new PromptThreadsService(store as any, parseAiConfig({} as any), null),
    ]) {
      expect(await codeOf(ask(thread.id, {}, service))).toBe("AI_PROVIDER_NOT_CONFIGURED");
      expect(await codeOf(ask(thread.id, { question: "mail a@b.vn" }, service))).toBe("PROMPT_CONTAINS_PERSONAL_DATA");
    }
    expect(store.aiJob.rows).toHaveLength(0);
  });
});

describe("runner branch and message status mirroring", () => {
  it("PENDING -> RUNNING on claim -> SUCCEEDED with the canned answer and suggestion", async () => {
    const thread = await newThread();
    const { aiMessage } = await ask(thread.id);
    const claimed = (await runner.claim(new Date()))!;
    expect(claimed).toMatchObject({ id: aiMessage.aiJobId, attempt: 1, purpose: "TEACHER_PROMPT_ASSIST" });
    expect(message(aiMessage.id).status).toBe("RUNNING");
    job(aiMessage.aiJobId).status = "PENDING"; // hand it back so runOnce processes it end to end
    job(aiMessage.aiJobId).attemptCount = 0;
    expect(await runner.runOnce()).toBe(aiMessage.aiJobId);
    const done = message(aiMessage.id);
    expect(done.status).toBe("SUCCEEDED");
    expect(done.body).toMatch(/^Gợi ý \(giả lập\): /);
    expect(done.suggestedPrompt).toBe(`Tạo {so_muc} câu hỏi về {bai_hoc}${FAKE_PROMPT_ASSIST_SUFFIX}`);
    expect(job(aiMessage.aiJobId)).toMatchObject({ status: "SUCCEEDED", inputTokens: 120, outputTokens: 80 });
    expect(provider.calls.at(-1)!.system).toContain("NexaLAB");
    expect(store.aiJobItem.rows).toHaveLength(0);
    const view: any = await plain.get(thread.id, req());
    expect(view.messages[1]).toMatchObject({ status: "SUCCEEDED", body: done.body, suggestedPrompt: done.suggestedPrompt });
  });

  it("retry -> PENDING, terminal failure -> FAILED; lease requeue -> PENDING, lease expiry -> FAILED (refund each time)", async () => {
    const thread = await newThread(threads);
    const a = await ask(thread.id, { confirmedCredits: 1 }, threads);
    let claimed = (await runner.claim(new Date()))!;
    await runner.fail(claimed, "PROVIDER_TIMEOUT", null, [], new Date());
    expect([job(claimed.id).status, message(a.aiMessage.id).status]).toEqual(["PENDING", "PENDING"]);
    claimed = (await runner.claim(new Date()))!;
    expect(message(a.aiMessage.id).status).toBe("RUNNING");
    await runner.fail(claimed, "PROVIDER_TIMEOUT", null, [], new Date());
    expect([job(claimed.id).status, job(claimed.id).failureCode, message(a.aiMessage.id).status]).toEqual(["FAILED", "PROVIDER_TIMEOUT", "FAILED"]);
    expect(reserved()).toBe(0);

    const b = await ask(thread.id, { question: "câu hai", confirmedCredits: 1 }, threads);
    expect(reserved()).toBe(1);
    await runner.claim(new Date());
    expect(await runner.sweep(new Date(Date.now() + RUNNER_TIMINGS.leaseMs + 1000))).toBe(1);
    expect([job(b.aiMessage.aiJobId).status, message(b.aiMessage.id).status]).toEqual(["PENDING", "PENDING"]);
    await runner.claim(new Date());
    expect(message(b.aiMessage.id).status).toBe("RUNNING");
    await runner.sweep(new Date(Date.now() + 2 * RUNNER_TIMINGS.leaseMs));
    expect([job(b.aiMessage.aiJobId).status, job(b.aiMessage.aiJobId).failureCode, message(b.aiMessage.id).status]).toEqual(["FAILED", "INTERNAL_ERROR", "FAILED"]);
    expect(reserved()).toBe(0);
    expect(available()).toBe(10);
    const view: any = await threads.get(thread.id, req());
    expect(view.messages.filter((m: Row) => m.role === "AI").map((m: Row) => m.failureCode)).toEqual(["PROVIDER_TIMEOUT", "INTERNAL_ERROR"]);
  });

  it("#fail, #invalid and #phone: provider failure, OUTPUT_VALIDATION_FAILED, masked answer with the suggestion dropped", async () => {
    const thread = await newThread();
    const failed = await ask(thread.id, { question: "thử #fail" });
    await runner.runOnce();
    expect([job(failed.aiMessage.aiJobId).failureCode, message(failed.aiMessage.id).status]).toEqual(["INTERNAL_ERROR", "FAILED"]);
    const invalid = await ask(thread.id, { question: "thử #invalid" });
    await runner.runOnce();
    expect([job(invalid.aiMessage.aiJobId).failureCode, message(invalid.aiMessage.id).status]).toEqual(["OUTPUT_VALIDATION_FAILED", "FAILED"]);
    const phone = await ask(thread.id, { question: "thử #phone" });
    await runner.runOnce();
    const answer = message(phone.aiMessage.id);
    expect(answer.status).toBe("SUCCEEDED");
    expect(answer.body).toContain(HIDDEN_TOKEN);
    expect(answer.body).not.toContain("0912");
    expect(answer.suggestedPrompt).toBeNull();
  });

  it("fails INPUT_POLICY_REJECTED before any provider call when the stored history holds personal data, with refund", async () => {
    const thread = await newThread(threads);
    const { aiMessage } = await ask(thread.id, { confirmedCredits: 1 }, threads);
    job(aiMessage.aiJobId).inputSnapshot.history = [{ role: "AI", body: "gọi 0912 345 678" }];
    const before = provider.calls.length;
    await runner.runOnce();
    expect([job(aiMessage.aiJobId).failureCode, message(aiMessage.id).status]).toEqual(["INPUT_POLICY_REJECTED", "FAILED"]);
    expect(provider.calls.length).toBe(before);
    expect([available(), reserved()]).toEqual([10, 0]);
  });

  it("cancel: PENDING answer -> CANCELLED with refund, idempotent, 409 once terminal; RUNNING can be cancelled too", async () => {
    const thread = await newThread(threads);
    const a = await ask(thread.id, { confirmedCredits: 1 }, threads);
    expect(await threads.cancelMessage(thread.id, a.aiMessage.id, req())).toMatchObject({ id: a.aiMessage.id, status: "CANCELLED" });
    expect(await threads.cancelMessage(thread.id, a.aiMessage.id, req())).toMatchObject({ status: "CANCELLED" });
    expect([available(), reserved()]).toEqual([10, 0]);
    expect(await codeOf(threads.cancelMessage(thread.id, a.teacherMessage.id, req()))).toBe("NOT_FOUND");
    const b = await ask(thread.id, { question: "câu hai", confirmedCredits: 1 }, threads);
    await runner.claim(new Date());
    expect(await threads.cancelMessage(thread.id, b.aiMessage.id, req())).toMatchObject({ status: "CANCELLED" });
    expect(store.auditLog.rows.filter((r: Row) => r.action === "ai_job.cancel")).toHaveLength(2);
    const c = await ask(thread.id, { question: "câu ba", confirmedCredits: 1 }, threads);
    await runner.runOnce();
    expect(await codeOf(threads.cancelMessage(thread.id, c.aiMessage.id, req()))).toBe("AI_JOB_NOT_CANCELLABLE");
  });

  it("watchdog: a Q&A job still PENDING after PROMPT_ASSIST_MAX_PENDING_MS fails RUNNER_UNAVAILABLE with refund; younger ones are left", async () => {
    const thread = await newThread(threads);
    const { aiMessage } = await ask(thread.id, { confirmedCredits: 1 }, threads);
    const createdAt: Date = job(aiMessage.aiJobId).createdAt;
    expect(await threads.watchdog(new Date(createdAt.getTime() + 60_000))).toBe(0);
    expect(job(aiMessage.aiJobId).status).toBe("PENDING");
    expect(await threads.watchdog(new Date(createdAt.getTime() + aiConfig.promptAssistMaxPendingMs + 1))).toBe(1);
    expect(job(aiMessage.aiJobId)).toMatchObject({ status: "FAILED", failureCode: "RUNNER_UNAVAILABLE" });
    expect(message(aiMessage.id).status).toBe("FAILED");
    expect([available(), reserved()]).toEqual([10, 0]);
    expect(await runner.runOnce()).toBeNull();
  });
});

describe("credits", () => {
  it("estimates 1 credit, requires and checks confirmedCredits, settles 1 (> 0, <= estimate) and refunds failures", async () => {
    const thread = await newThread(threads);
    expect(await threads.estimate(thread.id, req())).toEqual({ enabled: true, credits: 1, pricingVersion: 1, available: 10 });
    expect(await plain.estimate(thread.id, req())).toEqual({ enabled: false, credits: 0, pricingVersion: null, available: 0 });
    expect(await codeOf(ask(thread.id, {}, threads))).toBe("VALIDATION_FAILED");
    expect(await codeOf(ask(thread.id, { confirmedCredits: 2 }, threads))).toBe("AI_ESTIMATE_CHANGED");
    const { aiMessage } = await ask(thread.id, { confirmedCredits: 1 }, threads);
    expect([available(), reserved()]).toEqual([9, 1]);
    expect(job(aiMessage.aiJobId)).toMatchObject({ estimatedCredits: 1, request: { itemCount: 1 } });
    await runner.runOnce();
    expect(job(aiMessage.aiJobId).chargedCredits).toBe(1);
    expect([available(), reserved()]).toEqual([9, 0]);
    const failed = await ask(thread.id, { question: "#fail", confirmedCredits: 1 }, threads);
    await runner.runOnce();
    expect(job(failed.aiMessage.aiJobId).chargedCredits).toBe(0);
    expect([available(), reserved()]).toEqual([9, 0]);
  });

  it("402 AI_CREDITS_INSUFFICIENT rolls the whole message transaction back", async () => {
    const thread = await newThread(threads);
    await threads.estimate(thread.id, req()); // starter grant
    store.creditAccount.rows.find((a: Row) => a.kind === "TEACHER_AVAILABLE" && a.ownerId === TEACHER.sub).balance = 0;
    expect(await codeOf(ask(thread.id, { confirmedCredits: 1 }, threads))).toBe("AI_CREDITS_INSUFFICIENT");
    expect(store.aiJob.rows).toHaveLength(0);
    expect(store.promptMessage.rows).toHaveLength(0);
  });
});

describe("deletion, redaction and retention", () => {
  it("deleting a thread while its answer is RUNNING cancels and refunds, redacts the job, and the late runner result is a no-op", async () => {
    const thread = await newThread(threads);
    const first = await ask(thread.id, { question: "Câu bí mật một", confirmedCredits: 1 }, threads);
    await runner.runOnce();
    const second = await ask(thread.id, { question: "Câu bí mật hai", promptDraft: "Nháp bí mật", confirmedCredits: 1 }, threads);
    const late: AiProvider = {
      name: "fake",
      async generate(input: AiGenerateInput) {
        await threads.remove(thread.id, req());
        return provider.generate(input);
      },
    };
    const lateRunner = new AiJobRunner(store as any, aiConfig, late, credits);
    expect(await lateRunner.runOnce()).toBe(second.aiMessage.aiJobId);
    const cancelled = job(second.aiMessage.aiJobId);
    expect(cancelled).toMatchObject({ status: "CANCELLED", chargedCredits: 0, inputTokens: 120, outputTokens: 80 });
    expect([available(), reserved()]).toEqual([9, 0]);
    expect(store.promptThread.rows).toHaveLength(0);
    expect(store.promptMessage.rows).toHaveLength(0);
    for (const id of [first.aiMessage.aiJobId, second.aiMessage.aiJobId]) {
      const row = job(id);
      expect(row.request).toMatchObject({ question: REDACTED_TEXT, promptDraft: REDACTED_TEXT, itemCount: 1 });
      expect(row.inputSnapshot).toMatchObject({ question: REDACTED_TEXT, promptDraft: REDACTED_TEXT });
      expect(row.inputSnapshot.history.every((t: Row) => t.body === REDACTED_TEXT)).toBe(true);
      expect(JSON.stringify([row.request, row.inputSnapshot])).not.toContain("bí mật");
      expect(row.inputDigest).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(job(second.aiMessage.aiJobId).inputSnapshot.history).toHaveLength(2);
    expect(await codeOf(threads.get(thread.id, req()))).toBe("THREAD_NOT_FOUND");
  });

  it("delete all cancels every active answer and writes one PROMPT_THREADS_DELETED { count } without content", async () => {
    const a = await newThread();
    const b = await newThread();
    await newThread(plain, { classId: "class-b" }, OUTSIDER);
    const pending = await ask(a.id);
    await plain.removeAll(req());
    expect(store.promptThread.rows.map((t: Row) => t.ownerId)).toEqual([OUTSIDER.sub]);
    expect(job(pending.aiMessage.aiJobId).status).toBe("CANCELLED");
    const event = store.auditLog.rows.filter((r: Row) => r.action === "PROMPT_THREADS_DELETED");
    expect(event).toHaveLength(1);
    expect(event[0].after).toEqual({ count: 2 });
    void b;
  });

  it("retention deletes messages older than 90 days, redacts their jobs and deletes threads left empty; keeps newer and never-used threads", async () => {
    const old = await newThread();
    const mixed = await newThread();
    const fresh = await newThread();
    const day = 24 * 3600_000;
    const now = new Date();
    const ancient = new Date(now.getTime() - 91 * day);
    store.aiJob.rows.push({ id: "job-old", actorId: TEACHER.sub, purpose: "TEACHER_PROMPT_ASSIST", status: "SUCCEEDED", request: { question: "cũ", promptDraft: "nháp cũ", itemCount: 1 }, inputSnapshot: { question: "cũ", promptDraft: "nháp cũ", history: [{ role: "TEACHER", body: "xưa" }], lesson: { id: "lesson-ohm" } }, inputDigest: "d", createdAt: ancient });
    store.promptMessage.rows.push(
      { id: "o1", threadId: old.id, role: "TEACHER", body: "cũ", aiJobId: null, status: null, suggestedPrompt: null, createdAt: ancient },
      { id: "o2", threadId: old.id, role: "AI", body: "đáp cũ", aiJobId: "job-old", status: "SUCCEEDED", suggestedPrompt: null, createdAt: new Date(ancient.getTime() + 1) },
      { id: "m1", threadId: mixed.id, role: "TEACHER", body: "cũ", aiJobId: null, status: null, suggestedPrompt: null, createdAt: ancient },
      { id: "m2", threadId: mixed.id, role: "TEACHER", body: "mới", aiJobId: null, status: null, suggestedPrompt: null, createdAt: new Date(now.getTime() - day) },
    );
    expect(await plain.retentionSweep(now)).toEqual({ failedPending: 0, messagesDeleted: 3, threadsDeleted: 1 });
    expect(store.promptThread.rows.map((t: Row) => t.id).sort()).toEqual([mixed.id, fresh.id].sort());
    expect(store.promptMessage.rows.map((m: Row) => m.id)).toEqual(["m2"]);
    expect(job("job-old").request).toEqual({ question: REDACTED_TEXT, promptDraft: REDACTED_TEXT, itemCount: 1 });
    expect(job("job-old").inputSnapshot).toEqual({ question: REDACTED_TEXT, promptDraft: REDACTED_TEXT, history: [{ role: "TEACHER", body: REDACTED_TEXT }], lesson: { id: "lesson-ohm" } });
  });
});

describe("class job routes never expose a Q&A job", () => {
  it("get, cancel, decide, materialize and apply answer 404; the list rejects the purpose", async () => {
    const jobs = new AiJobsService(store as any, aiConfig, provider);
    const thread = await newThread();
    const { aiMessage } = await ask(thread.id);
    const id = aiMessage.aiJobId;
    expect(await codeOf(jobs.get("class-a", id, req()))).toBe("NOT_FOUND");
    expect(await codeOf(jobs.cancel("class-a", id, req()))).toBe("NOT_FOUND");
    await runner.runOnce();
    expect(await codeOf(jobs.get("class-a", id, req()))).toBe("NOT_FOUND");
    expect(await codeOf(jobs.decide("class-a", id, "item", req(), { decision: "ACCEPTED" }))).toBe("NOT_FOUND");
    expect(await codeOf(jobs.materialize("class-a", id, req(TEACHER, key()), { title: "x" }))).toBe("NOT_FOUND");
    expect(await codeOf(jobs.applyProposal("class-a", id, "item", req(TEACHER, key())))).toBe("NOT_FOUND");
    expect(await codeOf(jobs.list("class-a", req(), { purpose: "TEACHER_PROMPT_ASSIST" }))).toBe("ZOD");
    expect((await jobs.list("class-a", req(), {})).items).toEqual([]);
    expect(job(id).status).toBe("SUCCEEDED");
  });

  it("the provider error path keeps the message in step on a retryable failure that later succeeds", async () => {
    const thread = await newThread();
    const { aiMessage } = await ask(thread.id);
    let calls = 0;
    const flaky: AiProvider = { name: "fake", async generate(input) { if (++calls === 1) throw new AiProviderError("PROVIDER_UNAVAILABLE", 503); return provider.generate(input); } };
    const r = new AiJobRunner(store as any, aiConfig, flaky);
    await r.runOnce();
    expect([job(aiMessage.aiJobId).status, message(aiMessage.id).status]).toEqual(["PENDING", "PENDING"]);
    await r.runOnce();
    expect([job(aiMessage.aiJobId).status, message(aiMessage.id).status]).toEqual(["SUCCEEDED", "SUCCEEDED"]);
  });
});
