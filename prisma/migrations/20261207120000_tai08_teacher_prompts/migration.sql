-- TAI-08 (TAI8-T1): teacher prompt library. Expand-only: two new tables and one enum, nothing existing changes.
-- Generated offline with `prisma migrate diff --from-schema-datamodel <schema before TAI-08> --to-schema-datamodel prisma/schema.prisma`,
-- plus the hand-written partial unique index at the end. NOT applied to any database by the author.
-- Hand-written (Prisma cannot express it, so a later `migrate diff` will list it as drift: keep it):
--   "TeacherPrompt_owner_title_active": a title is unique per owner among non-archived prompts, case-insensitive.
--   A violation on create, rename, duplicate, version restore or unarchive maps to 409 PROMPT_TITLE_TAKEN.

-- CreateEnum
CREATE TYPE "TeacherPromptPurpose" AS ENUM ('GENERATE_RESOURCE', 'GENERATE_ASSESSMENT', 'DRAFT_LAB_CHALLENGE');

-- CreateTable
CREATE TABLE "TeacherPrompt" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "purpose" "TeacherPromptPurpose" NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "defaults" JSONB NOT NULL DEFAULT '{}',
    "pinned" BOOLEAN NOT NULL DEFAULT false,
    "archivedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 1,
    "lastRunAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TeacherPrompt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TeacherPromptVersion" (
    "id" TEXT NOT NULL,
    "promptId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "defaults" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TeacherPromptVersion_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TeacherPrompt_ownerId_archivedAt_pinned_updatedAt_idx" ON "TeacherPrompt"("ownerId", "archivedAt", "pinned", "updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "TeacherPromptVersion_promptId_version_key" ON "TeacherPromptVersion"("promptId", "version");

-- AddForeignKey
ALTER TABLE "TeacherPrompt" ADD CONSTRAINT "TeacherPrompt_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeacherPromptVersion" ADD CONSTRAINT "TeacherPromptVersion_promptId_fkey" FOREIGN KEY ("promptId") REFERENCES "TeacherPrompt"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Hand-written: case-insensitive title uniqueness among the owner's non-archived prompts.
CREATE UNIQUE INDEX "TeacherPrompt_owner_title_active" ON "TeacherPrompt" ("ownerId", lower("title")) WHERE "archivedAt" IS NULL;
