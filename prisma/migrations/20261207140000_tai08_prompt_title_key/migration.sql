-- TAI-08: Vietnamese-aware prompt title uniqueness. Expand-only: one new column on TeacherPrompt and one index swapped.
-- Written by hand; NOT applied to any database by the author. Apply it only through the guarded `npm run db:migrate` on an
-- isolated database.
--
-- Why: the previous partial unique index ("ownerId", lower("title")) folds only ASCII on a C-locale database, so "BẢN" and
-- "bản" counted as different titles. The service now writes TeacherPrompt."titleKey" = promptTitleKey(title) (trim, every
-- whitespace run collapsed to one space, Unicode NFC, toLocaleLowerCase("vi"); diacritics kept) on create, rename,
-- duplicate, version restore and unarchive, and compares titleKey in every uniqueness pre-check.
--
-- Backfill: existing rows get the closest SQL equivalent. On a C-locale database lower() still folds only ASCII here, so a
-- backfilled key can keep non-ASCII capitals; the service rewrites the key on the row's next content save, version restore
-- or unarchive. If two active titles of one owner differ only in whitespace runs or NFC form, the CREATE UNIQUE INDEX
-- below fails: rename or archive one of them, then re-run.
--
-- Hand-written index (Prisma cannot express a partial index, so a later `migrate diff` lists it as drift: keep it):
--   "TeacherPrompt_owner_titleKey_active": titleKey is unique per owner among non-archived prompts.
--   A violation on create, rename, duplicate, version restore or unarchive maps to 409 PROMPT_TITLE_TAKEN.

-- AlterTable: add nullable, backfill, then require.
ALTER TABLE "TeacherPrompt" ADD COLUMN "titleKey" TEXT;

UPDATE "TeacherPrompt" SET "titleKey" = lower(regexp_replace(btrim(normalize("title", NFC)), '\s+', ' ', 'g'));

ALTER TABLE "TeacherPrompt" ALTER COLUMN "titleKey" SET NOT NULL;

-- Replace the lower("title") index of 20261207120000_tai08_teacher_prompts.
DROP INDEX IF EXISTS "TeacherPrompt_owner_title_active";

CREATE UNIQUE INDEX "TeacherPrompt_owner_titleKey_active" ON "TeacherPrompt" ("ownerId", "titleKey") WHERE "archivedAt" IS NULL;
