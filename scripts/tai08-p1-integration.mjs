// TAI-08 P1 real-dependency proof (TAI8-T1 + TAI8-T2): the prompt library routes against the running API and its database.
// Covers versions 1..n, version restore, unarchive without a version, stale expectedVersion, pruned versions, title
// uniqueness (titleKey: Vietnamese-aware case, whitespace and NFC folding with diacritics kept; archived titles do not count;
// concurrent creates), the 200-prompt limit, personal data in
// the body (never echoed), defaults per purpose, resolve (class ownership, assertClassLesson, {mon} from Lesson.subject),
// runs, templates, other-teacher 404 on every :id route and student/parent 403.
//
// Run it only against an isolated local PostgreSQL with the TAI-08 migrations (20261207120000_tai08_teacher_prompts through
// 20261207140000_tai08_prompt_title_key) applied and the seed
// loaded (it needs one Subject). The npm script is guarded by assert-isolated-db and this file refuses a non-loopback
// database. Start the API separately on the same database, then:
//   NEXALAB_ISOLATED_DATABASE_URL=... DATABASE_URL=... DIRECT_URL=...  (same loopback database)
//   TEST_API=http://127.0.0.1:4100/api npm run test:tai08-p1
// No AI provider is needed (AiJob rows for the runs route are inserted directly). Fixtures use a unique prefix and are
// removed afterwards.
import "dotenv/config";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { hash } from "argon2";

const loopback = (value) => {
  try { const u = new URL(value); return ["localhost", "127.0.0.1", "::1", "[::1]"].includes(u.hostname.toLowerCase()) ? `${u.hostname}:${u.port || "5432"}${u.pathname}` : null; }
  catch { return null; }
};
const isolated = loopback(process.env.NEXALAB_ISOLATED_DATABASE_URL ?? "");
if (!isolated || loopback(process.env.DATABASE_URL ?? "") !== isolated || loopback(process.env.DIRECT_URL ?? "") !== isolated)
  throw new Error("TAI-08 P1 integration requires one isolated loopback database for all database URLs");

const db = new PrismaClient();
const origin = process.env.TEST_API ?? "http://127.0.0.1:4100/api";
const prefix = `tai08-${Date.now().toString(36)}`;
const password = `Tai08-${randomUUID()}!`;
const users = [];
const classes = [];
const lessons = [];
let passed = 0;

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

/** Login is rate-limited (10 per minute per IP): each fixture signs in once and its token is reused. */
async function fixture(label, role = "TEACHER") {
  // Students sign in with a username and have no email (User_role_identifier_check).
  const identity = role === "STUDENT" ? { username: `${prefix}-${label}` } : { email: `${prefix}-${label}@example.test` };
  const row = await db.user.create({ data: { ...identity, fullName: `TAI08 ${label}`, role, passwordHash: await hash(password), consentAt: new Date() } });
  users.push(row.id);
  const signIn = () => (role === "STUDENT" ? api("/auth/student/login", "POST", null, { username: row.username, password }) : api("/auth/login", "POST", null, { email: row.email, password }));
  let login = await signIn();
  if (login.status === 429) {
    console.log("     waiting 61 s for the login rate window");
    await sleep(61_000);
    login = await signIn();
  }
  assert.equal(login.status, 201, `${label} login ${login.text}`);
  return { id: row.id, token: login.data.accessToken };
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
      prerequisites: "Không", curriculum: "KHTN 8", content: "<p>I = U/R</p>", status: "draft", scope: "TEACHER_PRIVATE", outcomeCodes: [],
    },
  });
  lessons.push(row.id);
  return row;
}
const create = (token, body) => api("/me/prompts", "POST", token, body);
const gr = (title, body = "Tạo {so_muc} câu hỏi về {bai_hoc}", defaults) => ({ purpose: "GENERATE_RESOURCE", title, body, ...(defaults ? { defaults } : {}) });

