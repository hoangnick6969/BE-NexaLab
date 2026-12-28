/**
 * Pure parent-facing aggregators built strictly from existing NexaLab tables.
 *
 * Privacy & fairness boundaries (BR-11, C1 SPEC):
 * - Never returns hint text, rule snapshots, quiz answers, raw lab state, similarity flags,
 *   or teacher-only notes (`InsightAcknowledgement.note`, `LateDecision.note`, etc.).
 * - Teacher support is presented as objective activity facts (feedback counts, response hours,
 *   published materials, acknowledgements, gate unlocks, deadline revisions) — never a subjective score.
 */

export type UnderstandingLevel = "solid" | "developing" | "needs_support" | "new";
export type UnderstandingTrend = "improving" | "steady" | "struggling" | null;

export type ProgressInput = {
  contentId: string;
  status: string;
  score: number;
  attemptsCount: number;
  lastHintLevel: number;
  updatedAt: Date;
};

export type AttemptInput = {
  id: string;
  challengeId: string;
  labId: string;
  verdict: string;
  durationMs: number;
  createdAt: Date;
};

export type HintCountInput = {
  labId: string | null;
  level: number;
  createdAt: Date;
};

export type QuizAttemptInput = {
  createdAt: Date;
  passed: boolean;
};

export type LabUnderstandingRow = {
  labId: string;
  labTitle: string;
  status: string;
  score: number;
  attemptsCount: number;
  lastHintLevel: number;
  passedCount: number;
  partialCount: number;
  failedCount: number;
  passRate: number | null;
  avgDurationSec: number | null;
  helpTotal: number;
  highHelpCount: number;
  reflections: number;
  understandingLevel: UnderstandingLevel;
  trend: UnderstandingTrend;
  lastActivityAt: string | null;
};

export type LabUnderstandingSummary = {
  totalLabs: number;
  completedLabs: number;
  totalAttempts: number;
  passedAttempts: number;
  partialAttempts: number;
  failedAttempts: number;
  overallPassRate: number | null;
  totalHints: number;
  highHelpCount: number;
  reflections: number;
  quizAttempts: number;
  quizPassed: number;
  lastActivityAt: string | null;
  overallLevel: UnderstandingLevel;
  labs: LabUnderstandingRow[];
};

function verdictScore(verdict: string): number {
  if (verdict === "passed") return 2;
  if (verdict === "partial") return 1;
  return 0;
}

function classifyTrend(attemptsNewestFirst: readonly AttemptInput[]): UnderstandingTrend {
  if (attemptsNewestFirst.length < 2) return null;
  const chrono = [...attemptsNewestFirst].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const mid = Math.floor(chrono.length / 2);
  const early = chrono.slice(0, mid);
  const recent = chrono.slice(mid);
  const earlyAvg = early.reduce((sum, a) => sum + verdictScore(a.verdict), 0) / early.length;
  const recentAvg = recent.reduce((sum, a) => sum + verdictScore(a.verdict), 0) / recent.length;
  if (recentAvg - earlyAvg >= 0.4) return "improving";
  if (earlyAvg - recentAvg >= 0.4) return "struggling";
  return "steady";
}

function classifyUnderstanding(row: {
  status: string;
  score: number;
  attemptsCount: number;
  passedCount: number;
  partialCount: number;
  failedCount: number;
  passRate: number | null;
  highHelpCount: number;
  lastHintLevel: number;
}): UnderstandingLevel {
  const evaluated = row.passedCount + row.partialCount + row.failedCount;
  if (evaluated === 0 && row.attemptsCount === 0 && row.status !== "completed") return "new";

  const highHelpRatio = evaluated > 0 ? row.highHelpCount / evaluated : 0;
  if (row.status === "completed") {
    if (row.lastHintLevel >= 4 || highHelpRatio >= 1.5) return "developing";
    return "solid";
  }

  if (row.passRate !== null && row.passRate >= 70 && row.highHelpCount <= 1) return "solid";
  if (evaluated >= 2 && row.passedCount === 0 && (row.failedCount >= 2 || row.highHelpCount >= 2 || row.lastHintLevel >= 3)) {
    return "needs_support";
  }
  if (row.score < 40 && evaluated >= 2 && row.passedCount === 0) return "needs_support";
  return "developing";
}

function latestIso(dates: Array<Date | null | undefined>): string | null {
  let best = 0;
  for (const d of dates) {
    if (!d) continue;
    const ms = d.getTime();
    if (ms > best) best = ms;
  }
  return best > 0 ? new Date(best).toISOString() : null;
}

