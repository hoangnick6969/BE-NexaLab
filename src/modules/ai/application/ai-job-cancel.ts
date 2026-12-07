import { audit, type AuditActor } from "../../../common/audit";
import { PROMPT_ASSIST_PURPOSE } from "./ai-job-contract";
import type { AiCreditsService } from "./credits.service";

/**
 * Shared PENDING/RUNNING -> CANCELLED transition (extracted from AiJobsService.cancel for TAI-08 P2), run inside the
 * caller's transaction: a conditional update on the status the caller read, the full REFUND of a reservation (TAI-05)
 * and the `ai_job.cancel` audit row. For a TEACHER_PROMPT_ASSIST job the linked AI PromptMessage is set to CANCELLED in
 * the same transaction (updateMany by aiJobId: a message deleted meanwhile is 0 rows, never an error).
 * Returns false when the job was no longer in `fromStatus` (the runner moved it); the caller reads again.
 */
export async function cancelAiJob(
  tx: any,
  credits: AiCreditsService | undefined,
  job: { id: string; fromStatus: string; purpose: string; classId?: string },
  actor: AuditActor,
): Promise<boolean> {
  const result = await tx.aiJob.updateMany({
    where: { id: job.id, ...(job.classId ? { classId: job.classId } : {}), status: job.fromStatus },
    data: { status: "CANCELLED", cancelledAt: new Date(), leaseUntil: null },
  });
  if (result.count !== 1) return false;
  // TAI-05: a cancelled job refunds in full in this same transaction (a late provider result is discarded).
  const settled = credits ? await credits.finalize(tx, job.id, { kind: "REFUND" }) : {};
  if (job.purpose === PROMPT_ASSIST_PURPOSE) await tx.promptMessage.updateMany({ where: { aiJobId: job.id }, data: { status: "CANCELLED" } });
  await audit(tx, { actor, action: "ai_job.cancel", targetType: "AiJob", targetId: job.id, after: { fromStatus: job.fromStatus, ...settled } });
  return true;
}
