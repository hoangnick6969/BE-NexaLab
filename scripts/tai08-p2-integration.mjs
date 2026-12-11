// TAI-08 P2 real-dependency proof (TAI8-T5): Q&A threads and TEACHER_PROMPT_ASSIST against the running API and its database.
// Covers the TAI8-T5 acceptance list: happy path PENDING -> SUCCEEDED with answer and suggestion, Idempotency-Key replay and
// 409 reuse, quota 50/51 and concurrency 1/2 apart from GENERATE_RESOURCE (GET /me/ai-quota reports 50/1), credits (estimate
// 1, settle <= 1 and > 0, refund on failure and cancel), class archived 409 / lesson withdrawn 400 after thread creation,
// outsider 404, student/parent/admin 403, personal data 400 (email, phone, an enrolled student's name or username, in the
// question or the draft), a phone number in the suggestion dropped with the answer kept, invalid output OUTPUT_VALIDATION_FAILED,
// the message status following the job on claim, retry, success, terminal failure, lease requeue, lease expiry and cancel,
// runner off -> 503 and the watchdog failing an old PENDING job with refund, delete while RUNNING (cancelled, refunded, a late
// runner result is a no-op, request and inputSnapshot redacted), THREAD_FULL at 199 + 1, prompt deletion -> promptId null,
// class job routes 404 for a Q&A job, the retention sweep, delete all, and the snapshot key allowlist.
//
// Run it only against an isolated local PostgreSQL with migrations up to 20261207130000_tai08_prompt_threads applied and the
// seed loaded. The npm script is guarded by assert-isolated-db and this file refuses a non-loopback database. Start the API
// separately on the same database with the fake provider, credits on and the runner on, for example:
//   AI_PROVIDER=fake AI_CREDITS_ENABLED=true AI_PROVIDER_MIN_INTERVAL_MS=0 npm run dev   (PORT=4100)
// then:
//   NEXALAB_ISOLATED_DATABASE_URL=... DATABASE_URL=... DIRECT_URL=...  (same loopback database)
//   TEST_API=http://127.0.0.1:4100/api npm run test:tai08-p2
// Steps the HTTP API cannot reach deterministically (a runner that is off, lease expiry, a claim observed mid-flight, the
// watchdog, the retention sweep) run in this process with the real services on the same database. Fixtures use a unique
// prefix; ledger-bearing rows (jobs, credit transactions, users) are left in the isolated database for reconciliation.
import "dotenv/config";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { hash } from "argon2";
import { Db } from "../src/db/db";
import { parseAiCreditsConfig } from "../src/config/ai-credits";
import { parseAiConfig } from "../src/modules/ai/application/ai-config";
import { AiJobRunner, RUNNER_TIMINGS } from "../src/modules/ai/application/ai-job-runner";
import { AiCreditsService } from "../src/modules/ai/application/credits.service";
import { PromptThreadsService } from "../src/modules/ai/application/prompt-threads.service";
import { FakeAiProvider, FAKE_PROMPT_ASSIST_SUFFIX } from "../src/modules/ai/infrastructure/fake-provider";

const loopback = (value) => {
  try { const u = new URL(value); return ["localhost", "127.0.0.1", "::1", "[::1]"].includes(u.hostname.toLowerCase()) ? `${u.hostname}:${u.port || "5432"}${u.pathname}` : null; }
  catch { return null; }
};
const isolated = loopback(process.env.NEXALAB_ISOLATED_DATABASE_URL ?? "");
if (!isolated || loopback(process.env.DATABASE_URL ?? "") !== isolated || loopback(process.env.DIRECT_URL ?? "") !== isolated)
  throw new Error("TAI-08 P2 integration requires one isolated loopback database for all database URLs");

const db = new Db();
await db.$connect();
const origin = process.env.TEST_API ?? "http://127.0.0.1:4100/api";
const prefix = `tai08p2-${Date.now().toString(36)}`;
const password = `Tai08p2-${randomUUID()}!`;
const users = [];
const classes = [];
const lessons = [];
let passed = 0;

// In-process services on the same database (credits on, so refunds and settlements post to the same ledger).
const aiConfig = parseAiConfig({ ...process.env, AI_PROVIDER: "fake", AI_PROVIDER_MIN_INTERVAL_MS: "0", AI_RUNNER_ENABLED: "true" });
const credits = new AiCreditsService(db, parseAiCreditsConfig({ ...process.env, AI_CREDITS_ENABLED: "true" }));
const runner = new AiJobRunner(db, aiConfig, new FakeAiProvider(), credits);
const threadsHere = new PromptThreadsService(db, aiConfig, new FakeAiProvider(), credits);
const noRunner = new PromptThreadsService(db, parseAiConfig({ ...process.env, AI_PROVIDER: "fake", AI_RUNNER_ENABLED: "false" }), new FakeAiProvider(), credits);

