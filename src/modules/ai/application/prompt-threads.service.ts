import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from "@nestjs/common";
import { audit, type AuditActor } from "../../../common/audit";
import { idempotent, readIdempotencyKey, TX_LIMITS } from "../../../common/idempotency";
import { Db } from "../../../db/db";
import { ownedClass } from "../../classes/application/class-access";
import { classArchived, lock } from "../../classes/application/class-common";
import { assertClassLesson, lessonNotAvailable } from "../../classes/application/class-lesson";
import type { AiConfig } from "./ai-config";
import { cancelAiJob } from "./ai-job-cancel";
import { aiJobNotCancellable, aiProviderNotConfigured, aiQuotaExceeded, idempotencyKeyRequired, PROMPT_ASSIST_PURPOSE } from "./ai-job-contract";
import { runnerActive } from "./ai-job-runner";
import { AI_CONFIG, AI_PROVIDER, type AiProvider } from "./ai-provider";
import { DAY_MS, promptAssistLimits, quotaUsage } from "./ai-quota";
import { confirmedCreditsRequired } from "./credits-contract";
import { AiCreditsService } from "./credits.service";
import { loadLessonSource, loadOutcomeStatements } from "./lesson-source";
import {
  buildPromptAssistHistory,
  buildPromptAssistRequest,
  buildPromptAssistSnapshot,
  needsRedaction,
  redactPromptAssistRequest,
  redactPromptAssistSnapshot,
} from "./prompt-assist";
import { PROMPT_ASSIST_OUTPUT_VERSION, PROMPT_ASSIST_PROMPT_VERSION } from "./prompt-assist-prompt";
import { knownIdentityFindings, personalDataFindings, type PromptKnownIdentity } from "./prompt-lint";
import {
  askBody,
  autoTitle,
  createThreadBody,
  DEFAULT_THREAD_TITLE,
  listThreadsQuery,
  MAX_MESSAGES_PER_THREAD,
  MAX_THREADS_PER_TEACHER,
  messageNotFound,
  qaContainsPersonalData,
  renameThreadBody,
  threadFull,
  threadLimitReached,
  threadNotFound,
  toMessageView,
  toThreadSummary,
  toThreadView,
} from "./prompt-threads-contract";
import type { TeacherPromptPurpose } from "./prompt-variables";
import { promptNotFound } from "./prompts-contract";

const PURPOSE = PROMPT_ASSIST_PURPOSE;
const ACTIVE = ["PENDING", "RUNNING"];
const TERMINAL = new Set(["SUCCEEDED", "FAILED", "CANCELLED"]);
/** The watchdog runs every minute (and inside the daily retention sweep and once at API start). */
export const WATCHDOG_INTERVAL_MS = 60_000;
const RETENTION_BATCH = 200;
const messageOrder = [{ createdAt: "asc" as const }, { id: "asc" as const }];

/** Display names and usernames of the students enrolled (approved or pending) in a class: PL-08 input, never stored or sent. */
export async function loadClassIdentities(db: any, classId: string): Promise<PromptKnownIdentity[]> {
  const members: Array<{ studentId: string }> = await db.enrollment.findMany({ where: { classId, status: { in: ["approved", "pending"] } }, select: { studentId: true } });
  const ids = [...new Set(members.map((m) => m.studentId))];
  if (ids.length === 0) return [];
  return db.user.findMany({ where: { id: { in: ids } }, select: { fullName: true, username: true } });
}

/**
 * TAI-08 P2 Q&A threads (TAI8-T5). Threads are private: every :id route looks the row up by id AND owner, so another
 * teacher's thread answers the same 404 THREAD_NOT_FOUND as a missing one. Each question is one TEACHER_PROMPT_ASSIST
 * AiJob created in the message transaction and processed by the ordinary runner; the AI message mirrors the job status
 * on every transition, so a thread never shows PENDING for a terminal job ("no stuck message"):
 * creation answers 503 when this process runs no runner, and a watchdog fails a job still PENDING after
 * PROMPT_ASSIST_MAX_PENDING_MS with RUNNER_UNAVAILABLE and a refund.
 */
