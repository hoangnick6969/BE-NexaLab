import { describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";
import { toErrorBody } from "../../../common/errors";
import {
  createPromptBody,
  listPromptsQuery,
  parsePromptDefaults,
  promptTitleKey,
  RESOLVE_BODY,
  toPromptSummary,
  updatePromptBody,
  versionParam,
} from "./prompts-contract";
import { PromptsService } from "./prompts.service";

/** TAI8-T2 contract: strict bodies, defaults per purpose, views, and the service's error mapping (no database). */
const thrown = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return toErrorBody(error);
  }
  throw new Error("expected a throw");
};

describe("defaults per purpose", () => {
  it("GENERATE_ASSESSMENT accepts assessmentType, matrix and sections and rejects itemCount", () => {
    const defaults = { assessmentType: "MIDTERM_45M", matrix: { RECALL: 30, UNDERSTAND: 40, APPLY: 30 }, sections: { mcqCount: 10, writtenCount: 2, lab: null } };
    expect(parsePromptDefaults("GENERATE_ASSESSMENT", defaults)).toEqual(defaults);
    const error = thrown(() => parsePromptDefaults("GENERATE_ASSESSMENT", { itemCount: 5 }));
    expect(error.statusCode).toBe(400);
    expect(error.code).toBe("VALIDATION_FAILED");
  });

  it("cross-field rules are not checked on save (matrix need not sum to 100)", () => {
    expect(() => parsePromptDefaults("GENERATE_ASSESSMENT", { matrix: { RECALL: 10, UNDERSTAND: 10, APPLY: 10 } })).not.toThrow();
  });

  it("GENERATE_RESOURCE keeps the create-body ranges; DRAFT_LAB_CHALLENGE only proposalCount", () => {
    expect(parsePromptDefaults("GENERATE_RESOURCE", { targetKind: "DECK", itemCount: 30, difficulty: "ADVANCED" })).toBeTruthy();
    expect(() => parsePromptDefaults("GENERATE_RESOURCE", { itemCount: 31 })).toThrow(ZodError);
    expect(() => parsePromptDefaults("GENERATE_RESOURCE", { sections: { mcqCount: 1, writtenCount: 1, lab: null } })).toThrow(ZodError);
    expect(parsePromptDefaults("DRAFT_LAB_CHALLENGE", { proposalCount: 3 })).toEqual({ proposalCount: 3 });
    expect(() => parsePromptDefaults("DRAFT_LAB_CHALLENGE", { proposalCount: 4 })).toThrow(ZodError);
    expect(parsePromptDefaults("DRAFT_LAB_CHALLENGE", undefined)).toEqual({});
  });

  it("create body is strict, defaults default to {} and are checked against the purpose", () => {
    expect(createPromptBody.parse({ purpose: "GENERATE_RESOURCE", title: "  Quiz Ohm  ", body: "Ôn {bai_hoc}" })).toEqual({
      purpose: "GENERATE_RESOURCE", title: "Quiz Ohm", body: "Ôn {bai_hoc}", defaults: {},
    });
    expect(() => createPromptBody.parse({ purpose: "GENERATE_RESOURCE", title: "a", body: "b", extra: 1 })).toThrow(ZodError);
    expect(() => createPromptBody.parse({ purpose: "GENERATE_ASSESSMENT", title: "a", body: "b", defaults: { itemCount: 3 } })).toThrow(ZodError);
    expect(() => createPromptBody.parse({ purpose: "GENERATE_RESOURCE", title: "a", body: "   " })).toThrow(ZodError);
    expect(() => createPromptBody.parse({ purpose: "GENERATE_RESOURCE", title: "x".repeat(121), body: "b" })).toThrow(ZodError);
    expect(() => createPromptBody.parse({ purpose: "GENERATE_RESOURCE", title: "a", body: "x".repeat(1001) })).toThrow(ZodError);
  });

  it("update requires expectedVersion and is strict", () => {
    expect(() => updatePromptBody.parse({ title: "a" })).toThrow(ZodError);
    expect(() => updatePromptBody.parse({ expectedVersion: 1, purpose: "GENERATE_RESOURCE" })).toThrow(ZodError);
    expect(updatePromptBody.parse({ expectedVersion: 2, pinned: true })).toEqual({ expectedVersion: 2, pinned: true });
  });
});

