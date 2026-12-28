import { describe, expect, it } from "vitest";
import { summarizeLabUnderstanding, summarizeTeacherSupport } from "./parent-insights";

const at = (iso: string) => new Date(iso);

describe("parent lab understanding summary", () => {
  it("classifies understanding levels, trends, and counts without leaking content", () => {
    const out = summarizeLabUnderstanding(
      [
        { contentId: "circuit", status: "completed", score: 100, attemptsCount: 2, lastHintLevel: 1, updatedAt: at("2026-12-01T10:00:00Z") },
        { contentId: "chemistry", status: "in_progress", score: 25, attemptsCount: 2, lastHintLevel: 3, updatedAt: at("2026-12-02T10:00:00Z") },
      ],
      [
        { id: "a1", challengeId: "c1", labId: "circuit", verdict: "failed", durationMs: 20000, createdAt: at("2026-12-01T09:00:00Z") },
        { id: "a2", challengeId: "c1", labId: "circuit", verdict: "passed", durationMs: 14000, createdAt: at("2026-12-01T09:30:00Z") },
        { id: "a3", challengeId: "c2", labId: "chemistry", verdict: "failed", durationMs: 30000, createdAt: at("2026-12-02T09:00:00Z") },
        { id: "a4", challengeId: "c2", labId: "chemistry", verdict: "failed", durationMs: 26000, createdAt: at("2026-12-02T09:20:00Z") },
      ],
      [
        { labId: "circuit", level: 1, createdAt: at("2026-12-01T09:10:00Z") },
        { labId: "circuit", level: 0, createdAt: at("2026-12-01T09:15:00Z") },
        { labId: "chemistry", level: 3, createdAt: at("2026-12-02T09:05:00Z") },
        { labId: "chemistry", level: 4, createdAt: at("2026-12-02T09:15:00Z") },
      ],
      [
        { createdAt: at("2026-12-03T08:00:00Z"), passed: true },
        { createdAt: at("2026-12-03T08:10:00Z"), passed: false },
      ],
      new Map([
        ["circuit", "Mạch điện"],
        ["chemistry", "Phản ứng hóa học"],
      ]),
    );

    expect(out.totalLabs).toBe(2);
    expect(out.completedLabs).toBe(1);
    expect(out.totalAttempts).toBe(4);
    expect(out.passedAttempts).toBe(1);
    expect(out.failedAttempts).toBe(3);
    expect(out.overallPassRate).toBe(25);
    expect(out.totalHints).toBe(3);
    expect(out.highHelpCount).toBe(2);
    expect(out.reflections).toBe(1);
    expect(out.quizAttempts).toBe(2);
    expect(out.quizPassed).toBe(1);
    expect(out.overallLevel).toBe("needs_support");

    const chem = out.labs.find((l) => l.labId === "chemistry")!;
    expect(chem.understandingLevel).toBe("needs_support");
    expect(chem.highHelpCount).toBe(2);
    expect(chem.trend).toBe("steady");

    const circuit = out.labs.find((l) => l.labId === "circuit")!;
    expect(circuit.understandingLevel).toBe("solid");
    expect(circuit.trend).toBe("improving");
    expect(circuit.avgDurationSec).toBe(17);
    expect(circuit.reflections).toBe(1);
    expect(out.lastActivityAt).toBe("2026-12-03T08:10:00.000Z");
  });

  it("handles empty records cleanly", () => {
    const out = summarizeLabUnderstanding([], [], [], [], new Map());
    expect(out).toMatchObject({
      totalLabs: 0,
      completedLabs: 0,
      totalAttempts: 0,
      overallPassRate: null,
      totalHints: 0,
      reflections: 0,
      overallLevel: "new",
      lastActivityAt: null,
      labs: [],
    });
  });
});

describe("parent teacher support summary", () => {
  it("aggregates objective support signals across classes with average response hours", () => {
    const out = summarizeTeacherSupport([
      {
        classId: "c-8a",
        className: "8A",
        grade: 8,
        teacherName: "Cô Minh Anh",
        publishedResources: 5,
        assignedTasks: 3,
        guardianVerified: true,
        writtenGrades: [{ submittedAt: at("2026-12-01T08:00:00Z"), decidedAt: at("2026-12-01T14:00:00Z") }], // 6h
        exploreReviews: [{ submittedAt: at("2026-12-02T08:00:00Z"), reviewedAt: at("2026-12-02T10:00:00Z") }], // 2h
        labAdditionalGrades: [],
        insightsAcknowledged: 2,
        gateOverridesActive: 1,
        deadlineExtensions: 1,
        activityDates: [at("2026-12-02T10:00:00Z")],
      },
      {
        classId: "c-8b",
        className: "CLB STEM",
        grade: 8,
        teacherName: "Thầy Minh",
        publishedResources: 2,
        assignedTasks: 1,
        guardianVerified: false,
        writtenGrades: [],
        exploreReviews: [],
        labAdditionalGrades: [{ submittedAt: at("2026-12-03T08:00:00Z"), gradedAt: at("2026-12-03T18:00:00Z") }], // 10h
        insightsAcknowledged: 0,
        gateOverridesActive: 0,
        deadlineExtensions: 0,
        activityDates: [at("2026-12-03T18:00:00Z")],
      },
    ]);

    expect(out.totals).toEqual({
      classesCount: 2,
      publishedResources: 7,
      assignedTasks: 4,
      feedbackCount: 3,
      avgResponseHours: 6, // (6 + 2 + 10) / 3
      insightsAcknowledged: 2,
      gateOverridesActive: 1,
      deadlineExtensions: 1,
      guardianVerifiedClasses: 1,
      lastTeacherActionAt: "2026-12-03T18:00:00.000Z",
    });
    expect(out.classes[0].avgResponseHours).toBe(4); // (6 + 2) / 2
    expect(out.classes[1].avgResponseHours).toBe(10);
  });

  it("handles zero classes cleanly", () => {
    const out = summarizeTeacherSupport([]);
    expect(out.totals.classesCount).toBe(0);
    expect(out.totals.avgResponseHours).toBeNull();
    expect(out.totals.lastTeacherActionAt).toBeNull();
    expect(out.classes).toEqual([]);
  });
});
