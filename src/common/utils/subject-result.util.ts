import { EntityManager } from 'typeorm';

export interface SubjectResult {
  studentId: string;
  courseId: string;
  semesterId: string | null;
  internalMarks: number;
  attendanceMarks: number;
  finalExamMarks: number;
  totalScore: number;
  grade: string;
  passed: boolean;
  passingMarks: number;
  weightage: { cia: number; attendance: number; finalExam: number };
  hasOfflineGrade: boolean;
  offlineGrade: any | null;
}

export function calculateGradeLetter(totalScore: number): string {
  if (totalScore >= 80) return 'A+';
  if (totalScore >= 75) return 'A';
  if (totalScore >= 70) return 'A-';
  if (totalScore >= 65) return 'B+';
  if (totalScore >= 60) return 'B';
  if (totalScore >= 55) return 'B-';
  if (totalScore >= 50) return 'C+';
  if (totalScore >= 45) return 'C';
  if (totalScore >= 40) return 'C-';
  return 'F';
}

/**
 * A7 & A8: Single source of truth for subject result calculation (internal + attendance + final exam).
 * - Video questions: marks scored / marks of ALL video questions in the course (unanswered = 0).
 * - Attendance: counts ONLY this course's live sessions; attended / required * attWeight (0 on query failure/none).
 * - Weights & pass mark: read from the semester (never overrides semester values with hidden defaults).
 * - Offline final exam marks override online final exam score when present.
 */