describe("promptTitleKey (Vietnamese-aware title uniqueness)", () => {
  it("folds Vietnamese capitals: \"BẢN\" and \"bản\" are the same title", () => {
    expect(promptTitleKey("BẢN")).toBe(promptTitleKey("bản"));
    expect(promptTitleKey("BẢN mẫu")).toBe("bản mẫu");
  });

  it("keeps diacritics: \"Bàn\" and \"bản\" stay different", () => {
    expect(promptTitleKey("Bàn")).not.toBe(promptTitleKey("bản"));
    expect(promptTitleKey("ban")).not.toBe(promptTitleKey("bản"));
  });

  it("trims and collapses whitespace: \"Đề 15 phút\" equals \"đề  15 PHÚT\"", () => {
    expect(promptTitleKey("Đề 15 phút")).toBe(promptTitleKey("đề  15 PHÚT"));
    expect(promptTitleKey("  Đề\t15 \n phút ")).toBe("đề 15 phút");
  });

  it("NFD input equals NFC input", () => {
    const nfc = "Bản đề Ôn tập";
    const nfd = nfc.normalize("NFD");
    expect(nfd).not.toBe(nfc);
    expect(promptTitleKey(nfd)).toBe(promptTitleKey(nfc));
    expect(promptTitleKey(nfd)).toBe(promptTitleKey(nfc).normalize("NFC"));
  });
});

describe("resolve body and queries", () => {
  it("accepts only the keys of the prompt's purpose", () => {
    const base = { classId: "c", lessonId: "l" };
    expect(() => RESOLVE_BODY.GENERATE_RESOURCE.parse({ ...base, itemCount: 5, difficulty: null, targetKind: "TEST" })).not.toThrow();
    expect(() => RESOLVE_BODY.GENERATE_RESOURCE.parse({ ...base, proposalCount: 2 })).toThrow(ZodError);
    expect(() => RESOLVE_BODY.GENERATE_ASSESSMENT.parse({ ...base, assessmentType: "REGULAR_15M", sections: { mcqCount: 6, writtenCount: 1, lab: null } })).not.toThrow();
    expect(() => RESOLVE_BODY.GENERATE_ASSESSMENT.parse({ ...base, itemCount: 5 })).toThrow(ZodError);
    expect(() => RESOLVE_BODY.DRAFT_LAB_CHALLENGE.parse({ ...base, proposalCount: 2 })).not.toThrow();
    expect(() => RESOLVE_BODY.DRAFT_LAB_CHALLENGE.parse({ lessonId: "l" })).toThrow(ZodError);
  });

  it("list query defaults to non-archived", () => {
    expect(listPromptsQuery.parse({})).toEqual({ archived: false });
    expect(listPromptsQuery.parse({ archived: "true", purpose: "GENERATE_ASSESSMENT", q: " ohm " })).toEqual({ archived: true, purpose: "GENERATE_ASSESSMENT", q: "ohm" });
  });

  it("version parameter must be a positive integer", () => {
    expect([versionParam("1"), versionParam("52"), versionParam("0"), versionParam("-1"), versionParam("abc"), versionParam("1.5")]).toEqual([1, 52, null, null, null, null]);
  });

  it("summary omits body and previews 160 characters", () => {
    const now = new Date();
    const summary = toPromptSummary({ id: "p", purpose: "GENERATE_RESOURCE", title: "t", body: "x".repeat(200), defaults: {}, pinned: false, archivedAt: null, version: 1, lastRunAt: null, createdAt: now, updatedAt: now });
    expect(summary).not.toHaveProperty("body");
    expect(summary.bodyPreview).toHaveLength(160);
  });
});

