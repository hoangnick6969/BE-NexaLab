import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Query, Req } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { Roles } from "../../../common/decorators";
import { PromptsService } from "../application/prompts.service";

/**
 * TAI-08 P1 prompt library routes (implementation-contract.md "HTTP contract / P1 — prompts"). Teacher role only; a
 * prompt that is not the caller's answers 404 PROMPT_NOT_FOUND. "Run" stays the existing POST classes/:id/ai-jobs.
 */
@ApiTags("Teacher AI prompts")
@ApiBearerAuth()
@Controller()
export class PromptsController {
  // Explicit token: the tsx dev runtime emits no decorator metadata.
  constructor(@Inject(PromptsService) private service: PromptsService) {}

  @Roles("TEACHER")
  @Get("me/prompts")
  @ApiOperation({ summary: "Own prompts (summaries), pinned first then most recently updated; ?purpose=&q=&archived=false" })
  list(@Req() req: any, @Query() query: unknown) {
    return this.service.list(req, query);
  }

  @Roles("TEACHER")
  @Post("me/prompts")
  @HttpCode(201)
  @ApiOperation({ summary: "Create a prompt (version 1); 409 PROMPT_TITLE_TAKEN / PROMPT_LIMIT_REACHED" })
  create(@Req() req: any, @Body() body: unknown) {
    return this.service.create(req, body);
  }

  @Roles("TEACHER")
  @Get("me/prompts/:id")
  @ApiOperation({ summary: "One own prompt" })
  get(@Param("id") id: string, @Req() req: any) {
    return this.service.get(id, req);
  }

  @Roles("TEACHER")
  @Patch("me/prompts/:id")
  @ApiOperation({ summary: "Edit title/body/defaults (new version) or pin; 409 PROMPT_VERSION_CONFLICT on a stale expectedVersion" })
  update(@Param("id") id: string, @Req() req: any, @Body() body: unknown) {
    return this.service.update(id, req, body);
  }

  @Roles("TEACHER")
  @Post("me/prompts/:id/duplicate")
  @HttpCode(201)
  @ApiOperation({ summary: "Copy a prompt as \"<title> (bản sao)\"" })
  duplicate(@Param("id") id: string, @Req() req: any) {
    return this.service.duplicate(id, req);
  }

  @Roles("TEACHER")
  @Post("me/prompts/:id/archive")
  @HttpCode(200)
  @ApiOperation({ summary: "Archive a prompt (no new version)" })
  archive(@Param("id") id: string, @Req() req: any) {
    return this.service.archive(id, req);
  }

  @Roles("TEACHER")
  @Post("me/prompts/:id/unarchive")
  @HttpCode(200)
  @ApiOperation({ summary: "Unarchive a prompt (no new version); 409 PROMPT_TITLE_TAKEN / PROMPT_LIMIT_REACHED" })
  unarchive(@Param("id") id: string, @Req() req: any) {
    return this.service.unarchive(id, req);
  }

  @Roles("TEACHER")
  @Delete("me/prompts/:id")
  @HttpCode(204)
  @ApiOperation({ summary: "Delete a prompt and its versions" })
  async remove(@Param("id") id: string, @Req() req: any) {
    await this.service.remove(id, req);
  }

  @Roles("TEACHER")
  @Get("me/prompts/:id/versions")
  @ApiOperation({ summary: "Kept versions of a prompt, newest first (v1 and the latest 50)" })
  versions(@Param("id") id: string, @Req() req: any) {
    return this.service.versions(id, req);
  }

  @Roles("TEACHER")
  @Post("me/prompts/:id/versions/:version/restore")
  @HttpCode(200)
  @ApiOperation({ summary: "Restore an earlier version as a new version; 404 PROMPT_VERSION_NOT_FOUND when pruned" })
  restore(@Param("id") id: string, @Param("version") version: string, @Req() req: any, @Body() body: unknown) {
    return this.service.restore(id, version, req, body);
  }

  @Roles("TEACHER")
  @Post("me/prompts/:id/resolve")
  @HttpCode(200)
  @ApiOperation({ summary: "Resolve the prompt's variables for an owned class and an available lesson, with lint findings" })
  resolve(@Param("id") id: string, @Req() req: any, @Body() body: unknown) {
    return this.service.resolve(id, req, body);
  }

  @Roles("TEACHER")
  @Post("me/prompts/:id/runs")
  @HttpCode(204)
  @ApiOperation({ summary: "Record that the caller ran this prompt as one of their AI jobs (sets lastRunAt)" })
  async recordRun(@Param("id") id: string, @Req() req: any, @Body() body: unknown) {
    await this.service.recordRun(id, req, body);
  }

  @Roles("TEACHER")
  @Get("ai/prompt-templates")
  @ApiOperation({ summary: "Summaries of the code-owned system prompts per purpose (never the prompt text)" })
  templates() {
    return this.service.templates();
  }
}
