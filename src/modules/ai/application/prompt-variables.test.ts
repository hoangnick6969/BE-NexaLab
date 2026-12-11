import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { slotCount } from "./assessment-blueprint";
import { lintPrompt } from "./prompt-lint";
import {
  MAX_RESOLVED_LENGTH,
  PROMPT_VARIABLES,
  resolvePrompt,
  scanPrompt,
  variableValue,
  type PromptResolveContext,
  type PromptResolution,
  type TeacherPromptPurpose,
} from "./prompt-variables";

/** TAI8-T1 prompt variables: shared resolve fixtures, every variable for each purpose, escapes and the 1000/1001 boundary. */
type ResolveCase = { name: string; purpose: TeacherPromptPurpose; body: string; ctx: PromptResolveContext; expect: PromptResolution };
const fixtures = JSON.parse(readFileSync(join(__dirname, "prompt-lint.fixtures.json"), "utf8")) as { resolve: ResolveCase[] };

const lesson: PromptResolveContext = { lessonTitle: "Định luật Ohm", grade: 8, subject: "Khoa học tự nhiên" };

describe("resolvePrompt fixtures", () => {
  it.each(fixtures.resolve.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    expect(resolvePrompt(c.body, c.purpose, c.ctx)).toEqual(c.expect);
  });
});

describe("variables per purpose", () => {
  it("bai_hoc, khoi and mon resolve the same for every purpose", () => {
    for (const purpose of ["GENERATE_RESOURCE", "GENERATE_ASSESSMENT", "DRAFT_LAB_CHALLENGE"] as const) {
      expect(resolvePrompt("{bai_hoc}|{khoi}|{mon}", purpose, lesson).text).toBe("Định luật Ohm|8|Khoa học tự nhiên");
    }
  });

  it("so_muc follows itemCount, slotCount(sections) and proposalCount", () => {
    const ctx: PromptResolveContext = { itemCount: 7, proposalCount: 2, sections: { mcqCount: 4, writtenCount: 3, lab: null } };
    expect(variableValue("so_muc", "GENERATE_RESOURCE", ctx)).toBe("7");
    expect(variableValue("so_muc", "GENERATE_ASSESSMENT", ctx)).toBe(String(slotCount({ mcqCount: 4, writtenCount: 3, lab: null })));
    expect(variableValue("so_muc", "DRAFT_LAB_CHALLENGE", ctx)).toBe("2");
    const lab = { labId: "l", releaseId: "r", challengeId: "c" };
    expect(variableValue("so_muc", "GENERATE_ASSESSMENT", { sections: { mcqCount: 0, writtenCount: 1, lab } })).toBe(String(slotCount({ mcqCount: 0, writtenCount: 1, lab })));
  });

  it("muc_do has a value for GENERATE_RESOURCE only", () => {
    expect(variableValue("muc_do", "GENERATE_RESOURCE", { difficulty: "STANDARD" })).toBe("Vừa");
    expect(variableValue("muc_do", "GENERATE_ASSESSMENT", { difficulty: "STANDARD" })).toBe("");
    expect(variableValue("muc_do", "DRAFT_LAB_CHALLENGE", { difficulty: "STANDARD" })).toBe("");
  });

  it("loai labels each purpose", () => {
    expect(variableValue("loai", "GENERATE_RESOURCE", { targetKind: "DECK" })).toBe("Thẻ ghi nhớ");
    expect(variableValue("loai", "GENERATE_ASSESSMENT", { assessmentType: "REGULAR_15M" })).toBe("Kiểm tra 15 phút");
    expect(variableValue("loai", "DRAFT_LAB_CHALLENGE", {})).toBe("Thử thách lab");
  });

  it("the allowlist is exactly the contract's six names", () => {
    expect([...PROMPT_VARIABLES].sort()).toEqual(["bai_hoc", "khoi", "loai", "mon", "muc_do", "so_muc"]);
  });
});

describe("scanPrompt", () => {
  it("returns variable ranges and treats escaped braces as text", () => {
    const body = "a {{x}} {bai_hoc} }}";
    const segments = scanPrompt(body);
    expect(segments.filter((s) => s.kind === "variable").map((s) => body.slice(s.start, s.end))).toEqual(["{bai_hoc}"]);
    expect(segments.map((s) => (s.kind === "text" ? s.value : `<${s.name}>`)).join("")).toBe("a {x} <bai_hoc> }");
  });
});

describe("1000 / 1001 resolved boundary", () => {
  const body = (filler: number) => `{bai_hoc} ${"x".repeat(filler)}`;
  const ctx = { lessonTitle: "Định luật Ohm" };
  const filler = MAX_RESOLVED_LENGTH - "Định luật Ohm ".length;

  it("1000 characters can run (no PL-07)", () => {
    const resolved = resolvePrompt(body(filler), "GENERATE_RESOURCE", ctx);
    expect(resolved.text.length).toBe(1000);
    expect(lintPrompt(body(filler), { resolvedLength: resolved.text.length }).map((f) => f.code)).toEqual([]);
  });

  it("1001 characters raise PL-07", () => {
    const resolved = resolvePrompt(body(filler + 1), "GENERATE_RESOURCE", ctx);
    expect(resolved.text.length).toBe(1001);
    expect(lintPrompt(body(filler + 1), { resolvedLength: resolved.text.length }).map((f) => f.code)).toEqual(["PL-07"]);
  });

  it("an unknown variable raises PL-06 through the resolution", () => {
    const resolved = resolvePrompt("{ten_hoc_sinh}", "GENERATE_RESOURCE", ctx);
    expect(resolved.unknown).toEqual(["ten_hoc_sinh"]);
    expect(lintPrompt("{ten_hoc_sinh}", { unknownVariables: resolved.unknown }).map((f) => f.code)).toEqual(["PL-06"]);
  });
});