describe("PromptsService error mapping", () => {
  const teacher = { user: { sub: "teacher-1", role: "TEACHER" } };
  const prompt = { id: "p1", ownerId: "teacher-1", purpose: "GENERATE_RESOURCE", title: "Quiz", body: "Ôn {bai_hoc}", defaults: {}, pinned: false, archivedAt: null, version: 1, lastRunAt: null, createdAt: new Date(), updatedAt: new Date() };
  const service = (db: any) => new PromptsService(db);

  it("rejects an email or phone in the body with field, rule and range only", async () => {
    const db = { $transaction: vi.fn() };
    const text = "Liên hệ co.lan@truong.vn";
    const error = await service(db).create(teacher, { purpose: "GENERATE_RESOURCE", title: "a", body: text }).catch(toErrorBody);
    expect(error.statusCode).toBe(400);
    expect(error.code).toBe("PROMPT_CONTAINS_PERSONAL_DATA");
    expect(error.details).toEqual({ field: "body", rule: "PL-01", start: 8, end: text.length });
    expect(JSON.stringify(error)).not.toContain("co.lan");
    expect(db.$transaction).not.toHaveBeenCalled();
    const phone = await service(db).create(teacher, { purpose: "GENERATE_RESOURCE", title: "a", body: "Gọi 0912 345 678" }).catch(toErrorBody);
    expect([phone.code, phone.details.rule]).toEqual(["PROMPT_CONTAINS_PERSONAL_DATA", "PL-02"]);
    expect(JSON.stringify(phone)).not.toContain("345");
  });

  it("maps a unique violation on the title index to 409 PROMPT_TITLE_TAKEN", async () => {
    const db = { $transaction: vi.fn().mockRejectedValue(Object.assign(new Error("unique"), { code: "P2002", meta: { target: "TeacherPrompt_owner_titleKey_active" } })) };
    const error = await service(db).create(teacher, { purpose: "GENERATE_RESOURCE", title: "Quiz", body: "b" }).catch(toErrorBody);
    expect([error.statusCode, error.code]).toEqual([409, "PROMPT_TITLE_TAKEN"]);
  });

  it("maps a raced version number to 409 PROMPT_VERSION_CONFLICT", async () => {
    const db = {
      teacherPrompt: { findFirst: vi.fn().mockResolvedValue(prompt) },
      $transaction: vi.fn().mockRejectedValue(Object.assign(new Error("unique"), { code: "P2002", meta: { modelName: "TeacherPromptVersion", target: ["promptId", "version"] } })),
    };
    const error = await service(db).update("p1", teacher, { expectedVersion: 1, body: "new" }).catch(toErrorBody);
    expect([error.statusCode, error.code]).toEqual([409, "PROMPT_VERSION_CONFLICT"]);
  });

  it("answers 404 PROMPT_NOT_FOUND for a prompt that is not the caller's on every :id route", async () => {
    const findFirst = vi.fn().mockResolvedValue(null);
    const db: any = { teacherPrompt: { findFirst }, $transaction: vi.fn() };
    const s = service(db);
    const calls = [
      () => s.get("p1", teacher), () => s.update("p1", teacher, { expectedVersion: 1, pinned: true }), () => s.duplicate("p1", teacher),
      () => s.archive("p1", teacher), () => s.unarchive("p1", teacher), () => s.remove("p1", teacher), () => s.versions("p1", teacher),
      () => s.restore("p1", "1", teacher, { expectedVersion: 1 }), () => s.resolve("p1", teacher, { classId: "c", lessonId: "l" }),
      () => s.recordRun("p1", teacher, { aiJobId: "j" }),
    ];
    for (const call of calls) expect((await call().then(() => null, toErrorBody))?.code).toBe("PROMPT_NOT_FOUND");
    for (const [args] of findFirst.mock.calls) expect(args.where).toEqual({ id: "p1", ownerId: "teacher-1" });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("stale expectedVersion is 409 with the current version", async () => {
    const tx = { teacherPrompt: { findFirst: vi.fn().mockResolvedValue({ ...prompt, version: 3 }) }, $executeRaw: vi.fn() };
    const db = { teacherPrompt: { findFirst: vi.fn().mockResolvedValue({ ...prompt, version: 3 }) }, $transaction: (work: any) => work(tx) };
    const error = await service(db).update("p1", teacher, { expectedVersion: 2, body: "x" }).catch(toErrorBody);
    expect([error.statusCode, error.code, error.details]).toEqual([409, "PROMPT_VERSION_CONFLICT", { currentVersion: 3 }]);
  });

  it("maps a unique violation reported as ownerId/titleKey fields to 409 PROMPT_TITLE_TAKEN", async () => {
    const db = { $transaction: vi.fn().mockRejectedValue(Object.assign(new Error("unique"), { code: "P2002", meta: { modelName: "TeacherPrompt", target: ["ownerId", "titleKey"] } })) };
    const error = await service(db).create(teacher, { purpose: "GENERATE_RESOURCE", title: "Quiz", body: "b" }).catch(toErrorBody);
    expect([error.statusCode, error.code]).toEqual([409, "PROMPT_TITLE_TAKEN"]);
  });

  it("templates expose summaries and versions, never system prompt text", () => {
    const { templates } = service({}).templates();
    expect(templates.map((t) => t.purpose)).toEqual(["GENERATE_RESOURCE", "GENERATE_ASSESSMENT", "DRAFT_LAB_CHALLENGE"]);
    for (const t of templates) expect(Object.keys(t).sort()).toEqual(["promptVersion", "purpose", "summaryEn", "summaryVi"]);
  });

});

/** In-memory TeacherPrompt store with just the calls PromptsService makes for title writes. */
function titleStore(rows: Array<Record<string, any>>) {
  const matches = (row: Record<string, any>, where: Record<string, any>) =>
    Object.entries(where).every(([key, value]) => {
      if (value && typeof value === "object" && "not" in value) return row[key] !== value.not;
      return row[key] === value;
    });
  let seq = 0;
  const teacherPrompt = {
    findFirst: vi.fn(async ({ where }: any) => rows.find((row) => matches(row, where)) ?? null),
    findMany: vi.fn(async ({ where }: any) => rows.filter((row) => matches(row, where))),
    count: vi.fn(async ({ where }: any) => rows.filter((row) => matches(row, where)).length),
    create: vi.fn(async ({ data }: any) => {
      const row = { id: `new-${++seq}`, pinned: false, archivedAt: null, lastRunAt: null, createdAt: new Date(), updatedAt: new Date(), ...data };
      rows.push(row);
      return row;
    }),
    update: vi.fn(async ({ where, data }: any) => Object.assign(rows.find((row) => row.id === where.id)!, data)),
    updateMany: vi.fn(async ({ where, data }: any) => {
      const hit = rows.filter((row) => matches(row, where));
      hit.forEach((row) => Object.assign(row, data));
      return { count: hit.length };
    }),
  };
  const tx = { teacherPrompt, teacherPromptVersion: { create: vi.fn(), deleteMany: vi.fn(), findUnique: vi.fn() }, $executeRaw: vi.fn() };
  return { rows, db: { ...tx, $transaction: (work: any) => work(tx) } };
}

describe("PromptsService title key", () => {
  const teacher = { user: { sub: "teacher-1", role: "TEACHER" } };
  const row = (id: string, title: string, extra: Record<string, unknown> = {}) => ({
    id, ownerId: "teacher-1", purpose: "GENERATE_RESOURCE", title, titleKey: promptTitleKey(title), body: "b", defaults: {}, pinned: false,
    archivedAt: null, version: 1, lastRunAt: null, createdAt: new Date(), updatedAt: new Date(), ...extra,
  });
  const create = (s: PromptsService, title: string) => s.create(teacher, { purpose: "GENERATE_RESOURCE", title, body: "b" }).then(() => null, toErrorBody);

  it("create writes titleKey and rejects a Vietnamese-case clash with 409 PROMPT_TITLE_TAKEN", async () => {
    const { rows, db } = titleStore([row("p1", "BẢN mẫu")]);
    const s = new PromptsService(db as any);
    expect((await create(s, "bản  mẫu"))?.code).toBe("PROMPT_TITLE_TAKEN");
    expect(await create(s, "Bàn mẫu")).toBeNull();
    expect(rows.at(-1)).toMatchObject({ title: "Bàn mẫu", titleKey: "bàn mẫu" });
    for (const [args] of db.teacherPrompt.findFirst.mock.calls) if ("titleKey" in args.where) expect(args.where.archivedAt).toBeNull();
  });

  it("rename compares and rewrites titleKey", async () => {
    const { rows, db } = titleStore([row("p1", "Đề 15 phút"), row("p2", "Khác")]);
    const s = new PromptsService(db as any);
    expect((await s.update("p2", teacher, { expectedVersion: 1, title: "ĐỀ 15 PHÚT" }).then(() => null, toErrorBody))?.code).toBe("PROMPT_TITLE_TAKEN");
    await s.update("p2", teacher, { expectedVersion: 1, title: "Đề Mới" });
    expect(rows[1]).toMatchObject({ title: "Đề Mới", titleKey: "đề mới", version: 2 });
  });

  it("duplicate skips names taken in another Vietnamese case", async () => {
    const { rows, db } = titleStore([row("p1", "Ôn tập"), row("p2", "ÔN TẬP (BẢN SAO)")]);
    const view = await new PromptsService(db as any).duplicate("p1", teacher);
    expect(view.title).toBe("Ôn tập (bản sao 2)");
    expect(rows.at(-1)?.titleKey).toBe("ôn tập (bản sao 2)");
  });

  it("unarchive into a Vietnamese-case clash is 409 PROMPT_TITLE_TAKEN; otherwise it rewrites titleKey", async () => {
    const { rows, db } = titleStore([row("p1", "BẢN cũ", { archivedAt: new Date(), titleKey: "bẢn cũ" }), row("p2", "bản cũ")]);
    const s = new PromptsService(db as any);
    expect((await s.unarchive("p1", teacher).then(() => null, toErrorBody))?.code).toBe("PROMPT_TITLE_TAKEN");
    rows[1].archivedAt = new Date();
    await s.unarchive("p1", teacher);
    expect(rows[0]).toMatchObject({ archivedAt: null, titleKey: "bản cũ" });
  });
});
