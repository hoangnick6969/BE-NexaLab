import { Inject, Injectable } from "@nestjs/common";
import { TX_LIMITS } from "../../../common/idempotency";
import { Db } from "../../../db/db";
import { ownedClass } from "../../classes/application/class-access";
import { classArchived, lock } from "../../classes/application/class-common";
import { assertClassLesson, lessonNotAvailable } from "../../classes/application/class-lesson";
import { aiJobNotFound } from "./ai-job-contract";
import { GENERATE_ASSESSMENT_PROMPT_VERSION } from "./assessment-blueprint";
import { GENERATE_RESOURCE_PROMPT_VERSION } from "./generate-resource-prompt";
import { LAB_CHALLENGE_PROMPT_VERSION } from "./lab-challenge-contract";
import { lintPrompt, personalDataFindings } from "./prompt-lint";
import { MAX_RESOLVED_LENGTH, resolvePrompt, type PromptResolveContext, type TeacherPromptPurpose } from "./prompt-variables";
import {
  createPromptBody,
  DUPLICATE_SUFFIX,
  KEPT_PROMPT_VERSIONS,
  listPromptsQuery,
  MAX_ACTIVE_PROMPTS,
  parsePromptDefaults,
  PROMPT_TEMPLATE_SUMMARIES,
  PROMPT_TITLE_MAX,
  promptContainsPersonalData,
  promptLimitReached,
  promptNotFound,
  promptRunBody,
  promptRunPurposeMismatch,
  promptTitleKey,
  promptTitleTaken,
  promptTooLongResolved,
  promptUnknownVariable,
  promptVersionConflict,
  promptVersionNotFound,
  RESOLVE_BODY,
  restorePromptBody,
  toPromptSummary,
  toPromptVersionView,
  toPromptView,
  updatePromptBody,
  versionParam,
} from "./prompts-contract";

const PROMPT_VERSIONS: Record<TeacherPromptPurpose, string> = {
  GENERATE_RESOURCE: GENERATE_RESOURCE_PROMPT_VERSION,
  GENERATE_ASSESSMENT: GENERATE_ASSESSMENT_PROMPT_VERSION,
  DRAFT_LAB_CHALLENGE: LAB_CHALLENGE_PROMPT_VERSION,
};

/** Key-order independent JSON text, so `{a,b}` and `{b,a}` defaults are the same content (no new version). */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value ?? null);
}

/** A unique violation names the index somewhere in `meta` (shape differs between the engine and driver adapters). */
function uniqueTarget(error: unknown) {
  try {
    return JSON.stringify((error as { meta?: unknown }).meta ?? {});
  } catch {
    return "";
  }
}

/**
 * TAI-08 P1 prompt library (TAI8-T2). Prompts are private: every :id route looks the row up by id AND owner, so another
 * teacher's prompt answers the same 404 PROMPT_NOT_FOUND as a missing one. Title-changing writes run under the advisory
 * lock `prompt-owner:<ownerId>` (which also serializes the 200-prompt limit). Titles compare by `titleKey`
 * (promptTitleKey: trim, collapsed whitespace, NFC, Vietnamese lower case), written on every title write; the partial unique
 * index "TeacherPrompt_owner_titleKey_active" is the database backstop and maps to 409 PROMPT_TITLE_TAKEN.
 * Prompt CRUD is private authoring and is not audited (implementation-contract.md "Audit").
 */
@Injectable()
export class PromptsService {
  // Explicit token: the tsx dev runtime emits no decorator metadata.
  constructor(@Inject(Db) private db: Db) {}

  async list(req: any, rawQuery: unknown) {
    const query = listPromptsQuery.parse(rawQuery ?? {});
    const where: Record<string, unknown> = { ownerId: req.user.sub, archivedAt: query.archived ? { not: null } : null };
    if (query.purpose) where.purpose = query.purpose;
    if (query.q) where.OR = [{ title: { contains: query.q, mode: "insensitive" } }, { body: { contains: query.q, mode: "insensitive" } }];
    const rows = await this.db.teacherPrompt.findMany({ where, orderBy: [{ pinned: "desc" }, { updatedAt: "desc" }, { id: "desc" }], take: 500 });
    return { prompts: rows.map(toPromptSummary) };
  }