try {
  const owner = await fixture("owner");
  const outsider = await fixture("outsider");
  const limited = await fixture("limit");
  const student = await fixture("student", "STUDENT");
  const parent = await fixture("parent", "PARENT");
  const subject = await db.subject.findFirst({ select: { id: true, name: true } });
  assert.ok(subject, "the seed has at least one subject");
  const ownClass = await classroom(owner.id);
  const archivedClass = await classroom(owner.id, { status: "ARCHIVED", archivedAt: new Date() });
  const foreignClass = await classroom(outsider.id);
  const ownLesson = await lesson(owner.id, subject.id, `${prefix} Định luật Ohm`);
  const foreignLesson = await lesson(outsider.id, subject.id, `${prefix} bài của người khác`);

  // ---------- create, edit, versions, restore ----------
  const first = await create(owner.token, gr("Quiz Ohm cơ bản", "Tạo {so_muc} câu hỏi về {bai_hoc}", { targetKind: "STUDY_QUIZ", itemCount: 5 }));
  check("create answers 201 with version 1", is(first, 201) && first.data.version === 1 && first.data.title === "Quiz Ohm cơ bản" && first.data.defaults.itemCount === 5, first.data);
  const id = first.data.id;
  const v2 = await api(`/me/prompts/${id}`, "PATCH", owner.token, { expectedVersion: 1, body: "Tạo {so_muc} câu hỏi khó về {bai_hoc}" });
  check("editing the body writes version 2", is(v2, 200) && v2.data.version === 2, v2.data);
  const v3 = await api(`/me/prompts/${id}`, "PATCH", owner.token, { expectedVersion: 2, title: "Quiz Ohm nâng cao", defaults: { targetKind: "TEST", itemCount: 8, difficulty: "ADVANCED" } });
  check("editing title and defaults writes version 3", is(v3, 200) && v3.data.version === 3 && v3.data.defaults.difficulty === "ADVANCED", v3.data);
  const pinned = await api(`/me/prompts/${id}`, "PATCH", owner.token, { expectedVersion: 3, pinned: true });
  check("pinning writes no version", is(pinned, 200) && pinned.data.version === 3 && pinned.data.pinned === true, pinned.data);
  const same = await api(`/me/prompts/${id}`, "PATCH", owner.token, { expectedVersion: 3, defaults: { itemCount: 8, difficulty: "ADVANCED", targetKind: "TEST" } });
  check("saving identical content writes no version", is(same, 200) && same.data.version === 3, same.data);
  const stale = await api(`/me/prompts/${id}`, "PATCH", owner.token, { expectedVersion: 2, body: "cũ" });
  check("stale expectedVersion is 409 PROMPT_VERSION_CONFLICT", is(stale, 409, "PROMPT_VERSION_CONFLICT") && stale.data.details?.currentVersion === 3, stale.data);
  let versions = await api(`/me/prompts/${id}/versions`, "GET", owner.token);
  check("versions 3, 2, 1 newest first", is(versions, 200) && versions.data.versions.map((v) => v.version).join() === "3,2,1", versions.data);
  const restored = await api(`/me/prompts/${id}/versions/1/restore`, "POST", owner.token, { expectedVersion: 3 });
  check("version restore creates version 4 with v1's content", is(restored, 200) && restored.data.version === 4 && restored.data.body === "Tạo {so_muc} câu hỏi về {bai_hoc}" && restored.data.title === "Quiz Ohm cơ bản" && restored.data.defaults.itemCount === 5, restored.data);
  versions = await api(`/me/prompts/${id}/versions`, "GET", owner.token);
  check("restore kept every earlier version", versions.data.versions.map((v) => v.version).join() === "4,3,2,1", versions.data);
  const staleRestore = await api(`/me/prompts/${id}/versions/2/restore`, "POST", owner.token, { expectedVersion: 3 });
  check("stale restore is 409 PROMPT_VERSION_CONFLICT", is(staleRestore, 409, "PROMPT_VERSION_CONFLICT"), staleRestore.data);
  const extraKey = await api(`/me/prompts/${id}`, "PATCH", owner.token, { expectedVersion: 4, purpose: "GENERATE_ASSESSMENT" });
  check("PATCH body is strict (purpose cannot change)", is(extraKey, 400, "VALIDATION_FAILED"), extraKey.data);

  // ---------- pruning ----------
  const pruned = await create(owner.token, gr("Prompt nhiều phiên bản"));
  await db.teacherPromptVersion.createMany({ data: Array.from({ length: 50 }, (_, i) => ({ promptId: pruned.data.id, version: i + 2, title: "Prompt nhiều phiên bản", body: `bản ${i + 2}`, defaults: {} })) });
  await db.teacherPrompt.update({ where: { id: pruned.data.id }, data: { version: 51 } });
  const v52 = await api(`/me/prompts/${pruned.data.id}`, "PATCH", owner.token, { expectedVersion: 51, body: "bản 52" });
  check("save after 51 versions writes version 52", is(v52, 200) && v52.data.version === 52, v52.data);
  const kept = (await api(`/me/prompts/${pruned.data.id}/versions`, "GET", owner.token)).data.versions.map((v) => v.version);
  check("50 newest versions and v1 are kept, v2 is pruned", kept.length === 51 && kept[0] === 52 && kept.includes(1) && !kept.includes(2) && kept.includes(3), kept);
  const gone = await api(`/me/prompts/${pruned.data.id}/versions/2/restore`, "POST", owner.token, { expectedVersion: 52 });
  check("a pruned version is 404 PROMPT_VERSION_NOT_FOUND", is(gone, 404, "PROMPT_VERSION_NOT_FOUND"), gone.data);
  const never = await api(`/me/prompts/${pruned.data.id}/versions/999/restore`, "POST", owner.token, { expectedVersion: 52 });
  const junk = await api(`/me/prompts/${pruned.data.id}/versions/abc/restore`, "POST", owner.token, { expectedVersion: 52 });
  check("a version that never existed is 404 PROMPT_VERSION_NOT_FOUND", is(never, 404, "PROMPT_VERSION_NOT_FOUND") && is(junk, 404, "PROMPT_VERSION_NOT_FOUND"), [never.data, junk.data]);
  const v1Restore = await api(`/me/prompts/${pruned.data.id}/versions/1/restore`, "POST", owner.token, { expectedVersion: 52 });
  check("v1 stays restorable after pruning", is(v1Restore, 200) && v1Restore.data.version === 53, v1Restore.data);

  // ---------- titles ----------
  // Titles compare by titleKey (promptTitleKey: trim, collapsed whitespace, NFC, toLocaleLowerCase("vi")), not SQL lower().
  const dupTitle = await create(owner.token, gr("quiz OHM cơ bản"));
  check("same title in another case is 409 PROMPT_TITLE_TAKEN", is(dupTitle, 409, "PROMPT_TITLE_TAKEN"), dupTitle.data);
  const other = await create(owner.token, gr("Ôn tập chương điện"));
  const rename = await api(`/me/prompts/${other.data.id}`, "PATCH", owner.token, { expectedVersion: 1, title: "QUIZ OHM cơ bản" });
  check("renaming onto a taken title is 409 PROMPT_TITLE_TAKEN", is(rename, 409, "PROMPT_TITLE_TAKEN"), rename.data);
  const archived = await api(`/me/prompts/${id}/archive`, "POST", owner.token);
  check("archive answers 200 with archivedAt and no new version", is(archived, 200) && archived.data.archivedAt && archived.data.version === 4, archived.data);
  const reuse = await create(owner.token, gr("Quiz Ohm cơ bản"));
  check("an archived prompt's title can be reused", is(reuse, 201), reuse.data);
  const blocked = await api(`/me/prompts/${id}/unarchive`, "POST", owner.token);
  check("unarchive onto a taken title is 409 PROMPT_TITLE_TAKEN", is(blocked, 409, "PROMPT_TITLE_TAKEN"), blocked.data);
  await api(`/me/prompts/${reuse.data.id}`, "DELETE", owner.token);
  const unarchived = await api(`/me/prompts/${id}/unarchive`, "POST", owner.token);
  const afterUnarchive = (await api(`/me/prompts/${id}/versions`, "GET", owner.token)).data.versions.length;
  check("unarchive writes no version", is(unarchived, 200) && unarchived.data.archivedAt === null && unarchived.data.version === 4 && afterUnarchive === 4, unarchived.data);
  const race = await Promise.all([create(owner.token, gr("Đề song song")), create(owner.token, gr("Đề SONG SONG"))]);
  check("two concurrent creates with the same title: one 201 and one 409", race.map((r) => r.status).sort().join() === "201,409" && race.some((r) => is(r, 409, "PROMPT_TITLE_TAKEN")), race.map((r) => r.data));
  const viUpper = await create(owner.token, gr("BẢN mẫu"));
  const viLower = await create(owner.token, gr("bản  mẫu"));
  check("\"BẢN mẫu\" then \"bản  mẫu\" is 409 PROMPT_TITLE_TAKEN (Vietnamese capitals fold, whitespace collapses)", is(viUpper, 201) && is(viLower, 409, "PROMPT_TITLE_TAKEN"), [viUpper.data, viLower.data]);
  const viNfd = await create(owner.token, gr("bản mẫu".normalize("NFD")));
  check("the NFD spelling of the same title is 409 PROMPT_TITLE_TAKEN too", is(viNfd, 409, "PROMPT_TITLE_TAKEN"), viNfd.data);
  const ban = await create(owner.token, gr("Bàn"));
  const banHoi = await create(owner.token, gr("Bản"));
  check("\"Bàn\" and \"Bản\" are both allowed (diacritics are kept)", is(ban, 201) && is(banHoi, 201), [ban.data, banHoi.data]);
  const storedKey = await db.teacherPrompt.findUnique({ where: { id: banHoi.data?.id ?? "" }, select: { titleKey: true } });
  check("titleKey is stored folded with the Vietnamese locale", storedKey?.titleKey === "bản", storedKey);
  await api(`/me/prompts/${viUpper.data?.id}/archive`, "POST", owner.token);
  const viReplacement = await create(owner.token, gr("bản mẫu"));
  const viUnarchive = await api(`/me/prompts/${viUpper.data?.id}/unarchive`, "POST", owner.token);
  check("unarchiving \"BẢN mẫu\" while \"bản mẫu\" is active is 409 PROMPT_TITLE_TAKEN", is(viReplacement, 201) && is(viUnarchive, 409, "PROMPT_TITLE_TAKEN"), [viReplacement.data, viUnarchive.data]);
  for (const made of [viUpper, ban, banHoi, viReplacement]) if (made.data?.id) await api(`/me/prompts/${made.data.id}`, "DELETE", owner.token);

  // ---------- duplicate ----------
  const copy1 = await api(`/me/prompts/${id}/duplicate`, "POST", owner.token);
  const copy2 = await api(`/me/prompts/${id}/duplicate`, "POST", owner.token);
  check("duplicate is titled \"<title> (bản sao)\" then \"(bản sao 2)\" at version 1", is(copy1, 201) && copy1.data.title === "Quiz Ohm cơ bản (bản sao)" && copy1.data.version === 1 && copy1.data.pinned === false && is(copy2, 201) && copy2.data.title === "Quiz Ohm cơ bản (bản sao 2)", [copy1.data, copy2.data]);
  check("duplicate copies body and defaults", copy1.data.body === unarchived.data.body && JSON.stringify(copy1.data.defaults) === JSON.stringify(unarchived.data.defaults), copy1.data);

  // ---------- personal data ----------
  const email = "co.lan.ohm@truong.edu.vn";
  const emailBody = `Gửi đáp án cho ${email}`;
  const withEmail = await create(owner.token, gr("Có email", emailBody));
  check("an email in the body is 400 PROMPT_CONTAINS_PERSONAL_DATA with field, rule and range", is(withEmail, 400, "PROMPT_CONTAINS_PERSONAL_DATA") && withEmail.data.details?.field === "body" && withEmail.data.details?.rule === "PL-01" && withEmail.data.details?.start === emailBody.indexOf(email) && withEmail.data.details?.end === emailBody.indexOf(email) + email.length, withEmail.data);
  check("the email is never echoed", !withEmail.text.includes("co.lan") && !withEmail.text.includes("truong.edu"), withEmail.text);
  const withPhone = await api(`/me/prompts/${other.data.id}`, "PATCH", owner.token, { expectedVersion: 1, body: "Gọi 0912 345 678 khi xong" });
  check("a phone number on edit is 400 PROMPT_CONTAINS_PERSONAL_DATA (PL-02), not echoed", is(withPhone, 400, "PROMPT_CONTAINS_PERSONAL_DATA") && withPhone.data.details?.rule === "PL-02" && !withPhone.text.includes("345"), withPhone.data);
  const fine = await create(owner.token, gr("Không phải SĐT", "Dòng điện 0,5 A, I = U/R, bài 8.3, phiên bản v1.2"));
  check("decimal, formula, lesson code and version are not personal data", is(fine, 201), fine.data);

  // ---------- defaults per purpose ----------
  const assessmentDefaults = { assessmentType: "MIDTERM_45M", matrix: { RECALL: 30, UNDERSTAND: 40, APPLY: 30 }, sections: { mcqCount: 10, writtenCount: 2, lab: null } };
  const exam = await create(owner.token, { purpose: "GENERATE_ASSESSMENT", title: "Đề giữa kỳ Ohm", body: "{loai} {so_muc} câu về {bai_hoc}", defaults: assessmentDefaults });
  check("assessment defaults accept assessmentType, matrix and sections", is(exam, 201) && exam.data.defaults.sections.mcqCount === 10, exam.data);
  const examBad = await create(owner.token, { purpose: "GENERATE_ASSESSMENT", title: "Đề sai", body: "x", defaults: { itemCount: 5 } });
  check("assessment defaults reject itemCount (400 VALIDATION_FAILED)", is(examBad, 400, "VALIDATION_FAILED"), examBad.data);
  const resourceBad = await create(owner.token, gr("Sai mặc định", "x", { sections: { mcqCount: 1, writtenCount: 1, lab: null } }));
  const labBad = await create(owner.token, { purpose: "DRAFT_LAB_CHALLENGE", title: "Lab sai", body: "x", defaults: { proposalCount: 9 } });
  check("defaults keys and ranges follow the purpose", is(resourceBad, 400, "VALIDATION_FAILED") && is(labBad, 400, "VALIDATION_FAILED"), [resourceBad.data, labBad.data]);
  const unknownPurpose = await create(owner.token, { purpose: "ASSESS_SUBMISSION", title: "x", body: "x" });
  check("an unknown purpose is 400", is(unknownPurpose, 400, "VALIDATION_FAILED"), unknownPurpose.data);

  // ---------- list ----------
  const list = await api("/me/prompts", "GET", owner.token);
  check("list puts pinned first and has bodyPreview, not body", is(list, 200) && list.data.prompts[0].id === id && list.data.prompts.every((p) => !("body" in p) && typeof p.bodyPreview === "string"), list.data.prompts.map((p) => p.title));
  const onlyExams = await api("/me/prompts?purpose=GENERATE_ASSESSMENT", "GET", owner.token);
  check("list filters by purpose", onlyExams.data.prompts.length === 1 && onlyExams.data.prompts[0].id === exam.data.id, onlyExams.data);
  const search = await api(`/me/prompts?q=${encodeURIComponent("song song")}`, "GET", owner.token);
  check("list searches titles case-insensitively", search.data.prompts.length === 1, search.data);
  await api(`/me/prompts/${copy2.data.id}/archive`, "POST", owner.token);
  const archivedList = await api("/me/prompts?archived=true", "GET", owner.token);
  check("archived=true lists only archived prompts", archivedList.data.prompts.map((p) => p.id).join() === copy2.data.id, archivedList.data);
  check("another teacher's list is empty", (await api("/me/prompts", "GET", outsider.token)).data.prompts.length === 0);

  // ---------- resolve ----------
  const resolved = await api(`/me/prompts/${id}/resolve`, "POST", owner.token, { classId: ownClass.id, lessonId: ownLesson.id, itemCount: 7 });
  check("resolve fills {bai_hoc} and {so_muc} (body setting over defaults)", is(resolved, 200) && resolved.data.text === `Tạo 7 câu hỏi về ${ownLesson.title}` && resolved.data.length === resolved.data.text.length && Array.isArray(resolved.data.lint), resolved.data);
  const allVars = await create(owner.token, gr("Mọi biến", "{bai_hoc}|{khoi}|{mon}|{so_muc}|{muc_do}|{loai}", { targetKind: "DECK", itemCount: 12 }));
  const resolvedAll = await api(`/me/prompts/${allVars.data.id}/resolve`, "POST", owner.token, { classId: ownClass.id, lessonId: ownLesson.id, difficulty: null });
  check("{mon} is Lesson.subject.name; defaults fill missing settings; empty {muc_do} is a PL-09 warning", is(resolvedAll, 200) && resolvedAll.data.text === `${ownLesson.title}|8|${subject.name}|12||Thẻ ghi nhớ` && resolvedAll.data.lint.some((f) => f.code === "PL-09" && f.level === "warning"), resolvedAll.data);
  const resolvedExam = await api(`/me/prompts/${exam.data.id}/resolve`, "POST", owner.token, { classId: ownClass.id, lessonId: ownLesson.id });
  check("assessment {so_muc} is slotCount(sections) and {loai} the type label", is(resolvedExam, 200) && resolvedExam.data.text === `Kiểm tra giữa kỳ 12 câu về ${ownLesson.title}`, resolvedExam.data);
  const foreignClassRes = await api(`/me/prompts/${id}/resolve`, "POST", owner.token, { classId: foreignClass.id, lessonId: ownLesson.id });
  check("resolve on a class not owned is 403 CLASS_ACCESS_DENIED", is(foreignClassRes, 403, "CLASS_ACCESS_DENIED"), foreignClassRes.data);
  const archivedClassRes = await api(`/me/prompts/${id}/resolve`, "POST", owner.token, { classId: archivedClass.id, lessonId: ownLesson.id });
  check("resolve on an archived class is 409 CLASS_ARCHIVED", is(archivedClassRes, 409, "CLASS_ARCHIVED"), archivedClassRes.data);
  const foreignLessonRes = await api(`/me/prompts/${id}/resolve`, "POST", owner.token, { classId: ownClass.id, lessonId: foreignLesson.id });
  const missingLessonRes = await api(`/me/prompts/${id}/resolve`, "POST", owner.token, { classId: ownClass.id, lessonId: `${prefix}-missing` });
  check("resolve with a lesson that is not available is 400 LESSON_NOT_AVAILABLE", is(foreignLessonRes, 400, "LESSON_NOT_AVAILABLE") && is(missingLessonRes, 400, "LESSON_NOT_AVAILABLE"), [foreignLessonRes.data, missingLessonRes.data]);
  const wrongKey = await api(`/me/prompts/${id}/resolve`, "POST", owner.token, { classId: ownClass.id, lessonId: ownLesson.id, proposalCount: 2 });
  check("resolve keys must fit the prompt's purpose (400)", is(wrongKey, 400, "VALIDATION_FAILED"), wrongKey.data);
  const unknownVar = await create(owner.token, gr("Biến lạ", "Cho {ten_hoc_sinh} ôn {bai_hoc}"));
  const unknownRes = await api(`/me/prompts/${unknownVar.data.id}/resolve`, "POST", owner.token, { classId: ownClass.id, lessonId: ownLesson.id });
  check("an unknown variable is 400 PROMPT_UNKNOWN_VARIABLE", is(unknownRes, 400, "PROMPT_UNKNOWN_VARIABLE") && unknownRes.data.details?.variables?.[0] === "ten_hoc_sinh", unknownRes.data);
  const fill = 1000 - ownLesson.title.length - 1;
  const at1000 = await create(owner.token, gr("Đúng 1000", `{bai_hoc} ${"x".repeat(fill)}`));
  const at1001 = await create(owner.token, gr("Quá 1000", `{bai_hoc} ${"x".repeat(fill + 1)}`));
  const r1000 = await api(`/me/prompts/${at1000.data.id}/resolve`, "POST", owner.token, { classId: ownClass.id, lessonId: ownLesson.id });
  const r1001 = await api(`/me/prompts/${at1001.data.id}/resolve`, "POST", owner.token, { classId: ownClass.id, lessonId: ownLesson.id });
  check("resolved 1000 characters pass; 1001 is 400 PROMPT_TOO_LONG_RESOLVED", is(r1000, 200) && r1000.data.length === 1000 && is(r1001, 400, "PROMPT_TOO_LONG_RESOLVED") && r1001.data.details?.length === 1001, [r1000.data?.length, r1001.data]);

  // ---------- runs ----------
  const job = (classId, actorId, purpose = "GENERATE_RESOURCE") => db.aiJob.create({
    data: { classId, actorId, purpose, targetKind: purpose === "GENERATE_RESOURCE" ? "TEST" : null, lessonId: ownLesson.id, request: { purpose, itemCount: 1 }, inputSnapshot: {}, inputDigest: "tai08", promptVersion: "test", outputSchemaVersion: "test", provider: "fake", model: "fake", status: "CANCELLED" },
  });
  const ownJob = await job(ownClass.id, owner.id);
  const beforeRun = await db.teacherPrompt.findUnique({ where: { id } });
  const run = await api(`/me/prompts/${id}/runs`, "POST", owner.token, { aiJobId: ownJob.id });
  const afterRun = await db.teacherPrompt.findUnique({ where: { id } });
  check("runs answers 204, sets lastRunAt and keeps updatedAt", run.status === 204 && afterRun.lastRunAt && afterRun.updatedAt.getTime() === beforeRun.updatedAt.getTime(), { status: run.status, afterRun });
  const foreignJob = await job(foreignClass.id, outsider.id);
  const runForeign = await api(`/me/prompts/${id}/runs`, "POST", owner.token, { aiJobId: foreignJob.id });
  check("runs with another teacher's job is 404", runForeign.status === 404, runForeign.data);
  const examJob = await job(ownClass.id, owner.id, "GENERATE_ASSESSMENT");
  const runMismatch = await api(`/me/prompts/${id}/runs`, "POST", owner.token, { aiJobId: examJob.id });
  check("runs with a job of another purpose is 400", is(runMismatch, 400, "VALIDATION_FAILED"), runMismatch.data);

  // ---------- templates ----------
  const templates = await api("/ai/prompt-templates", "GET", owner.token);
  check("templates list the three purposes with summaries only", is(templates, 200) && templates.data.templates.map((t) => t.purpose).join() === "GENERATE_RESOURCE,GENERATE_ASSESSMENT,DRAFT_LAB_CHALLENGE" && templates.data.templates.every((t) => Object.keys(t).sort().join() === "promptVersion,purpose,summaryEn,summaryVi" && t.summaryVi.length < 400), templates.data);

  // ---------- access ----------
  const routes = [
    ["GET", `/me/prompts/${id}`], ["PATCH", `/me/prompts/${id}`, { expectedVersion: 4, pinned: false }], ["POST", `/me/prompts/${id}/duplicate`],
    ["POST", `/me/prompts/${id}/archive`], ["POST", `/me/prompts/${id}/unarchive`], ["DELETE", `/me/prompts/${id}`], ["GET", `/me/prompts/${id}/versions`],
    ["POST", `/me/prompts/${id}/versions/1/restore`, { expectedVersion: 4 }], ["POST", `/me/prompts/${id}/resolve`, { classId: foreignClass.id, lessonId: foreignLesson.id }],
    ["POST", `/me/prompts/${id}/runs`, { aiJobId: foreignJob.id }],
  ];
  const missing = await api(`/me/prompts/${prefix}-missing`, "GET", outsider.token);
  for (const [method, path, payload] of routes) {
    const res = await api(path, method, outsider.token, payload);
    check(`another teacher gets 404 PROMPT_NOT_FOUND on ${method} ${path.replace(id, ":id")}`, is(res, 404, "PROMPT_NOT_FOUND") && JSON.stringify(res.data) === JSON.stringify(missing.data), res.data);
  }
  const untouched = await db.teacherPrompt.findUnique({ where: { id } });
  check("the outsider changed nothing", untouched && untouched.version === 4 && untouched.archivedAt === null && untouched.pinned === true, untouched);
  for (const who of [["student", student], ["parent", parent]])
    for (const [method, path, payload] of [["GET", "/me/prompts"], ["POST", "/me/prompts", gr("x")], ["GET", `/me/prompts/${id}`], ["GET", "/ai/prompt-templates"]]) {
      const res = await api(path, method, who[1].token, payload);
      check(`${who[0]} gets 403 on ${method} ${path.replace(id, ":id")}`, is(res, 403, "FORBIDDEN"), res.data);
    }

  // ---------- 200-prompt limit ----------
  await db.teacherPrompt.createMany({ data: Array.from({ length: 199 }, (_, i) => ({ ownerId: limited.id, purpose: "GENERATE_RESOURCE", title: `Có sẵn ${i}`, titleKey: `có sẵn ${i}`, body: "x", defaults: {} })) });
  const p200 = await create(limited.token, gr("Thứ 200"));
  check("the 200th non-archived prompt is created", is(p200, 201), p200.data);
  const p201 = await create(limited.token, gr("Thứ 201"));
  check("the 201st is 409 PROMPT_LIMIT_REACHED", is(p201, 409, "PROMPT_LIMIT_REACHED"), p201.data);
  const dupAtLimit = await api(`/me/prompts/${p200.data.id}/duplicate`, "POST", limited.token);
  check("duplicate at the limit is 409 PROMPT_LIMIT_REACHED", is(dupAtLimit, 409, "PROMPT_LIMIT_REACHED"), dupAtLimit.data);
  await api(`/me/prompts/${p200.data.id}/archive`, "POST", limited.token);
  const refill = await create(limited.token, gr("Thay chỗ"));
  const unarchiveAtLimit = await api(`/me/prompts/${p200.data.id}/unarchive`, "POST", limited.token);
  check("archiving frees a slot; unarchive at the limit is 409 PROMPT_LIMIT_REACHED", is(refill, 201) && is(unarchiveAtLimit, 409, "PROMPT_LIMIT_REACHED"), [refill.data, unarchiveAtLimit.data]);

  // ---------- delete ----------
  const del = await api(`/me/prompts/${copy1.data.id}`, "DELETE", owner.token);
  const afterDel = await api(`/me/prompts/${copy1.data.id}`, "GET", owner.token);
  const orphanVersions = await db.teacherPromptVersion.count({ where: { promptId: copy1.data.id } });
  check("delete answers 204 and removes the prompt and its versions", del.status === 204 && is(afterDel, 404, "PROMPT_NOT_FOUND") && orphanVersions === 0, { status: del.status, orphanVersions });

  console.log(`\nTAI-08 P1 integration: ${passed} checks passed`);
} finally {
  await db.teacherPrompt.deleteMany({ where: { ownerId: { in: users } } });
  await db.aiJob.deleteMany({ where: { classId: { in: classes } } });
  await db.auditLog.deleteMany({ where: { actorId: { in: users } } });
  await db.classroom.deleteMany({ where: { id: { in: classes } } });
  await db.lesson.deleteMany({ where: { id: { in: lessons } } });
  await db.session.deleteMany({ where: { userId: { in: users } } });
  await db.user.deleteMany({ where: { id: { in: users } } });
  await db.$disconnect();
}