export function summarizeLabUnderstanding(
  progress: readonly ProgressInput[],
  attempts: readonly AttemptInput[],
  hints: readonly HintCountInput[],
  quizzes: readonly QuizAttemptInput[],
  labTitles: ReadonlyMap<string, string>,
): LabUnderstandingSummary {
  const progressByLab = new Map<string, ProgressInput>();
  for (const p of progress) progressByLab.set(p.contentId, p);

  const attemptsByLab = new Map<string, AttemptInput[]>();
  for (const a of attempts) {
    const list = attemptsByLab.get(a.labId) ?? [];
    list.push(a);
    attemptsByLab.set(a.labId, list);
  }

  const hintsByLab = new Map<string, { total: number; high: number; reflections: number; maxLevel: number; lastAt: Date | null }>();
  let totalHints = 0;
  let totalHighHelp = 0;
  let totalReflections = 0;
  for (const h of hints) {
    if (h.level === 0) totalReflections += 1;
    else if (h.level >= 1 && h.level <= 4) {
      totalHints += 1;
      if (h.level >= 3) totalHighHelp += 1;
    } else continue;

    if (!h.labId) continue;
    const bucket = hintsByLab.get(h.labId) ?? { total: 0, high: 0, reflections: 0, maxLevel: 0, lastAt: null };
    if (h.level === 0) bucket.reflections += 1;
    else {
      bucket.total += 1;
      if (h.level >= 3) bucket.high += 1;
      if (h.level > bucket.maxLevel) bucket.maxLevel = h.level;
    }
    if (!bucket.lastAt || h.createdAt.getTime() > bucket.lastAt.getTime()) bucket.lastAt = h.createdAt;
    hintsByLab.set(h.labId, bucket);
  }

  const allLabIds = new Set<string>([...progressByLab.keys(), ...attemptsByLab.keys(), ...hintsByLab.keys()]);
  const labs: LabUnderstandingRow[] = [];

  for (const labId of allLabIds) {
    const p = progressByLab.get(labId);
    const labAttempts = (attemptsByLab.get(labId) ?? []).slice().sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    const h = hintsByLab.get(labId);

    const passedCount = labAttempts.filter((a) => a.verdict === "passed").length;
    const partialCount = labAttempts.filter((a) => a.verdict === "partial").length;
    const failedCount = labAttempts.filter((a) => a.verdict !== "passed" && a.verdict !== "partial").length;
    const evaluated = labAttempts.length;
    const passRate = evaluated > 0 ? Math.round((passedCount / evaluated) * 100) : null;
    const avgDurationSec = evaluated > 0 ? Math.round(labAttempts.reduce((sum, a) => sum + Math.max(0, a.durationMs), 0) / evaluated / 1000) : null;

    const status = p?.status ?? (passedCount > 0 ? "completed" : evaluated > 0 ? "in_progress" : "not_started");
    const score = p ? Math.round(p.score) : passedCount > 0 ? 100 : partialCount > 0 ? 50 : 0;
    const attemptsCount = Math.max(p?.attemptsCount ?? 0, evaluated);
    const lastHintLevel = Math.max(p?.lastHintLevel ?? 0, h?.maxLevel ?? 0);
    const helpTotal = h?.total ?? 0;
    const highHelpCount = h?.high ?? 0;
    const reflections = h?.reflections ?? 0;

    labs.push({
      labId,
      labTitle: labTitles.get(labId) ?? labId,
      status,
      score,
      attemptsCount,
      lastHintLevel,
      passedCount,
      partialCount,
      failedCount,
      passRate,
      avgDurationSec,
      helpTotal,
      highHelpCount,
      reflections,
      understandingLevel: classifyUnderstanding({
        status,
        score,
        attemptsCount,
        passedCount,
        partialCount,
        failedCount,
        passRate,
        highHelpCount,
        lastHintLevel,
      }),
      trend: classifyTrend(labAttempts),
      lastActivityAt: latestIso([p?.updatedAt, labAttempts[0]?.createdAt, h?.lastAt]),
    });
  }

  labs.sort((a, b) => {
    const ta = a.lastActivityAt ?? "";
    const tb = b.lastActivityAt ?? "";
    if (ta !== tb) return ta < tb ? 1 : -1;
    return a.labId.localeCompare(b.labId);
  });

  const passedAttempts = attempts.filter((a) => a.verdict === "passed").length;
  const partialAttempts = attempts.filter((a) => a.verdict === "partial").length;
  const failedAttempts = attempts.length - passedAttempts - partialAttempts;
  const overallPassRate = attempts.length > 0 ? Math.round((passedAttempts / attempts.length) * 100) : null;
  const completedLabs = labs.filter((l) => l.status === "completed").length;

  const quizPassed = quizzes.filter((q) => q.passed).length;
  const lastActivityAt = latestIso([
    ...labs.map((l) => (l.lastActivityAt ? new Date(l.lastActivityAt) : null)),
    ...quizzes.map((q) => q.createdAt),
  ]);

  let overallLevel: UnderstandingLevel = "new";
  if (labs.length > 0) {
    const needsCount = labs.filter((l) => l.understandingLevel === "needs_support").length;
    const solidCount = labs.filter((l) => l.understandingLevel === "solid").length;
    const activeLabs = labs.filter((l) => l.understandingLevel !== "new").length;
    if (activeLabs === 0) overallLevel = "new";
    else if (needsCount > 0 && needsCount >= solidCount) overallLevel = "needs_support";
    else if (solidCount === activeLabs || (completedLabs > 0 && needsCount === 0 && (overallPassRate ?? 100) >= 65)) overallLevel = "solid";
    else overallLevel = "developing";
  }

  return {
    totalLabs: labs.length,
    completedLabs,
    totalAttempts: attempts.length,
    passedAttempts,
    partialAttempts,
    failedAttempts,
    overallPassRate,
    totalHints,
    highHelpCount: totalHighHelp,
    reflections: totalReflections,
    quizAttempts: quizzes.length,
    quizPassed,
    lastActivityAt,
    overallLevel,
    labs,
  };
}