  async create(req: any, raw: unknown) {
    const input = createPromptBody.parse(raw);
    this.assertNoPersonalData(input.body);
    const ownerId = req.user.sub as string;
    return this.transaction(async (tx) => {
      await lock(tx, `prompt-owner:${ownerId}`);
      await this.assertCapacity(tx, ownerId);
      if (await this.titleInUse(tx, ownerId, input.title)) throw promptTitleTaken();
      return toPromptView(await this.insert(tx, ownerId, input.purpose, input.title, input.body, input.defaults));
    });
  }

  async get(id: string, req: any) {
    return toPromptView(await this.own(this.db, id, req.user.sub));
  }

  /**
   * expectedVersion must equal the current version (else 409 PROMPT_VERSION_CONFLICT). A change of title, body or
   * defaults writes version + 1 in the same transaction; `pinned` alone writes no version.
   */
  async update(id: string, req: any, raw: unknown) {
    const input = updatePromptBody.parse(raw);
    const ownerId = req.user.sub as string;
    const current = await this.own(this.db, id, ownerId);
    if (input.body !== undefined) this.assertNoPersonalData(input.body);
    const defaults = input.defaults !== undefined ? parsePromptDefaults(current.purpose, input.defaults) : undefined;
    return this.transaction(async (tx) => {
      if (input.title !== undefined) await lock(tx, `prompt-owner:${ownerId}`);
      const row = await this.own(tx, id, ownerId);
      if (row.version !== input.expectedVersion) throw promptVersionConflict(row.version);
      const next = { title: input.title ?? row.title, body: input.body ?? row.body, defaults: defaults ?? (row.defaults as Record<string, unknown>) };
      const changed = next.title !== row.title || next.body !== row.body || stableJson(next.defaults) !== stableJson(row.defaults);
      if (input.title !== undefined && !row.archivedAt && (await this.titleInUse(tx, ownerId, next.title, id))) throw promptTitleTaken();
      const data: Record<string, unknown> = {};
      if (input.pinned !== undefined && input.pinned !== row.pinned) data.pinned = input.pinned;
      if (changed) Object.assign(data, next, { titleKey: promptTitleKey(next.title), version: row.version + 1 });
      if (Object.keys(data).length === 0) return toPromptView(row);
      const updated = await tx.teacherPrompt.updateMany({ where: { id, ownerId, version: input.expectedVersion }, data });
      if (updated.count !== 1) throw promptVersionConflict(row.version);
      if (changed) await this.writeVersion(tx, id, row.version + 1, next);
      return toPromptView(await this.own(tx, id, ownerId));
    });
  }

  /** New prompt titled "<title> (bản sao)", then "(bản sao 2)", … among the owner's non-archived titles. */
  async duplicate(id: string, req: any) {
    const ownerId = req.user.sub as string;
    const source = await this.own(this.db, id, ownerId);
    return this.transaction(async (tx) => {
      await lock(tx, `prompt-owner:${ownerId}`);
      await this.assertCapacity(tx, ownerId);
      const rows: Array<{ titleKey: string }> = await tx.teacherPrompt.findMany({ where: { ownerId, archivedAt: null }, select: { titleKey: true } });
      const taken = new Set(rows.map((row) => row.titleKey));
      let title = "";
      for (let n = 1; n <= MAX_ACTIVE_PROMPTS + 1; n++) {
        const suffix = ` (${DUPLICATE_SUFFIX}${n > 1 ? ` ${n}` : ""})`;
        title = `${source.title.slice(0, PROMPT_TITLE_MAX - suffix.length).trimEnd()}${suffix}`;
        if (!taken.has(promptTitleKey(title))) break;
      }
      return toPromptView(await this.insert(tx, ownerId, source.purpose, title, source.body, source.defaults as Record<string, unknown>));
    });
  }

  /** Archive is idempotent and writes no version. */
  async archive(id: string, req: any) {
    const ownerId = req.user.sub as string;
    const row = await this.own(this.db, id, ownerId);
    if (row.archivedAt) return toPromptView(row);
    await this.db.teacherPrompt.updateMany({ where: { id, ownerId, archivedAt: null }, data: { archivedAt: new Date() } });
    return toPromptView(await this.own(this.db, id, ownerId));
  }