export async function computeSubjectResultsForCourse(
  manager: EntityManager,
  organizationId: string,
  studentIds: string[],
  courseId: string,
  semesterId?: string | null,
): Promise<Map<string, SubjectResult>> {
  const resultMap = new Map<string, SubjectResult>();
  if (!studentIds.length || !courseId) return resultMap;

  // 1. Resolve semester (explicit semesterId, or course's mapped semester)
  let resolvedSemId = semesterId || null;
  if (!resolvedSemId) {
    try {
      const courseRows = await manager.query(
        `SELECT semesterId FROM courses WHERE id = ? AND organizationId = ? LIMIT 1`,
        [courseId, organizationId],
      );
      resolvedSemId = courseRows?.[0]?.semesterId || null;
      if (!resolvedSemId) {
        const mapRows = await manager.query(
          `SELECT semesterId FROM program_course_mappings WHERE courseId = ? AND organizationId = ? LIMIT 1`,
          [courseId, organizationId],
        );
        resolvedSemId = mapRows?.[0]?.semesterId || null;
      }
    } catch {}
  }

  let semester: any = null;
  if (resolvedSemId) {
    try {
      const semRows = await manager.query(
        `SELECT id, internalWeightage, attendanceWeightage, finalExamWeightage, passingPercentage, requiredInteractions
         FROM semesters WHERE id = ? AND organizationId = ? LIMIT 1`,
        [resolvedSemId, organizationId],
      );
      semester = semRows?.[0] || null;
    } catch {}
  }

  const ciaWeight = semester?.internalWeightage !== undefined && semester?.internalWeightage !== null ? Number(semester.internalWeightage) : 0;
  const attWeight = semester?.attendanceWeightage !== undefined && semester?.attendanceWeightage !== null ? Number(semester.attendanceWeightage) : 0;
  const examWeight = semester?.finalExamWeightage !== undefined && semester?.finalExamWeightage !== null ? Number(semester.finalExamWeightage) : 0;
  const passingMarks =
    semester?.passingPercentage !== undefined &&
    semester?.passingPercentage !== null &&
    Number(semester.passingPercentage) > 0
      ? Number(semester.passingPercentage)
      : 40;
  const requiredInteractions = Number(semester?.requiredInteractions) > 0 ? Number(semester.requiredInteractions) : 5;

  const ciaFraction = ciaWeight / 100;
  const examFraction = examWeight / 100;

  // 2. Existing offline grades (latest per student)
  const offlineGradeMap = new Map<string, any>();
  try {
    const grades = await manager.query(
      `SELECT * FROM offline_grades
       WHERE organizationId = ? AND courseId = ? AND studentId IN (?)
       ORDER BY updatedAt DESC`,
      [organizationId, courseId, studentIds],
    );
    for (const g of grades || []) {
      if (!offlineGradeMap.has(g.studentId)) {
        offlineGradeMap.set(g.studentId, g);
      }
    }
  } catch {}

  // 3. Video quizzes: total possible marks across ALL video quizzes in this course
  let totalVideoQuizMarks = 0;
  const earnedVideoQuizMap = new Map<string, number>();
  try {
    const allQuizzes = await manager.query(
      `SELECT id, maxMarks FROM videoquizs WHERE organizationId = ? AND courseId = ?`,
      [organizationId, courseId],
    );
    for (const q of allQuizzes || []) {
      totalVideoQuizMarks += Number(q.maxMarks) || 1;
    }

    if (totalVideoQuizMarks > 0) {
      const vqAnswers = await manager.query(
        `SELECT vqa.studentId, vqa.isCorrect, vqa.marks, vq.maxMarks
         FROM videoquizanswers vqa
         LEFT JOIN videoquizs vq ON vq.id = vqa.quizId
         WHERE vqa.organizationId = ? AND vqa.courseId = ? AND vqa.studentId IN (?)`,
        [organizationId, courseId, studentIds],
      );
      for (const a of vqAnswers || []) {
        const earned =
          a.marks !== null && a.marks !== undefined && Number(a.marks) > 0
            ? Number(a.marks)
            : (a.isCorrect ? (Number(a.maxMarks) || 1) : 0);
        earnedVideoQuizMap.set(
          a.studentId,
          (earnedVideoQuizMap.get(a.studentId) || 0) + earned,
        );
      }
    }
  } catch {}

  // 4. Online assessment results (only finalized results; F5 leaves AWAITING_GRADING out)
  const nonFinalExamMap = new Map<string, { totalPct: number; count: number }>();
  const finalExamOnlineMap = new Map<string, number>();
  try {
    const onlineResults = await manager.query(
      `SELECT ar.studentId, ar.percentage, e.isFinalExam
       FROM assessmentresults ar
       LEFT JOIN exams e ON e.id = ar.examId
       WHERE ar.organizationId = ? AND ar.courseId = ? AND ar.studentId IN (?)`,
      [organizationId, courseId, studentIds],
    );
    for (const r of onlineResults || []) {
      if (r.isFinalExam) {
        finalExamOnlineMap.set(r.studentId, Number(r.percentage) || 0);
      } else {
        const cur = nonFinalExamMap.get(r.studentId) || { totalPct: 0, count: 0 };
        cur.totalPct += Number(r.percentage) || 0;
        cur.count += 1;
        nonFinalExamMap.set(r.studentId, cur);
      }
    }
  } catch {}

  // 5. Attendance: ONLY live sessions for this courseId (0 on error or no sessions)
  const attendanceMap = new Map<string, number>();
  try {
    const sessions = await manager.query(
      `SELECT id, attendeeStudentIds FROM subject_live_sessions
       WHERE organizationId = ? AND courseId = ?`,
      [organizationId, courseId],
    );
    for (const sid of studentIds) {
      let attended = 0;
      for (const ls of sessions || []) {
        try {
          const arr = Array.isArray(ls.attendeeStudentIds)
            ? ls.attendeeStudentIds
            : JSON.parse(ls.attendeeStudentIds || '[]');
          if (arr.includes(sid)) attended += 1;
        } catch {}
      }
      const rawAtt = (attended / requiredInteractions) * attWeight;
      attendanceMap.set(
        sid,
        Math.min(attWeight, Math.round(rawAtt * 100) / 100),
      );
    }
  } catch {
    // On query failure, attendance is 0 (never full marks)
  }

  // 6. Compute final SubjectResult per student
  for (const sid of studentIds) {
    const grade = offlineGradeMap.get(sid) || null;

    let internalMarks: number;
    if (grade?.assignmentScore !== undefined && grade?.assignmentScore !== null) {
      internalMarks = Number(grade.assignmentScore) || 0;
    } else {
      const internalPercentages: number[] = [];
      if (totalVideoQuizMarks > 0) {
        const earned = earnedVideoQuizMap.get(sid) || 0;
        internalPercentages.push((earned / totalVideoQuizMarks) * 100);
      }
      const nfe = nonFinalExamMap.get(sid);
      if (nfe && nfe.count > 0) {
        internalPercentages.push(nfe.totalPct / nfe.count);
      }
      if (internalPercentages.length > 0) {
        const avgPct =
          internalPercentages.reduce((a, b) => a + b, 0) / internalPercentages.length;
        internalMarks = Math.min(ciaWeight, Math.round(avgPct * ciaFraction * 100) / 100);
      } else {
        internalMarks = 0;
      }
    }

    let attendanceMarks: number;
    if (grade?.attendanceScore !== undefined && grade?.attendanceScore !== null) {
      attendanceMarks = Number(grade.attendanceScore) || 0;
    } else {
      attendanceMarks = attendanceMap.get(sid) || 0;
    }

    let finalExamMarks: number;
    if (grade?.finalExamScore !== undefined && grade?.finalExamScore !== null) {
      finalExamMarks = Number(grade.finalExamScore) || 0;
    } else if (finalExamOnlineMap.has(sid)) {
      finalExamMarks = Math.min(
        examWeight,
        Math.round((finalExamOnlineMap.get(sid) || 0) * examFraction * 100) / 100,
      );
    } else {
      finalExamMarks = 0;
    }

    const totalScore = Math.min(
      100,
      Math.round((internalMarks + attendanceMarks + finalExamMarks) * 100) / 100,
    );
    const passed = totalScore >= passingMarks;
    const gradeLetter = calculateGradeLetter(totalScore);

    resultMap.set(sid, {
      studentId: sid,
      courseId,
      semesterId: resolvedSemId,
      internalMarks,
      attendanceMarks,
      finalExamMarks,
      totalScore,
      grade: gradeLetter,
      passed,
      passingMarks,
      weightage: { cia: ciaWeight, attendance: attWeight, finalExam: examWeight },
      hasOfflineGrade: !!grade,
      offlineGrade: grade,
    });
  }

  return resultMap;
}

export async function computeSubjectResult(
  manager: EntityManager,
  organizationId: string,
  studentId: string,
  courseId: string,
  semesterId?: string | null,
): Promise<SubjectResult | null> {
  const map = await computeSubjectResultsForCourse(
    manager,
    organizationId,
    [studentId],
    courseId,
    semesterId,
  );
  return map.get(studentId) || null;
}
