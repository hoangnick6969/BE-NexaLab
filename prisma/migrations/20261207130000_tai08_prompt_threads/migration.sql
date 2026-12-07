-- TAI-08 (TAI8-T5): teacher Q&A threads (P2). Expand-only: two new tables and one enum, nothing existing changes.
-- Written by hand to match `prisma migrate diff` output for the PromptThread / PromptMessage models in prisma/schema.prisma.
-- NOT applied to any database by the author; apply it only through the guarded `npm run db:migrate` on an isolated database.
-- PromptMessage.aiJobId deliberately has no foreign key: the runner writes the AI message with updateMany by aiJobId, so a
-- message deleted with its thread is a no-op, and redacted AiJob rows outlive their messages for the credits ledger.

-- CreateEnum
CREATE TYPE "PromptMessageRole" AS ENUM ('TEACHER', 'AI');

-- CreateTable
CREATE TABLE "PromptThread" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "promptId" TEXT,
    "classId" TEXT NOT NULL,
    "lessonId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PromptThread_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PromptMessage" (
    "id" TEXT NOT NULL,
    "threadId" TEXT NOT NULL,
    "role" "PromptMessageRole" NOT NULL,
    "body" TEXT NOT NULL,
    "suggestedPrompt" TEXT,
    "aiJobId" TEXT,
    "status" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PromptMessage_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PromptThread_ownerId_updatedAt_idx" ON "PromptThread"("ownerId", "updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "PromptMessage_aiJobId_key" ON "PromptMessage"("aiJobId");

-- CreateIndex
CREATE INDEX "PromptMessage_threadId_createdAt_idx" ON "PromptMessage"("threadId", "createdAt");

-- AddForeignKey
ALTER TABLE "PromptThread" ADD CONSTRAINT "PromptThread_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PromptThread" ADD CONSTRAINT "PromptThread_promptId_fkey" FOREIGN KEY ("promptId") REFERENCES "TeacherPrompt"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PromptThread" ADD CONSTRAINT "PromptThread_classId_fkey" FOREIGN KEY ("classId") REFERENCES "Classroom"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PromptMessage" ADD CONSTRAINT "PromptMessage_threadId_fkey" FOREIGN KEY ("threadId") REFERENCES "PromptThread"("id") ON DELETE CASCADE ON UPDATE CASCADE;