  /** "Khôi phục từ lưu trữ": no version; 409 PROMPT_LIMIT_REACHED or PROMPT_TITLE_TAKEN when the title is now in use. */
  async unarchive(id: string, req: any) {
    const ownerId = req.user.sub as string;
    await this.own(this.db, id, ownerId);
    return this.transaction(async (tx) => {
      await lock(tx, `prompt-owner:${ownerId}`);
      const row = await this.own(tx, id, ownerId);
      if (!row.archivedAt) return toPromptView(row);
      await this.assertCapacity(tx, ownerId);
      if (await this.titleInUse(tx, ownerId, row.title, id)) throw promptTitleTaken();
      // titleKey is rewritten from the title so a row backfilled by the migration (SQL lower()) carries the service's key.
      await tx.teacherPrompt.update({ where: { id }, data: { archivedAt: null, titleKey: promptTitleKey(row.title) } });
      return toPromptView(await this.own(tx, id, ownerId));
    });
  }

  /** Deletes the prompt and its versions (cascade). */
  async remove(id: string, req: any) {
    const ownerId = req.user.sub as string;
    await this.own(this.db, id, ownerId);
    await this.db.teacherPrompt.deleteMany({ where: { id, ownerId } });
  }

  async versions(id: string, req: any) {
    await this.own(this.db, id, req.user.sub);
    const rows = await this.db.teacherPromptVersion.findMany({ where: { promptId: id }, orderBy: { version: "desc" } });
    return { versions: rows.map(toPromptVersionView) };
  }

  /** "Dùng lại phiên bản này": always writes a new version whose content equals the chosen one. */
  async restore(id: string, versionRaw: string, req: any, raw: unknown) {
    const input = restorePromptBody.parse(raw);
    const ownerId = req.user.sub as string;
    await this.own(this.db, id, ownerId);
    const number = versionParam(versionRaw);
    if (number === null) throw promptVersionNotFound();
    return this.transaction(async (tx) => {
      await lock(tx, `prompt-owner:${ownerId}`);
      const row = await this.own(tx, id, ownerId);
      if (row.version !== input.expectedVersion) throw promptVersionConflict(row.version);
      const source = await tx.teacherPromptVersion.findUnique({ where: { promptId_version: { promptId: id, version: number } } });
      if (!source) throw promptVersionNotFound();
      if (!row.archivedAt && (await this.titleInUse(tx, ownerId, source.title, id))) throw promptTitleTaken();
      const next = { title: source.title, body: source.body, defaults: source.defaults as Record<string, unknown> };
      const updated = await tx.teacherPrompt.updateMany({
        where: { id, ownerId, version: input.expectedVersion },
        data: { ...next, titleKey: promptTitleKey(next.title), version: row.version + 1 },
      });
      if (updated.count !== 1) throw promptVersionConflict(row.version);
      await this.writeVersion(tx, id, row.version + 1, next);
      return toPromptView(await this.own(tx, id, ownerId));
    });
  }