async function api(path, method = "GET", token, body, headers = {}) {
  const res = await fetch(origin + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  return { status: res.status, data, text };
}
function check(name, condition, detail) {
  assert.ok(condition, name + (detail === undefined ? "" : " - " + JSON.stringify(detail)));
  passed++;
  console.log("PASS " + name);
}
const is = (res, status, code) => res.status === status && (code === undefined || res.data?.code === code);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const TERMINAL = ["SUCCEEDED", "FAILED", "CANCELLED"];

/** Login is rate-limited (10 per minute per IP): each fixture signs in at most once and its token is reused. */
async function fixture(label, role = "TEACHER", { login = true, fullName } = {}) {
  // Students sign in with a username and have no email (User_role_identifier_check).
  const identity = role === "STUDENT" ? { username: `${prefix}-${label}` } : { email: `${prefix}-${label}@example.test` };
  const row = await db.user.create({ data: { ...identity, fullName: fullName ?? `TAI08P2 ${label}`, role, passwordHash: await hash(password), consentAt: new Date() } });
  users.push(row.id);
  if (!login) return { id: row.id, username: row.username, fullName: row.fullName };
  const path = role === "STUDENT" ? "/auth/student/login" : role === "ADMIN" ? "/auth/admin/login" : "/auth/login";
  const signIn = () => api(path, "POST", null, role === "STUDENT" ? { username: row.username, password } : { email: row.email, password });
  let res = await signIn();
  if (res.status === 429) {
    console.log("     waiting 61 s for the login rate window");
    await sleep(61_000);
    res = await signIn();
  }
  assert.equal(res.status, 201, `${label} login ${res.text}`);
  return { id: row.id, token: res.data.accessToken };
}
async function classroom(teacherId, patch = {}) {
  const row = await db.classroom.create({ data: { teacherId, name: `${prefix} lớp ${classes.length}`, grade: 8, ...patch } });
  classes.push(row.id);
  return row;
}
async function lesson(authorId, subjectId, title) {
  const row = await db.lesson.create({
    data: {
      subjectId, authorId, title, chapter: "Điện", grade: 8, topic: "Dòng điện", learningObjective: "Vận dụng định luật Ohm",
      prerequisites: "Không", curriculum: "KHTN 8", content: "<p>I = U/R</p><p>Đơn vị của cường độ dòng điện là ampe.</p>", status: "draft", scope: "TEACHER_PRIVATE", outcomeCodes: [],
    },
  });
  lessons.push(row.id);
  return row;
}
const balance = async (ownerId, kind = "TEACHER_AVAILABLE") => (await db.creditAccount.findFirst({ where: { ownerId, kind }, select: { balance: true } }))?.balance ?? 0;
const newThread = (token, body) => api("/me/prompt-threads", "POST", token, body);
const ask = (token, threadId, body, key = randomUUID()) =>
  api(`/me/prompt-threads/${threadId}/messages`, "POST", token, { question: "Làm sao để câu hỏi khó hơn?", promptDraft: "Tạo {so_muc} câu hỏi về {bai_hoc}", confirmedCredits: 1, ...body }, { "Idempotency-Key": key });
/** Polls the thread like the client (every 300 ms here) until the AI message is terminal. */
async function settled(token, threadId, messageId, timeoutMs = 30_000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const view = await api(`/me/prompt-threads/${threadId}`, "GET", token);
    const message = view.data?.messages?.find((m) => m.id === messageId);
    if (message && TERMINAL.includes(message.status)) return message;
    if (Date.now() > until) throw new Error(`answer ${messageId} still ${message?.status} after ${timeoutMs} ms (is the API runner on with AI_PROVIDER=fake?)`);
    await sleep(300);
  }
}
/** Job and message status read in one snapshot. */
async function statuses(jobId) {
  const [job, message] = await db.$transaction([
    db.aiJob.findUnique({ where: { id: jobId }, select: { status: true, failureCode: true, chargedCredits: true, estimatedCredits: true } }),
    db.promptMessage.findFirst({ where: { aiJobId: jobId }, select: { status: true } }),
  ], { isolationLevel: "RepeatableRead" });
  return { job: job?.status ?? null, message: message?.status ?? null, failureCode: job?.failureCode ?? null, charged: job?.chargedCredits ?? null };
}
/**
 * Asks and takes the job away from the API runner as a stuck runner would (RUNNING, long lease, message RUNNING). Retries
 * with a new question when the API runner was faster.
 */
async function askHeld(token, threadId, body = {}, attemptCount = 1) {
  for (let i = 0; i < 5; i++) {
    const res = await ask(token, threadId, { question: `Câu đang chạy ${i} ${randomUUID().slice(0, 6)}`, ...body });
    assert.equal(res.status, 202, res.text);
    const jobId = res.data.aiMessage.aiJobId;
    const held = await db.aiJob.updateMany({ where: { id: jobId, status: "PENDING" }, data: { status: "RUNNING", attemptCount, startedAt: new Date(), leaseUntil: new Date(Date.now() + 10 * 60_000) } });
    if (held.count === 1) {
      await db.promptMessage.updateMany({ where: { aiJobId: jobId }, data: { status: "RUNNING" } });
      return res.data;
    }
    await settled(token, threadId, res.data.aiMessage.id);
  }
  throw new Error("could not hold a job before the API runner claimed it");
}
const jobRow = (classId, actorId, lessonId, patch = {}) => ({
  classId, actorId, purpose: "TEACHER_PROMPT_ASSIST", targetKind: null, lessonId, request: { purpose: "TEACHER_PROMPT_ASSIST", itemCount: 1, question: "q", promptDraft: "" },
  inputSnapshot: { question: "q", promptDraft: "", history: [] }, inputDigest: "tai08p2", promptVersion: "prompt-assist@1", outputSchemaVersion: "prompt-assist-output@1",
  provider: "fake", model: "fake-model", status: "SUCCEEDED", createdAt: new Date(Date.now() - 3600_000), ...patch,
});

