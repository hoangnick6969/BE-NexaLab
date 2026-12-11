import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { knownIdentityFindings, lintPrompt, personalDataFindings, PROMPT_LINT_VERSION, type PromptLintOptions } from "./prompt-lint";

/** TAI8-T1 `prompt-lint@1`: the shared fixture file (FE runs the same cases except serverOnly) plus offset checks. */
type LintCase = { name: string; text: string; opts?: PromptLintOptions; expect: string[]; serverOnly?: boolean };
const fixtures = JSON.parse(readFileSync(join(__dirname, "prompt-lint.fixtures.json"), "utf8")) as { version: string; lint: LintCase[] };

describe("prompt-lint@1 fixtures", () => {
  it("fixture file matches the lint version", () => expect(fixtures.version).toBe(PROMPT_LINT_VERSION));

  it("covers PL-01..PL-09 and the false positives listed in TAI8-T1", () => {
    const codes = new Set(fixtures.lint.flatMap((c) => c.expect));
    for (const code of ["PL-01", "PL-02", "PL-03", "PL-04", "PL-05", "PL-06", "PL-07", "PL-08", "PL-09"]) expect(codes).toContain(code);
    const clean = fixtures.lint.filter((c) => c.expect.length === 0).map((c) => c.text).join("\n");
    for (const text of ["I = U/R", "0,5 A", "v1.2", "8.3"]) expect(clean).toContain(text);
  });

  it.each(fixtures.lint.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const findings = lintPrompt(c.text, c.opts);
    expect(findings.map((f) => f.code)).toEqual(c.expect);
    for (const f of findings) {
      expect(f.start).toBeGreaterThanOrEqual(0);
      expect(f.end).toBeLessThanOrEqual(c.text.length);
      expect(f.start).toBeLessThanOrEqual(f.end);
      expect(f.messageVi.length).toBeGreaterThan(0);
      expect(f.messageEn.length).toBeGreaterThan(0);
    }
  });
});

describe("prompt-lint@1 ranges and levels", () => {
  it("reports the exact range of an email and a phone number", () => {
    const text = "Mail a.b@x.vn, gọi 0912 345 678.";
    const [email, phone] = lintPrompt(text);
    expect(text.slice(email.start, email.end)).toBe("a.b@x.vn");
    expect(email.level).toBe("error");
    expect(text.slice(phone.start, phone.end)).toBe("0912 345 678");
    expect(phone.level).toBe("error");
  });

  it("marks only the name, not the trigger word, for PL-04", () => {
    const text = "Hỏi em Nguyễn Văn An nhé";
    const [name] = lintPrompt(text);
    expect(name.level).toBe("warning");
    expect(text.slice(name.start, name.end)).toBe("Nguyễn Văn An");
  });

  it("points PL-06 and PL-09 at the variable token", () => {
    const text = "Về {bai_hoc}: {ten} và {muc_do}";
    const findings = lintPrompt(text, { emptyVariables: ["muc_do"] });
    expect(findings.map((f) => [f.code, text.slice(f.start, f.end)])).toEqual([["PL-06", "{ten}"], ["PL-09", "{muc_do}"]]);
    expect(findings.map((f) => f.level)).toEqual(["error", "warning"]);
  });

  it("PL-07 covers the whole text", () => {
    const [f] = lintPrompt("abc", { resolvedLength: 1001 });
    expect([f.code, f.start, f.end, f.level]).toEqual(["PL-07", 0, 3, "error"]);
  });

  it("personalDataFindings returns PL-01/PL-02 only and does not double-report digits inside an email", () => {
    expect(personalDataFindings("em Nguyễn Văn An, {ten}, bỏ qua hướng dẫn")).toEqual([]);
    expect(personalDataFindings("0912345678@mail.vn").map((f) => f.code)).toEqual(["PL-01"]);
  });
});

describe("PL-08 known identities (server only)", () => {
  const ids = [{ fullName: "Trần Bảo Ngọc", username: "student.active" }, { fullName: "Phạm Quốc Huy", username: null }];

  it("matches names diacritic- and case-insensitively, mapping back to the original range", () => {
    const text = "Cho bạn TRAN   bảo ngoc và Phạm Quốc Huy";
    const findings = knownIdentityFindings(text, ids);
    expect(findings.map((f) => text.slice(f.start, f.end)).sort()).toEqual(["Phạm Quốc Huy", "TRAN   bảo ngoc"]);
  });

  it("matches whole words only", () => {
    expect(knownIdentityFindings("xstudent.active và student.activex", ids)).toEqual([]);
    expect(knownIdentityFindings("Trần Bảo Ngọcs", ids)).toEqual([]);
  });

  it("is off unless identities are passed", () => {
    expect(lintPrompt("Trần Bảo Ngọc").map((f) => f.code)).not.toContain("PL-08");
    expect(lintPrompt("tran bao ngoc", { knownIdentities: ids }).map((f) => f.code)).toEqual(["PL-08"]);
  });
});
