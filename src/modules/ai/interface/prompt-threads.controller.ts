import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Query, Req } from "@nestjs/common";
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from "@nestjs/swagger";
import { Roles } from "../../../common/decorators";
import { PromptThreadsService } from "../application/prompt-threads.service";

/**
 * TAI-08 P2 Q&A thread routes (implementation-contract.md "HTTP contract / P2 — Q&A threads"). Teacher role only; a
 * thread that is not the caller's answers 404 THREAD_NOT_FOUND. Each question is a TEACHER_PROMPT_ASSIST AiJob that the
 * ordinary runner processes; the client polls GET me/prompt-threads/:id while an answer is PENDING or RUNNING.
 */
@ApiTags("Teacher AI prompt Q&A")
@ApiBearerAuth()
@Controller()
export class PromptThreadsController {
  // Explicit token: the tsx dev runtime emits no decorator metadata.
  constructor(@Inject(PromptThreadsService) private service: PromptThreadsService) {}

  @Roles("TEACHER")
  @Get("me/prompt-threads")
  @ApiOperation({ summary: "Own Q&A threads, most recently active first; ?promptId=" })
  list(@Req() req: any, @Query() query: unknown) {
    return this.service.list(req, query);
  }

  @Roles("TEACHER")
  @Post("me/prompt-threads")
  @HttpCode(201)
  @ApiOperation({ summary: "Create a thread bound to an owned class and an available lesson; 409 THREAD_LIMIT_REACHED at 100" })
  create(@Req() req: any, @Body() body: unknown) {
    return this.service.create(req, body);
  }

  @Roles("TEACHER")
  @Delete("me/prompt-threads")
  @HttpCode(204)
  @ApiOperation({ summary: "Delete all own threads (active answers are cancelled and refunded, job text redacted)" })
  async removeAll(@Req() req: any) {
    await this.service.removeAll(req);
  }

  @Roles("TEACHER")
  @Get("me/prompt-threads/:id")
  @ApiOperation({ summary: "One own thread with its messages, oldest first" })
  get(@Param("id") id: string, @Req() req: any) {
    return this.service.get(id, req);
  }

  @Roles("TEACHER")
  @Patch("me/prompt-threads/:id")
  @ApiOperation({ summary: "Rename a thread" })
  rename(@Param("id") id: string, @Req() req: any, @Body() body: unknown) {
    return this.service.rename(id, req, body);
  }

  @Roles("TEACHER")
  @Delete("me/prompt-threads/:id")
  @HttpCode(204)
  @ApiOperation({ summary: "Delete a thread (an active answer is cancelled and refunded, job text redacted)" })
  async remove(@Param("id") id: string, @Req() req: any) {
    await this.service.remove(id, req);
  }

  @Roles("TEACHER")
  @Post("me/prompt-threads/:id/estimate")
  @HttpCode(200)
  @ApiOperation({ summary: "Credit estimate of one answer ({ enabled, credits, pricingVersion, available }); writes nothing" })
  estimate(@Param("id") id: string, @Req() req: any) {
    return this.service.estimate(id, req);
  }

  @Roles("TEACHER")
  @Post("me/prompt-threads/:id/messages")
  @HttpCode(202)
  @ApiHeader({ name: "Idempotency-Key", required: true })
  @ApiOperation({ summary: "Ask a question: 202 { teacherMessage, aiMessage (PENDING) }; 503 AI_PROVIDER_NOT_CONFIGURED without a runner" })
  ask(@Param("id") id: string, @Req() req: any, @Body() body: unknown) {
    return this.service.ask(id, req, body);
  }

  @Roles("TEACHER")
  @Post("me/prompt-threads/:id/messages/:messageId/cancel")
  @HttpCode(200)
  @ApiOperation({ summary: "Cancel a PENDING/RUNNING answer (refund included); 409 AI_JOB_NOT_CANCELLABLE when it already ended" })
  cancel(@Param("id") id: string, @Param("messageId") messageId: string, @Req() req: any) {
    return this.service.cancelMessage(id, messageId, req);
  }
}