try {
  const owner = await fixture("owner");
  const outsider = await fixture("outsider");
  const quotaTeacher = await fixture("quota");
  const admin = await fixture("admin", "ADMIN");
  const student = await fixture("student", "STUDENT");
  const parent = await fixture("parent", "PARENT");
  const enrolled = await fixture("hs", "STUDENT", { login: false, fullName: "Trần Thị Bích Ngọc" });
  const subject = await db.subject.findFirst({ select: { id: true } });
  assert.ok(subject, "the seed has at least one subject");
  const ownClass = await classroom(owner.id);
  const laterArchived = await classroom(owner.id);
  const archivedClass = await classroom(owner.id, { status: "ARCHIVED", archivedAt: new Date() });
  const foreignClass = await classroom(outsider.id);
  const quotaClass = await classroom(quotaTeacher.id);
  const ownLesson = await lesson(owner.id, subject.id, `${prefix} Định luật Ohm`);
  const withdrawnLesson = await lesson(owner.id, subject.id, `${prefix} bài sẽ rút`);
  const foreignLesson = await lesson(outsider.id, subject.id, `${prefix} bài của người khác`);
  const quotaLesson = await lesson(quotaTeacher.id, subject.id, `${prefix} bài quota`);
  await db.enrollment.create({ data: { classId: ownClass.id, studentId: enrolled.id, status: "approved", approved: true } });
  for (const teacher of [owner, quotaTeacher]) {
    const grant = await api(`/admin/credits/accounts/${teacher.id}/grants`, "POST", admin.token, { credits: 200, reason: "Kiểm thử TAI-08 P2" }, { "Idempotency-Key": randomUUID() });
    assert.equal(grant.status, 201, `grant ${grant.text}`);
  }

  // ---------- threads ----------
  const created = await newThread(owner.token, { classId: ownClass.id, lessonId: ownLesson.id });
  check("create answers 201 with the thread view and the default title", is(created, 201) && created.data.title === "Cuộc hỏi đáp mới" && created.data.promptId === null && Object.keys(created.data).sort().join() === "classId,createdAt,id,lessonId,promptId,title,updatedAt", created.data);
  const threadId = created.data.id;
  for (const [name, body, status, code] of [
    ["a class not owned is 403 CLASS_ACCESS_DENIED", { classId: foreignClass.id, lessonId: ownLesson.id }, 403, "CLASS_ACCESS_DENIED"],
    ["an archived class is 409 CLASS_ARCHIVED", { classId: archivedClass.id, lessonId: ownLesson.id }, 409, "CLASS_ARCHIVED"],
    ["an unavailable lesson is 400 LESSON_NOT_AVAILABLE", { classId: ownClass.id, lessonId: foreignLesson.id }, 400, "LESSON_NOT_AVAILABLE"],
    ["a prompt not owned is 404 PROMPT_NOT_FOUND", { classId: ownClass.id, lessonId: ownLesson.id, promptId: `${prefix}-missing` }, 404, "PROMPT_NOT_FOUND"],
    ["the body is strict", { classId: ownClass.id, lessonId: ownLesson.id, extra: 1 }, 400, "VALIDATION_FAILED"],
  ]) {
    const res = await newThread(owner.token, body);
    check(`thread create: ${name}`, is(res, status, code), res.data);
  }
  const estimate = await api(`/me/prompt-threads/${threadId}/estimate`, "POST", owner.token);
  check("estimate is 1 credit in the classes estimate shape (credits must be enabled on the API)", is(estimate, 200) && estimate.data.enabled === true && estimate.data.credits === 1 && typeof estimate.data.pricingVersion === "number" && estimate.data.available >= 200, estimate.data);

  // ---------- happy path, replay, reuse ----------
  const key = randomUUID();
  const before = await balance(owner.id);
  const first = await ask(owner.token, threadId, {}, key);
  check("a question answers 202 { teacherMessage, aiMessage PENDING }", is(first, 202) && first.data.teacherMessage.role === "TEACHER" && first.data.teacherMessage.body === "Làm sao để câu hỏi khó hơn?" && first.data.aiMessage.role === "AI" && first.data.aiMessage.status === "PENDING" && first.data.aiMessage.body === "", first.data);
  const replay = await ask(owner.token, threadId, {}, key);
  check("the same Idempotency-Key replays the same messages", is(replay, 202) && isDeepStrictEqual(replay.data, first.data), replay.data);
  const reuse = await ask(owner.token, threadId, { question: "Một câu khác" }, key);
  check("the same key with another body is 409 IDEMPOTENCY_KEY_REUSED", is(reuse, 409, "IDEMPOTENCY_KEY_REUSED"), reuse.data);
  const noKey = await api(`/me/prompt-threads/${threadId}/messages`, "POST", owner.token, { question: "x", confirmedCredits: 1 });
  check("a question without Idempotency-Key is 400 IDEMPOTENCY_KEY_REQUIRED", is(noKey, 400, "IDEMPOTENCY_KEY_REQUIRED"), noKey.data);
  const happyJobId = first.data.aiMessage.aiJobId;
  check("one job and two messages were written", (await db.aiJob.count({ where: { id: happyJobId } })) === 1 && (await db.promptMessage.count({ where: { threadId } })) === 2);
  const answer = await settled(owner.token, threadId, first.data.aiMessage.id);
  check("the answer reaches SUCCEEDED with the canned text and the suggested prompt", answer.status === "SUCCEEDED" && answer.body.startsWith("Gợi ý (giả lập): ") && answer.suggestedPrompt === `Tạo {so_muc} câu hỏi về {bai_hoc}${FAKE_PROMPT_ASSIST_SUFFIX}` && answer.failureCode === null, answer);
  const happy = await db.aiJob.findUnique({ where: { id: happyJobId } });
  check("the job stores request.itemCount = 1 and the contract request keys", happy.request.itemCount === 1 && Object.keys(happy.request).sort().join() === "itemCount,lessonId,promptDraft,promptPurpose,purpose,question,threadId" && happy.purpose === "TEACHER_PROMPT_ASSIST" && happy.targetKind === null, happy.request);
  check("the snapshot carries only the allowlisted keys and no student data", Object.keys(happy.inputSnapshot).sort().join() === "history,lesson,promptDraft,promptPurpose,question" && Object.keys(happy.inputSnapshot.lesson).sort().join() === "grade,id,outcomes,passages,subject,title" && !/Trần Thị Bích|student|roster|submission|score|enrol/i.test(JSON.stringify(happy.inputSnapshot)), happy.inputSnapshot);
  check("credits: estimated 1, settled 1 (> 0 with tokens used, <= the estimate)", happy.estimatedCredits === 1 && happy.chargedCredits === 1 && happy.inputTokens > 0 && (await balance(owner.id)) === before - 1, { estimated: happy.estimatedCredits, charged: happy.chargedCredits });
  const list = await api("/me/prompt-threads", "GET", owner.token);
  check("the list shows the thread titled by its first question with a preview", is(list, 200) && list.data.threads[0].id === threadId && list.data.threads[0].title === "Làm sao để câu hỏi khó hơn?" && list.data.threads[0].lastMessagePreview?.startsWith("Gợi ý (giả lập)"), list.data);
  const renamed = await api(`/me/prompt-threads/${threadId}`, "PATCH", owner.token, { title: "Ohm nâng cao" });
  check("rename answers the thread with the new title", is(renamed, 200) && renamed.data.title === "Ohm nâng cao", renamed.data);
  const second = await ask(owner.token, threadId, { question: "Thêm câu vận dụng?", promptDraft: "" });
  await settled(owner.token, threadId, second.data.aiMessage.id);
  const secondJob = await db.aiJob.findUnique({ where: { id: second.data.aiMessage.aiJobId }, select: { inputSnapshot: true } });
  check("the next question sends the earlier turns as history", secondJob.inputSnapshot.history.map((t) => t.role).join() === "TEACHER,AI" && secondJob.inputSnapshot.history[0].body === "Làm sao để câu hỏi khó hơn?", secondJob.inputSnapshot.history);

  // ---------- failures and refunds ----------
  const failBefore = await balance(owner.id);
  const failed = await ask(owner.token, threadId, { question: "Thử lỗi #fail" });
  const failedAnswer = await settled(owner.token, threadId, failed.data.aiMessage.id);
  const failedState = await statuses(failed.data.aiMessage.aiJobId);
  check("#fail: message FAILED with the job's failureCode, credit refunded", failedAnswer.status === "FAILED" && failedAnswer.failureCode === "INTERNAL_ERROR" && failedState.charged === 0 && (await balance(owner.id)) === failBefore, { failedAnswer, failedState });
  const invalid = await ask(owner.token, threadId, { question: "Thử #invalid" });
  const invalidAnswer = await settled(owner.token, threadId, invalid.data.aiMessage.id);
  check("invalid output: FAILED OUTPUT_VALIDATION_FAILED", invalidAnswer.status === "FAILED" && invalidAnswer.failureCode === "OUTPUT_VALIDATION_FAILED", invalidAnswer);
  const phone = await ask(owner.token, threadId, { question: "Thử #phone" });
  const phoneAnswer = await settled(owner.token, threadId, phone.data.aiMessage.id);
  check("a phone number: masked in the answer, the suggestion dropped, the answer kept", phoneAnswer.status === "SUCCEEDED" && phoneAnswer.body.includes("[ĐÃ_ẨN]") && !phoneAnswer.body.includes("0912") && phoneAnswer.suggestedPrompt === null, phoneAnswer);

  // ---------- personal data ----------
  const jobsBefore = await db.aiJob.count({ where: { actorId: owner.id } });
  for (const [name, body, field, rule, leak] of [
    ["an email in the question", { question: "Gửi kết quả qua co.lan@truong.edu.vn" }, "question", "PL-01", "truong.edu"],
    ["a phone number in the draft", { promptDraft: "Gọi 0912 345 678 khi xong" }, "promptDraft", "PL-02", "0912"],
    ["an enrolled student's name in the question", { question: "Em tran thi bich ngoc hay sai câu này" }, "question", "PL-08", "tran thi"],
    ["an enrolled student's username in the draft", { promptDraft: `Cho ${enrolled.username} làm thử` }, "promptDraft", "PL-08", enrolled.username],
  ]) {
    const res = await ask(owner.token, threadId, body);
    check(`400 PROMPT_CONTAINS_PERSONAL_DATA for ${name} (field and rule, never the text)`, is(res, 400, "PROMPT_CONTAINS_PERSONAL_DATA") && res.data.details?.field === field && res.data.details?.rule === rule && !res.text.includes(leak), res.data);
  }
  check("no job was created for a rejected question", (await db.aiJob.count({ where: { actorId: owner.id } })) === jobsBefore);

  // ---------- message status mirroring: claim and retry (in-process runner racing the API runner) ----------
  let observedClaim = false;
  for (let i = 0; i < 5 && !observedClaim; i++) {
    const res = await ask(owner.token, threadId, { question: `Quan sát claim ${i}` });
    const jobId = res.data.aiMessage.aiJobId;
    const claimed = await runner.claim(new Date());
    if (claimed?.id === jobId) {
      const running = await statuses(jobId);
      check("claim: the message turns RUNNING with the job", running.job === "RUNNING" && running.message === "RUNNING", running);
      await runner.fail(claimed, "PROVIDER_TIMEOUT", null, [], new Date());
      const retry = await statuses(jobId);
      check("retryable failure: the message follows the job back (PENDING, or already reclaimed)", retry.job === retry.message && ["PENDING", "RUNNING", "SUCCEEDED"].includes(retry.job), retry);
      const done = await settled(owner.token, threadId, res.data.aiMessage.id);
      check("the retried answer then succeeds on attempt 2", done.status === "SUCCEEDED" && (await db.aiJob.findUnique({ where: { id: jobId } })).attemptCount === 2, done);
      observedClaim = true;
    } else {
      if (claimed) await runner.fail(claimed, "PROVIDER_TIMEOUT", null, [], new Date()); // another stray job: hand it back
      await settled(owner.token, threadId, res.data.aiMessage.id);
    }
  }
  check("an in-process claim was observed (the API runner did not win every race)", observedClaim);

  // ---------- lease requeue, lease expiry, cancel ----------
  const requeue = await askHeld(owner.token, threadId, {}, 1);
  await runner.sweep(new Date(Date.now() + 11 * 60_000));
  const requeued = await statuses(requeue.aiMessage.aiJobId);
  check("lease requeue: the message follows the job back to PENDING (or the API runner already reclaimed it)", requeued.job === requeued.message && requeued.job !== "FAILED", requeued);
  await settled(owner.token, threadId, requeue.aiMessage.id);
  const expire = await askHeld(owner.token, threadId, {}, 2);
  const expiryHeld = await balance(owner.id); // the held job's 1 credit is reserved
  await runner.sweep(new Date(Date.now() + 11 * 60_000 + RUNNER_TIMINGS.leaseMs));
  const expired = await statuses(expire.aiMessage.aiJobId);
  check("lease expiry: job and message FAILED, credit refunded", expired.job === "FAILED" && expired.message === "FAILED" && expired.failureCode === "INTERNAL_ERROR" && expired.charged === 0 && (await balance(owner.id)) === expiryHeld + 1, expired);
  const toCancel = await askHeld(owner.token, threadId);
  const cancelHeld = await balance(owner.id);
  const cancelled = await api(`/me/prompt-threads/${threadId}/messages/${toCancel.aiMessage.id}/cancel`, "POST", owner.token);
  const cancelState = await statuses(toCancel.aiMessage.aiJobId);
  check("cancel a RUNNING answer: 200 status CANCELLED, job CANCELLED, credit refunded", is(cancelled, 200) && cancelled.data.status === "CANCELLED" && cancelState.job === "CANCELLED" && cancelState.message === "CANCELLED" && (await balance(owner.id)) === cancelHeld + 1, { body: cancelled.data, cancelState });
  const cancelAgain = await api(`/me/prompt-threads/${threadId}/messages/${toCancel.aiMessage.id}/cancel`, "POST", owner.token);
  const cancelDone = await api(`/me/prompt-threads/${threadId}/messages/${first.data.aiMessage.id}/cancel`, "POST", owner.token);
  check("cancel is idempotent and 409 AI_JOB_NOT_CANCELLABLE on a finished answer", is(cancelAgain, 200) && is(cancelDone, 409, "AI_JOB_NOT_CANCELLABLE"), [cancelAgain.data, cancelDone.data]);

  // ---------- delete while RUNNING ----------
  const doomed = (await newThread(owner.token, { classId: ownClass.id, lessonId: ownLesson.id })).data;
  const doomedFirst = await ask(owner.token, doomed.id, { question: "Câu riêng tư thứ nhất", promptDraft: "Nháp riêng tư" });
  await settled(owner.token, doomed.id, doomedFirst.data.aiMessage.id);
  const running = await askHeld(owner.token, doomed.id, { promptDraft: "Nháp riêng tư" });
  const deleteHeld = await balance(owner.id);
  const del = await api(`/me/prompt-threads/${doomed.id}`, "DELETE", owner.token);
  const runningJob = await db.aiJob.findUnique({ where: { id: running.aiMessage.aiJobId } });
  check("delete while RUNNING: 204, job CANCELLED and refunded, messages gone", del.status === 204 && runningJob.status === "CANCELLED" && runningJob.chargedCredits === 0 && (await balance(owner.id)) === deleteHeld + 1 && (await db.promptMessage.count({ where: { threadId: doomed.id } })) === 0, { status: del.status, job: runningJob.status });
  await runner.succeedPromptAssist({ id: running.aiMessage.aiJobId, attempt: 1, purpose: "TEACHER_PROMPT_ASSIST" }, "Câu trả lời đến muộn", null, [], { inputTokens: 5, outputTokens: 5 }, new Date());
  const late = await db.aiJob.findUnique({ where: { id: running.aiMessage.aiJobId } });
  check("the runner finishing afterwards is a no-op without error (still CANCELLED, tokens recorded)", late.status === "CANCELLED" && late.inputTokens === 5, { status: late.status, inputTokens: late.inputTokens });
  for (const id of [doomedFirst.data.aiMessage.aiJobId, running.aiMessage.aiJobId]) {
    const row = await db.aiJob.findUnique({ where: { id } });
    check(`deleted text is gone from request and inputSnapshot of ${id === running.aiMessage.aiJobId ? "the running" : "the finished"} job`, row.request.question === "[deleted]" && row.request.promptDraft === "[deleted]" && row.inputSnapshot.question === "[deleted]" && row.inputSnapshot.promptDraft === "[deleted]" && row.inputSnapshot.history.every((t) => t.body === "[deleted]") && !JSON.stringify([row.request, row.inputSnapshot]).includes("riêng tư") && row.inputDigest.length === 64, { request: row.request });
  }
  check("a deleted thread is 404", is(await api(`/me/prompt-threads/${doomed.id}`, "GET", owner.token), 404, "THREAD_NOT_FOUND"));

  // ---------- runner off and watchdog ----------
  const off = await noRunner.ask(threadId, { user: { sub: owner.id, role: "TEACHER" }, headers: { "idempotency-key": randomUUID() } }, { question: "Không có runner", confirmedCredits: 1 }).then(() => null, (e) => e);
  check("without a runner the message route answers 503 AI_PROVIDER_NOT_CONFIGURED and writes nothing", off?.status === 503 && off.response?.code === "AI_PROVIDER_NOT_CONFIGURED", off?.response);
  let watched = null;
  for (let i = 0; i < 5 && !watched; i++) {
    const before = await balance(owner.id);
    const made = await threadsHere.ask(threadId, { user: { sub: owner.id, role: "TEACHER" }, headers: { "idempotency-key": randomUUID() } }, { question: `Chờ watchdog ${i}`, confirmedCredits: 1 });
    const failedCount = await threadsHere.watchdog(new Date(Date.now() + aiConfig.promptAssistMaxPendingMs + 1000));
    const state = await statuses(made.aiMessage.aiJobId);
    if (failedCount >= 1 && state.failureCode === "RUNNER_UNAVAILABLE") watched = { state, refunded: (await balance(owner.id)) === before };
    else await settled(owner.token, threadId, made.aiMessage.id);
  }
  check("the watchdog fails an old PENDING Q&A job RUNNER_UNAVAILABLE with refund and the message FAILED", watched && watched.state.job === "FAILED" && watched.state.message === "FAILED" && watched.refunded, watched);

  // ---------- quota and concurrency ----------
  const qThread = (await newThread(quotaTeacher.token, { classId: quotaClass.id, lessonId: quotaLesson.id })).data;
  const held = await askHeld(quotaTeacher.token, qThread.id);
  const parallel = await ask(quotaTeacher.token, qThread.id, { question: "song song" });
  const quotaBusy = await api("/me/ai-quota?purpose=TEACHER_PROMPT_ASSIST", "GET", quotaTeacher.token);
  check("concurrency 1: a second question while one runs is 429 AI_QUOTA_EXCEEDED", is(parallel, 429, "AI_QUOTA_EXCEEDED"), parallel.data);
  const quotaDetails = parallel.data?.details;
  check(
    "the 429 body carries details.purpose and details.resetsAt (null or ISO) through the error filter",
    quotaDetails?.purpose === "TEACHER_PROMPT_ASSIST" && (quotaDetails.resetsAt === null || (typeof quotaDetails.resetsAt === "string" && new Date(quotaDetails.resetsAt).toISOString() === quotaDetails.resetsAt)),
    parallel.data,
  );
  check("GET /me/ai-quota?purpose=TEACHER_PROMPT_ASSIST reports 50/day and concurrency 1", is(quotaBusy, 200) && quotaBusy.data.dailyLimit === 50 && quotaBusy.data.concurrencyLimit === 1 && quotaBusy.data.activeJobs === 1, quotaBusy.data);
  await api(`/me/prompt-threads/${qThread.id}/messages/${held.aiMessage.id}/cancel`, "POST", quotaTeacher.token);
  const used = (await api("/me/ai-quota?purpose=TEACHER_PROMPT_ASSIST", "GET", quotaTeacher.token)).data.usedLast24h;
  await db.aiJob.createMany({ data: Array.from({ length: 49 - used }, () => jobRow(quotaClass.id, quotaTeacher.id, quotaLesson.id)) });
  const fiftieth = await ask(quotaTeacher.token, qThread.id, { question: "câu thứ 50" });
  check("the 50th question of the day is accepted", is(fiftieth, 202), fiftieth.data);
  await settled(quotaTeacher.token, qThread.id, fiftieth.data.aiMessage.id);
  const fiftyFirst = await ask(quotaTeacher.token, qThread.id, { question: "câu thứ 51" });
  const quotaFull = await api("/me/ai-quota?purpose=TEACHER_PROMPT_ASSIST", "GET", quotaTeacher.token);
  const resourceQuota = await api("/me/ai-quota?purpose=GENERATE_RESOURCE", "GET", quotaTeacher.token);
  check("the 51st is 429 AI_QUOTA_EXCEEDED and the quota reads 50/50", is(fiftyFirst, 429, "AI_QUOTA_EXCEEDED") && quotaFull.data.usedLast24h === 50 && quotaFull.data.dailyLimit === 50, { fiftyFirst: fiftyFirst.data, quota: quotaFull.data });
  check("Q&A does not consume the GENERATE_RESOURCE quota", is(resourceQuota, 200) && resourceQuota.data.purpose === "GENERATE_RESOURCE" && resourceQuota.data.usedLast24h === 0, resourceQuota.data);

  // ---------- thread limits, class and lesson re-checks ----------
  const full = (await newThread(owner.token, { classId: ownClass.id, lessonId: ownLesson.id })).data;
  await db.promptMessage.createMany({ data: Array.from({ length: 199 }, (_, i) => ({ threadId: full.id, role: i % 2 ? "AI" : "TEACHER", body: `tin ${i}`, status: i % 2 ? "SUCCEEDED" : null, createdAt: new Date(Date.now() - 600_000 + i) })) });
  const overflow = await ask(owner.token, full.id, { question: "câu thứ 101" });
  check("199 messages + 1 question is 409 THREAD_FULL", is(overflow, 409, "THREAD_FULL"), overflow.data);
  const archivedLater = (await newThread(owner.token, { classId: laterArchived.id, lessonId: ownLesson.id })).data;
  await db.classroom.update({ where: { id: laterArchived.id }, data: { status: "ARCHIVED", archivedAt: new Date() } });
  const askArchived = await ask(owner.token, archivedLater.id);
  check("a class archived after thread creation is 409 CLASS_ARCHIVED", is(askArchived, 409, "CLASS_ARCHIVED"), askArchived.data);
  const withdrawn = (await newThread(owner.token, { classId: ownClass.id, lessonId: withdrawnLesson.id })).data;
  await db.lesson.update({ where: { id: withdrawnLesson.id }, data: { authorId: outsider.id } });
  const askWithdrawn = await ask(owner.token, withdrawn.id);
  check("a lesson withdrawn after thread creation is 400 LESSON_NOT_AVAILABLE", is(askWithdrawn, 400, "LESSON_NOT_AVAILABLE"), askWithdrawn.data);

  // ---------- prompt deletion keeps threads ----------
  const prompt = await api("/me/prompts", "POST", owner.token, { purpose: "GENERATE_RESOURCE", title: `${prefix} prompt`, body: "Tạo {so_muc} câu hỏi về {bai_hoc}" });
  const attached = (await newThread(owner.token, { classId: ownClass.id, lessonId: ownLesson.id, promptId: prompt.data.id })).data;
  const filtered = await api(`/me/prompt-threads?promptId=${prompt.data.id}`, "GET", owner.token);
  check("?promptId= lists the attached thread only", filtered.data.threads.length === 1 && filtered.data.threads[0].id === attached.id, filtered.data);
  const attachedAsk = await ask(owner.token, attached.id, { question: "Cho prompt này" });
  await settled(owner.token, attached.id, attachedAsk.data.aiMessage.id);
  check("the attached prompt's purpose travels in request and snapshot", (await db.aiJob.findUnique({ where: { id: attachedAsk.data.aiMessage.aiJobId } })).inputSnapshot.promptPurpose === "GENERATE_RESOURCE");
  await api(`/me/prompts/${prompt.data.id}`, "DELETE", owner.token);
  const orphan = await api(`/me/prompt-threads/${attached.id}`, "GET", owner.token);
  check("deleting the prompt leaves its thread with promptId = null and its messages", is(orphan, 200) && orphan.data.promptId === null && orphan.data.messages.length === 2, orphan.data);

  // ---------- class job routes never expose a Q&A job ----------
  const base = `/classes/${ownClass.id}/ai-jobs/${happyJobId}`;
  for (const [method, path, body, headers] of [
    ["GET", base], ["POST", `${base}/cancel`], ["POST", `${base}/items/x/decisions`, { decision: "ACCEPTED" }],
    ["POST", `${base}/materialize`, { title: "x" }, { "Idempotency-Key": randomUUID() }], ["POST", `${base}/items/x/apply`, undefined, { "Idempotency-Key": randomUUID() }],
  ]) {
    const res = await api(path, method, owner.token, body, headers);
    check(`class route ${method} ${path.replace(happyJobId, ":jobId").replace(ownClass.id, ":id")} answers 404 for a Q&A job`, res.status === 404, res.data);
  }
  const listed = await api(`/classes/${ownClass.id}/ai-jobs?purpose=TEACHER_PROMPT_ASSIST`, "GET", owner.token);
  check("the class job list rejects purpose=TEACHER_PROMPT_ASSIST with 400", is(listed, 400), listed.data);

  // ---------- access ----------
  const missing = await api(`/me/prompt-threads/${prefix}-missing`, "GET", outsider.token);
  for (const [method, path, payload, headers] of [
    ["GET", `/me/prompt-threads/${threadId}`], ["PATCH", `/me/prompt-threads/${threadId}`, { title: "x" }], ["DELETE", `/me/prompt-threads/${threadId}`],
    ["POST", `/me/prompt-threads/${threadId}/estimate`], ["POST", `/me/prompt-threads/${threadId}/messages`, { question: "x", confirmedCredits: 1 }, { "Idempotency-Key": randomUUID() }],
    ["POST", `/me/prompt-threads/${threadId}/messages/${first.data.aiMessage.id}/cancel`],
  ]) {
    const res = await api(path, method, outsider.token, payload, headers);
    check(`another teacher gets 404 THREAD_NOT_FOUND on ${method} ${path.replace(threadId, ":id").replace(first.data.aiMessage.id, ":messageId")}`, is(res, 404, "THREAD_NOT_FOUND") && isDeepStrictEqual(res.data, missing.data), res.data);
  }
  check("the outsider's list is empty of the owner's threads", !(await api("/me/prompt-threads", "GET", outsider.token)).data.threads.some((t) => t.id === threadId));
  for (const [who, actor] of [["student", student], ["parent", parent], ["admin", admin]])
    for (const [method, path, payload] of [["GET", "/me/prompt-threads"], ["POST", "/me/prompt-threads", { classId: ownClass.id, lessonId: ownLesson.id }], ["GET", `/me/prompt-threads/${threadId}`], ["DELETE", "/me/prompt-threads"]]) {
      const res = await api(path, method, actor.token, payload);
      check(`${who} gets 403 on ${method} ${path.replace(threadId, ":id")}`, is(res, 403, "FORBIDDEN"), res.data);
    }

  // ---------- retention sweep ----------
  const oldThread = (await newThread(owner.token, { classId: ownClass.id, lessonId: ownLesson.id })).data;
  const keptThread = (await newThread(owner.token, { classId: ownClass.id, lessonId: ownLesson.id })).data;
  const ancient = new Date(Date.now() - (aiConfig.promptThreadRetentionDays + 1) * 24 * 3600_000);
  const oldJob = await db.aiJob.create({ data: jobRow(ownClass.id, owner.id, ownLesson.id, { request: { purpose: "TEACHER_PROMPT_ASSIST", itemCount: 1, question: "rất cũ", promptDraft: "nháp cũ" }, inputSnapshot: { question: "rất cũ", promptDraft: "nháp cũ", history: [{ role: "TEACHER", body: "xưa" }] }, createdAt: ancient }) });
  await db.promptMessage.createMany({ data: [
    { threadId: oldThread.id, role: "TEACHER", body: "rất cũ", createdAt: ancient },
    { threadId: oldThread.id, role: "AI", body: "đáp cũ", status: "SUCCEEDED", aiJobId: oldJob.id, createdAt: new Date(ancient.getTime() + 1) },
    { threadId: keptThread.id, role: "TEACHER", body: "rất cũ", createdAt: ancient },
    { threadId: keptThread.id, role: "TEACHER", body: "mới", createdAt: new Date() },
  ] });
  const swept = await threadsHere.retentionSweep(new Date());
  const redactedOld = await db.aiJob.findUnique({ where: { id: oldJob.id } });
  check("retention deletes old messages, redacts their job and deletes the thread left empty", swept.messagesDeleted >= 3 && !(await db.promptThread.findUnique({ where: { id: oldThread.id } })) && redactedOld.request.question === "[deleted]" && redactedOld.inputSnapshot.history[0].body === "[deleted]", { swept, request: redactedOld.request });
  check("retention keeps a thread with newer messages and the newer message", (await db.promptMessage.count({ where: { threadId: keptThread.id } })) === 1 && !!(await db.promptThread.findUnique({ where: { id: keptThread.id } })));

  // ---------- delete all ----------
  const outsiderThread = (await newThread(outsider.token, { classId: foreignClass.id, lessonId: foreignLesson.id })).data;
  const mine = await db.promptThread.count({ where: { ownerId: owner.id } });
  const removeAll = await api("/me/prompt-threads", "DELETE", owner.token);
  const event = await db.auditLog.findFirst({ where: { actorId: owner.id, action: "PROMPT_THREADS_DELETED" }, orderBy: { createdAt: "desc" } });
  check("delete all answers 204, removes every own thread and writes PROMPT_THREADS_DELETED { count } only", removeAll.status === 204 && (await db.promptThread.count({ where: { ownerId: owner.id } })) === 0 && event?.after?.count === mine && Object.keys(event.after).join() === "count", event?.after);
  check("delete all leaves other teachers' threads", !!(await db.promptThread.findUnique({ where: { id: outsiderThread.id } })));
  check("no Q&A message is left PENDING or RUNNING for a terminal job", (await db.$queryRaw`SELECT count(*)::int AS n FROM "PromptMessage" m JOIN "AiJob" j ON j.id = m."aiJobId" WHERE m.status IN ('PENDING','RUNNING') AND j.status IN ('SUCCEEDED','FAILED','CANCELLED')`)[0].n === 0);

  console.log(`\nTAI-08 P2 integration: ${passed} checks passed`);
} finally {
  // Threads and prompts hold no ledger rows: remove them. Jobs, credit transactions and users stay for reconciliation.
  await db.promptThread.deleteMany({ where: { ownerId: { in: users } } }).catch(() => undefined);
  await db.teacherPrompt.deleteMany({ where: { ownerId: { in: users } } }).catch(() => undefined);
  await db.$disconnect();
}