@Injectable()
export class PromptThreadsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger("PromptThreads");
  private timers: NodeJS.Timeout[] = [];

  constructor(
    @Inject(Db) private db: Db,
    @Inject(AI_CONFIG) private config: AiConfig,
    @Inject(AI_PROVIDER) private provider: AiProvider | null,
    @Optional() @Inject(AiCreditsService) private credits?: AiCreditsService,
  ) {}

  /** TAI-05: credits apply only while AI_CREDITS_ENABLED=true. */
  private get creditsOn() {
    return !!this.credits?.enabled;
  }

  /** Retention sweep (with the watchdog) at API start, the watchdog every minute, the retention sweep daily. */
  onModuleInit() {
    const run = (name: string, work: () => Promise<unknown>) => void work().catch((error) => this.logger.warn(`${name} failed: ${(error as Error).name}`));
    run("retention sweep", () => this.retentionSweep());
    this.timers.push(setInterval(() => run("watchdog", () => this.watchdog()), WATCHDOG_INTERVAL_MS).unref());
    this.timers.push(setInterval(() => run("retention sweep", () => this.retentionSweep()), DAY_MS).unref());
  }

  onModuleDestroy() {
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
  }

  // ---------- threads ----------

  async list(req: any, rawQuery: unknown) {
    const query = listThreadsQuery.parse(rawQuery ?? {});
    const rows = await this.db.promptThread.findMany({
      where: { ownerId: req.user.sub, ...(query.promptId ? { promptId: query.promptId } : {}) },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      take: MAX_THREADS_PER_TEACHER,
    });
    const last = await Promise.all(
      rows.map((row: any) =>
        this.db.promptMessage.findFirst({ where: { threadId: row.id, NOT: { body: "" } }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { body: true } }),
      ),
    );
    return { threads: rows.map((row: any, index: number) => toThreadSummary(row, (last[index] as { body: string } | null)?.body ?? null)) };
  }

  /** 403 CLASS_ACCESS_DENIED, 409 CLASS_ARCHIVED, 400 LESSON_NOT_AVAILABLE, 404 PROMPT_NOT_FOUND, 409 THREAD_LIMIT_REACHED. */
  async create(req: any, raw: unknown) {
    const input = createThreadBody.parse(raw);
    const ownerId = req.user.sub as string;
    const classroom = await ownedClass(this.db, input.classId, req.user);
    if (classroom.status !== "ACTIVE") throw classArchived();
    await assertClassLesson(this.db, input.lessonId, ownerId);
    if (input.promptId && !(await this.db.teacherPrompt.findFirst({ where: { id: input.promptId, ownerId }, select: { id: true } }))) throw promptNotFound();
    return this.db.$transaction(async (tx: any) => {
      await lock(tx, `prompt-threads:${ownerId}`);
      if ((await tx.promptThread.count({ where: { ownerId } })) >= MAX_THREADS_PER_TEACHER) throw threadLimitReached();
      const row = await tx.promptThread.create({
        data: { ownerId, classId: input.classId, lessonId: input.lessonId, promptId: input.promptId ?? null, title: input.title ?? DEFAULT_THREAD_TITLE },
      });
      return toThreadView(row);
    }, TX_LIMITS);
  }

  /** The thread and its messages, oldest first. The client polls this every 1.5 s while an AI message is PENDING/RUNNING. */
  async get(id: string, req: any) {
    const thread = await this.own(this.db, id, req.user.sub);
    const messages = await this.db.promptMessage.findMany({ where: { threadId: id }, orderBy: messageOrder });
    const failedJobIds = messages.filter((m: any) => m.role === "AI" && m.status === "FAILED" && m.aiJobId).map((m: any) => m.aiJobId as string);
    const failures = failedJobIds.length
      ? await this.db.aiJob.findMany({ where: { id: { in: failedJobIds } }, select: { id: true, failureCode: true } })
      : [];
    const codes = new Map<string, string | null>(failures.map((job: any) => [job.id, job.failureCode]));
    return { ...toThreadView(thread), messages: messages.map((m: any) => toMessageView(m, m.aiJobId ? codes.get(m.aiJobId) ?? null : null)) };
  }

  async rename(id: string, req: any, raw: unknown) {
    const input = renameThreadBody.parse(raw);
    await this.own(this.db, id, req.user.sub);
    const row = await this.db.promptThread.update({ where: { id }, data: { title: input.title } });
    return toThreadView(row);
  }

  async remove(id: string, req: any) {
    await this.own(this.db, id, req.user.sub);
    await this.deleteThread(id, req.user);
  }

  /** Deletes every thread of the caller (one transaction per thread) and writes one PROMPT_THREADS_DELETED { count }. */
  async removeAll(req: any) {
    const ownerId = req.user.sub as string;
    const threads: Array<{ id: string }> = await this.db.promptThread.findMany({ where: { ownerId }, select: { id: true } });
    let count = 0;
    for (const thread of threads) if (await this.deleteThread(thread.id, req.user)) count++;
    await audit(this.db, { actor: req.user, action: "PROMPT_THREADS_DELETED", targetType: "User", targetId: ownerId, after: { count } });
  }

  /** Same shape as POST classes/:id/ai-jobs/estimate, priced with requestedCount = 1. */
  async estimate(id: string, req: any) {
    const ownerId = req.user.sub as string;
    const thread = await this.own(this.db, id, ownerId);
    await ownedClass(this.db, thread.classId, req.user);
    if (!this.creditsOn) return { enabled: false, credits: 0, pricingVersion: null, available: 0 };
    await this.credits!.ensureStarter(ownerId);
    const quote = await this.credits!.quote(this.db, PURPOSE, 1);
    const account = await this.db.creditAccount.findFirst({ where: { kind: "TEACHER_AVAILABLE", ownerId }, select: { balance: true } });
    return { enabled: true, credits: quote.credits, pricingVersion: quote.price.version, available: account?.balance ?? 0 };
  }

  // ---------- messages ----------

  /**
   * One question = TEACHER message + TEACHER_PROMPT_ASSIST AiJob + AI message (PENDING), in one transaction with the
   * Idempotency-Key claim (same key and body replays; another body is 409 IDEMPOTENCY_KEY_REUSED). Inside: class still
   * owned and active, lesson still available, PL-01/PL-02/PL-08 on question and draft, runner active, thread lock and
   * count + 2 <= 200, quota under the per-actor/per-purpose lock, credits confirm + reserve.
   */
  async ask(threadId: string, req: any, raw: unknown) {
    const body = askBody.parse(raw);
    const key = readIdempotencyKey(req);
    if (!key) throw idempotencyKeyRequired();
    const ownerId = req.user.sub as string;
    await this.own(this.db, threadId, ownerId);
    const credits = this.creditsOn ? this.credits! : null;
    if (credits && body.confirmedCredits === undefined) throw confirmedCreditsRequired();
    const ctx = {
      actorId: ownerId,
      key,
      scope: `POST me/prompt-threads/${threadId}/messages`,
      payload: { question: body.question, promptDraft: body.promptDraft, confirmedCredits: credits ? body.confirmedCredits : undefined },
    };
    if (credits) await credits.ensureStarter(ownerId);
    return idempotent(this.db, ctx, async (tx: any) => {
      const thread = await this.own(tx, threadId, ownerId);
      const classroom = await ownedClass(tx, thread.classId, req.user);
      if (classroom.status !== "ACTIVE") throw classArchived();
      await assertClassLesson(tx, thread.lessonId, ownerId);
      const identities = await loadClassIdentities(tx, thread.classId);
      assertNoPersonalData("question", body.question, identities);
      assertNoPersonalData("promptDraft", body.promptDraft, identities);
      if (!runnerActive(this.config, this.provider) || !this.config.provider || !this.config.model) throw aiProviderNotConfigured();

      await lock(tx, `prompt-thread:${threadId}`);
      const count: number = await tx.promptMessage.count({ where: { threadId } });
      if (count + 2 > MAX_MESSAGES_PER_THREAD) throw threadFull();
      await lock(tx, `ai-quota:${ownerId}:${PURPOSE}`);
      const usage = await quotaUsage(tx, ownerId, PURPOSE, this.config, new Date(), promptAssistLimits(this.config));
      if (usage.usedLast24h >= usage.dailyLimit || (usage.concurrencyLimit !== null && usage.activeJobs >= usage.concurrencyLimit))
        throw aiQuotaExceeded(PURPOSE, usage.resetsAt ?? new Date(Date.now() + DAY_MS));
      const quote = credits ? await credits.confirm(tx, PURPOSE, 1, body.confirmedCredits!) : null;

      const lesson = await loadLessonSource(tx, thread.lessonId);
      if (!lesson) throw lessonNotAvailable();
      const subject = await tx.lesson.findUnique({ where: { id: thread.lessonId }, select: { subject: { select: { name: true } } } });
      const statements = await loadOutcomeStatements(tx, lesson, null);
      const prior = await tx.promptMessage.findMany({ where: { threadId }, orderBy: messageOrder, select: { role: true, body: true, suggestedPrompt: true, status: true } });
      const prompt = thread.promptId ? await tx.teacherPrompt.findFirst({ where: { id: thread.promptId, ownerId }, select: { purpose: true } }) : null;
      const promptPurpose = (prompt?.purpose ?? null) as TeacherPromptPurpose | null;
      const { snapshot, digest } = buildPromptAssistSnapshot({ ...lesson, subject: subject?.subject?.name ?? null }, statements, {
        promptPurpose, history: buildPromptAssistHistory(prior), question: body.question, promptDraft: body.promptDraft,
      });
      const request = buildPromptAssistRequest({ threadId, lessonId: thread.lessonId, question: body.question, promptDraft: body.promptDraft, promptPurpose });

      // Explicit instants: both rows share one transaction (one now()), and the question must sort before its answer.
      const at = new Date();
      const teacherMessage = await tx.promptMessage.create({
        data: { threadId, role: "TEACHER", body: body.question, suggestedPrompt: null, aiJobId: null, status: null, createdAt: at },
      });
      const job = await tx.aiJob.create({
        data: {
          classId: thread.classId, actorId: ownerId, purpose: PURPOSE, targetKind: null, lessonId: thread.lessonId,
          request, inputSnapshot: snapshot, inputDigest: digest,
          promptVersion: PROMPT_ASSIST_PROMPT_VERSION, outputSchemaVersion: PROMPT_ASSIST_OUTPUT_VERSION,
          provider: this.config.provider!, model: this.config.model!,
          ...(quote ? { pricingVersionId: quote.price.id, estimatedCredits: quote.credits } : {}),
        },
      });
      if (quote) await credits!.reserve(tx, { jobId: job.id, actorId: ownerId, credits: quote.credits, pricingVersionId: quote.price.id });
      const aiMessage = await tx.promptMessage.create({
        data: { threadId, role: "AI", body: "", suggestedPrompt: null, aiJobId: job.id, status: "PENDING", createdAt: new Date(at.getTime() + 1) },
      });
      const retitle = count === 0 && thread.title === DEFAULT_THREAD_TITLE ? { title: autoTitle(body.question) } : {};
      await tx.promptThread.update({ where: { id: threadId }, data: { updatedAt: at, ...retitle } });
      await audit(tx, {
        actor: req.user, action: "ai_job.create", targetType: "AiJob", targetId: job.id,
        after: { classId: thread.classId, purpose: PURPOSE, lessonId: thread.lessonId, itemCount: 1, promptVersion: job.promptVersion, model: job.model },
      });
      return { teacherMessage: toMessageView(teacherMessage), aiMessage: toMessageView(aiMessage) };
    });
  }

  /** PENDING/RUNNING answer -> CANCELLED (refund included) through the shared cancelAiJob, after the thread ownership check. */
  async cancelMessage(threadId: string, messageId: string, req: any) {
    const ownerId = req.user.sub as string;
    await this.own(this.db, threadId, ownerId);
    for (let attempt = 0; attempt < 3; attempt++) {
      const message = await this.db.promptMessage.findFirst({ where: { id: messageId, threadId, role: "AI" } });
      if (!message?.aiJobId) throw messageNotFound();
      const job = await this.db.aiJob.findFirst({ where: { id: message.aiJobId, actorId: ownerId, purpose: PURPOSE }, select: { status: true } });
      if (!job) throw messageNotFound();
      if (job.status === "CANCELLED") return this.messageView(messageId);
      if (TERMINAL.has(job.status)) throw aiJobNotCancellable();
      const aiJobId = message.aiJobId;
      const cancelled = await this.db.$transaction((tx: any) => cancelAiJob(tx, this.credits, { id: aiJobId, fromStatus: job.status, purpose: PURPOSE }, req.user), TX_LIMITS);
      if (cancelled) return this.messageView(messageId);
      // The runner moved the job between our read and update; read again.
    }
    throw aiJobNotCancellable();
  }

  // ---------- watchdog and retention ----------

  /**
   * Fails every TEACHER_PROMPT_ASSIST job still PENDING PROMPT_ASSIST_MAX_PENDING_MS after creation (no runner picked it
   * up) with failureCode RUNNER_UNAVAILABLE, a full refund and the message FAILED, in one transaction per job. The
   * conditional update makes it safe against a runner claiming the job at the same moment.
   */
  async watchdog(now = new Date()) {
    const cutoff = new Date(now.getTime() - this.config.promptAssistMaxPendingMs);
    const stale: Array<{ id: string }> = await this.db.aiJob.findMany({
      where: { purpose: PURPOSE, status: "PENDING", createdAt: { lt: cutoff } },
      orderBy: { createdAt: "asc" },
      select: { id: true },
      take: 100,
    });
    let failed = 0;
    for (const job of stale) {
      const done = await this.db.$transaction(async (tx: any) => {
        const result = await tx.aiJob.updateMany({
          where: { id: job.id, status: "PENDING" },
          data: { status: "FAILED", failureCode: "RUNNER_UNAVAILABLE", completedAt: now, leaseUntil: null },
        });
        if (result.count !== 1) return false;
        const settled = this.credits ? await this.credits.finalize(tx, job.id, { kind: "REFUND" }) : {};
        await tx.promptMessage.updateMany({ where: { aiJobId: job.id }, data: { status: "FAILED" } });
        await audit(tx, {
          actor: null, action: "ai_job.complete", targetType: "AiJob", targetId: job.id,
          after: { status: "FAILED", failureCode: "RUNNER_UNAVAILABLE", validCount: 0, droppedCount: 0, ...settled },
        });
        return true;
      }, TX_LIMITS);
      if (done) failed++;
    }
    return failed;
  }

  /**
   * Daily sweep: the watchdog, then every PromptMessage older than PROMPT_THREAD_RETENTION_DAYS is deleted (its job
   * cancelled if somehow still active, and redacted), and threads left empty by this sweep are deleted. A thread that
   * never had messages is kept.
   */
  async retentionSweep(now = new Date()) {
    const failedPending = await this.watchdog(now);
    const cutoff = new Date(now.getTime() - this.config.promptThreadRetentionDays * DAY_MS);
    let messagesDeleted = 0;
    let threadsDeleted = 0;
    for (let round = 0; round < 1000; round++) {
      const old: Array<{ id: string; threadId: string; aiJobId: string | null }> = await this.db.promptMessage.findMany({
        where: { createdAt: { lt: cutoff } },
        orderBy: messageOrder,
        select: { id: true, threadId: true, aiJobId: true },
        take: RETENTION_BATCH,
      });
      if (old.length === 0) break;
      threadsDeleted += await this.db.$transaction(async (tx: any) => {
        await this.cancelAndRedact(tx, old.flatMap((m) => (m.aiJobId ? [m.aiJobId] : [])), null);
        await tx.promptMessage.deleteMany({ where: { id: { in: old.map((m) => m.id) } } });
        let emptied = 0;
        for (const threadId of new Set(old.map((m) => m.threadId))) {
          if ((await tx.promptMessage.count({ where: { threadId } })) > 0) continue;
          emptied += (await tx.promptThread.deleteMany({ where: { id: threadId } })).count;
        }
        return emptied;
      }, TX_LIMITS);
      messagesDeleted += old.length;
      if (old.length < RETENTION_BATCH) break;
    }
    return { failedPending, messagesDeleted, threadsDeleted };
  }

  // ---------- helpers ----------

  private async own(db: any, id: string, ownerId: string) {
    const row = await db.promptThread.findFirst({ where: { id, ownerId } });
    if (!row) throw threadNotFound();
    return row;
  }

  private async messageView(messageId: string) {
    const message = await this.db.promptMessage.findUnique({ where: { id: messageId } });
    if (!message) throw messageNotFound();
    return toMessageView(message);
  }

  /**
   * One transaction: cancel (with refund) every active Q&A job of the thread through the shared cancelAiJob, redact all
   * of its jobs, delete the messages and the thread. Returns false when the thread was already gone.
   */
  private async deleteThread(threadId: string, actor: AuditActor) {
    return this.db.$transaction(async (tx: any) => {
      await lock(tx, `prompt-thread:${threadId}`);
      if (!(await tx.promptThread.findFirst({ where: { id: threadId }, select: { id: true } }))) return false;
      const linked: Array<{ aiJobId: string | null }> = await tx.promptMessage.findMany({ where: { threadId, role: "AI" }, select: { aiJobId: true } });
      await this.cancelAndRedact(tx, linked.flatMap((m) => (m.aiJobId ? [m.aiJobId] : [])), actor);
      await tx.promptMessage.deleteMany({ where: { threadId } });
      await tx.promptThread.deleteMany({ where: { id: threadId } });
      return true;
    }, TX_LIMITS);
  }

  /**
   * Cancels the active ones among `jobIds` (refund included; a job the runner moved meanwhile is re-read once) and
   * replaces request.question / promptDraft and inputSnapshot.question / promptDraft / history[].body with "[deleted]".
   * inputDigest, tokens and credit columns stay, so the ledger and audit stay consistent.
   */
  private async cancelAndRedact(tx: any, jobIds: string[], actor: AuditActor) {
    if (jobIds.length === 0) return;
    const jobs = await tx.aiJob.findMany({ where: { id: { in: jobIds }, purpose: PURPOSE }, select: { id: true, status: true, request: true, inputSnapshot: true } });
    for (const job of jobs) {
      let status: string | undefined = job.status;
      for (let attempt = 0; attempt < 2 && status && ACTIVE.includes(status); attempt++) {
        if (await cancelAiJob(tx, this.credits, { id: job.id, fromStatus: status, purpose: PURPOSE }, actor)) break;
        status = (await tx.aiJob.findUnique({ where: { id: job.id }, select: { status: true } }))?.status;
      }
      if (needsRedaction(job.request, job.inputSnapshot))
        await tx.aiJob.update({ where: { id: job.id }, data: { request: redactPromptAssistRequest(job.request), inputSnapshot: redactPromptAssistSnapshot(job.inputSnapshot) } });
    }
  }
}

/** PL-01/PL-02 then PL-08 on one Q&A field: 400 PROMPT_CONTAINS_PERSONAL_DATA with the first match (never its text). */
function assertNoPersonalData(field: "question" | "promptDraft", text: string, identities: PromptKnownIdentity[]) {
  if (!text) return;
  const [first] = [...personalDataFindings(text), ...knownIdentityFindings(text, identities)].sort((a, b) => a.start - b.start);
  if (first) throw qaContainsPersonalData(field, first);
}