export type TeacherClassRaw = {
  classId: string;
  className: string;
  grade: number;
  teacherName: string;
  publishedResources: number;
  assignedTasks: number;
  guardianVerified: boolean;
  writtenGrades: Array<{ submittedAt: Date; decidedAt: Date }>;
  exploreReviews: Array<{ submittedAt: Date; reviewedAt: Date }>;
  labAdditionalGrades: Array<{ submittedAt: Date; gradedAt: Date }>;
  insightsAcknowledged: number;
  gateOverridesActive: number;
  deadlineExtensions: number;
  activityDates: Date[];
};

export type TeacherClassSupport = {
  classId: string;
  className: string;
  grade: number;
  teacherName: string;
  publishedResources: number;
  assignedTasks: number;
  guardianVerified: boolean;
  writtenGradedCount: number;
  exploreReviewedCount: number;
  labAdditionalGradedCount: number;
  feedbackCount: number;
  avgResponseHours: number | null;
  insightsAcknowledged: number;
  gateOverridesActive: number;
  deadlineExtensions: number;
  lastTeacherActionAt: string | null;
};

export type TeacherSupportSummary = {
  totals: {
    classesCount: number;
    publishedResources: number;
    assignedTasks: number;
    feedbackCount: number;
    avgResponseHours: number | null;
    insightsAcknowledged: number;
    gateOverridesActive: number;
    deadlineExtensions: number;
    guardianVerifiedClasses: number;
    lastTeacherActionAt: string | null;
  };
  classes: TeacherClassSupport[];
};

function responseHours(pairs: Array<{ start: Date; end: Date }>): number[] {
  const result: number[] = [];
  for (const { start, end } of pairs) {
    const diffMs = end.getTime() - start.getTime();
    if (diffMs >= 0) result.push(diffMs / 3600000);
  }
  return result;
}

function roundOneDecimal(hours: number[]): number | null {
  if (!hours.length) return null;
  const avg = hours.reduce((sum, h) => sum + h, 0) / hours.length;
  return Math.round(avg * 10) / 10;
}

export function summarizeTeacherSupport(rawClasses: readonly TeacherClassRaw[]): TeacherSupportSummary {
  const allHours: number[] = [];
  const allDates: Date[] = [];

  const classes: TeacherClassSupport[] = rawClasses.map((c) => {
    const hours = responseHours([
      ...c.writtenGrades.map((w) => ({ start: w.submittedAt, end: w.decidedAt })),
      ...c.exploreReviews.map((e) => ({ start: e.submittedAt, end: e.reviewedAt })),
      ...c.labAdditionalGrades.map((l) => ({ start: l.submittedAt, end: l.gradedAt })),
    ]);
    allHours.push(...hours);
    allDates.push(...c.activityDates);

    const feedbackCount = c.writtenGrades.length + c.exploreReviews.length + c.labAdditionalGrades.length;
    return {
      classId: c.classId,
      className: c.className,
      grade: c.grade,
      teacherName: c.teacherName,
      publishedResources: c.publishedResources,
      assignedTasks: c.assignedTasks,
      guardianVerified: c.guardianVerified,
      writtenGradedCount: c.writtenGrades.length,
      exploreReviewedCount: c.exploreReviews.length,
      labAdditionalGradedCount: c.labAdditionalGrades.length,
      feedbackCount,
      avgResponseHours: roundOneDecimal(hours),
      insightsAcknowledged: c.insightsAcknowledged,
      gateOverridesActive: c.gateOverridesActive,
      deadlineExtensions: c.deadlineExtensions,
      lastTeacherActionAt: latestIso(c.activityDates),
    };
  });

  classes.sort((a, b) => a.className.localeCompare(b.className, "vi"));

  return {
    totals: {
      classesCount: classes.length,
      publishedResources: classes.reduce((s, c) => s + c.publishedResources, 0),
      assignedTasks: classes.reduce((s, c) => s + c.assignedTasks, 0),
      feedbackCount: classes.reduce((s, c) => s + c.feedbackCount, 0),
      avgResponseHours: roundOneDecimal(allHours),
      insightsAcknowledged: classes.reduce((s, c) => s + c.insightsAcknowledged, 0),
      gateOverridesActive: classes.reduce((s, c) => s + c.gateOverridesActive, 0),
      deadlineExtensions: classes.reduce((s, c) => s + c.deadlineExtensions, 0),
      guardianVerifiedClasses: classes.filter((c) => c.guardianVerified).length,
      lastTeacherActionAt: latestIso(allDates),
    },
    classes,
  };
}