  /**
   * Server-side preview for tests and the Studio picker: same class checks as thread creation (403 CLASS_ACCESS_DENIED,
   * 409 CLASS_ARCHIVED, 400 LESSON_NOT_AVAILABLE via assertClassLesson). `{mon}` is Lesson.subject.name. Settings missing
   * from the body fall back to the prompt's defaults (an explicit `difficulty: null` means "not set").
   */
  async resolve(id: string, req: any, raw: unknown) {
    const ownerId = req.user.sub as string;
    const prompt = await this.own(this.db, id, ownerId);
    const purpose = prompt.purpose as TeacherPromptPurpose;
    const { classId, lessonId, ...settings } = RESOLVE_BODY[purpose].parse(raw ?? {}) as { classId: string; lessonId: string } & Record<string, unknown>;
    const classroom = await ownedClass(this.db, classId, req.user);
    if (classroom.status !== "ACTIVE") throw classArchived();
    await assertClassLesson(this.db, lessonId, ownerId);
    const lesson = await this.db.lesson.findUnique({ where: { id: lessonId }, select: { title: true, grade: true, subject: { select: { name: true } } } });
    if (!lesson) throw lessonNotAvailable();
    const { matrix: _matrix, ...defaults } = (prompt.defaults ?? {}) as Record<string, unknown>;
    const given = Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined));
    const ctx = { ...defaults, ...given, lessonTitle: lesson.title, grade: lesson.grade, subject: lesson.subject?.name ?? undefined } as PromptResolveContext;
    const resolved = resolvePrompt(prompt.body, purpose, ctx);
    if (resolved.unknown.length > 0) throw promptUnknownVariable(resolved.unknown);
    if (resolved.text.length > MAX_RESOLVED_LENGTH) throw promptTooLongResolved(resolved.text.length);
    const lint = lintPrompt(prompt.body, { unknownVariables: resolved.unknown, emptyVariables: resolved.empty, resolvedLength: resolved.text.length });
    return { text: resolved.text, length: resolved.text.length, lint };
  }

  /** Records lastRunAt after checking that the job is the caller's and has the prompt's purpose. updatedAt is kept. */
  async recordRun(id: string, req: any, raw: unknown) {
    const input = promptRunBody.parse(raw);
    const ownerId = req.user.sub as string;
    const prompt = await this.own(this.db, id, ownerId);
    const job = await this.db.aiJob.findFirst({ where: { id: input.aiJobId, actorId: ownerId }, select: { purpose: true } });
    if (!job) throw aiJobNotFound();
    if (job.purpose !== prompt.purpose) throw promptRunPurposeMismatch();
    await this.db.teacherPrompt.updateMany({ where: { id, ownerId }, data: { lastRunAt: new Date(), updatedAt: prompt.updatedAt } });
  }

  /** Summaries of the code-owned system prompts; never their text. */
  templates() {
    return {
      templates: (Object.keys(PROMPT_TEMPLATE_SUMMARIES) as TeacherPromptPurpose[]).map((purpose) => ({
        purpose,
        promptVersion: PROMPT_VERSIONS[purpose],
        ...PROMPT_TEMPLATE_SUMMARIES[purpose],
      })),
    };
  }

  // ---------- helpers ----------

  private async own(db: any, id: string, ownerId: string) {
    const row = await db.teacherPrompt.findFirst({ where: { id, ownerId } });
    if (!row) throw promptNotFound();
    return row;
  }

  /** PL-01/PL-02 on the body: 400 with field, rule and range of the first match, never the matched text. */
  private assertNoPersonalData(body: string) {
    const [first] = personalDataFindings(body);
    if (first) throw promptContainsPersonalData("body", first);
  }

  private async assertCapacity(tx: any, ownerId: string) {
    if ((await tx.teacherPrompt.count({ where: { ownerId, archivedAt: null } })) >= MAX_ACTIVE_PROMPTS) throw promptLimitReached();
  }

  /** Same predicate as the partial unique index "TeacherPrompt_owner_titleKey_active": owner, not archived, titleKey. */
  private async titleInUse(tx: any, ownerId: string, title: string, exceptId: string | null = null) {
    const where: Record<string, unknown> = { ownerId, archivedAt: null, titleKey: promptTitleKey(title) };
    if (exceptId) where.id = { not: exceptId };
    return (await tx.teacherPrompt.findFirst({ where, select: { id: true } })) !== null;
  }

  private async insert(tx: any, ownerId: string, purpose: string, title: string, body: string, defaults: Record<string, unknown>) {
    const prompt = await tx.teacherPrompt.create({ data: { ownerId, purpose, title, titleKey: promptTitleKey(title), body, defaults, version: 1 } });
    await tx.teacherPromptVersion.create({ data: { promptId: prompt.id, version: 1, title, body, defaults } });
    return prompt;
  }

  /** Writes version `version` and prunes the oldest beyond the newest 50 (v1 is always kept). */
  private async writeVersion(tx: any, promptId: string, version: number, content: { title: string; body: string; defaults: Record<string, unknown> }) {
    await tx.teacherPromptVersion.create({ data: { promptId, version, ...content } });
    await tx.teacherPromptVersion.deleteMany({ where: { promptId, version: { gt: 1, lte: version - KEPT_PROMPT_VERSIONS } } });
  }

  /**
   * One transaction; a unique violation (raced title or version) becomes the matching 409. TeacherPrompt has no other unique
   * index besides its primary key, so a P2002 that does not name TeacherPromptVersion is the title index
   * "TeacherPrompt_owner_titleKey_active" (its target reads as the index name or as ownerId/titleKey depending on the adapter).
   */
  private async transaction<T>(work: (tx: any) => Promise<T>): Promise<T> {
    try {
      return await this.db.$transaction(work, TX_LIMITS);
    } catch (error) {
      if ((error as { code?: string } | null)?.code !== "P2002") throw error;
      if (/TeacherPromptVersion|promptId/.test(uniqueTarget(error))) throw promptVersionConflict();
      throw promptTitleTaken();
    }
  }
}
