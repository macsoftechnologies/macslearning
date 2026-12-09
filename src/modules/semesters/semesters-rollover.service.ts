import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In } from 'typeorm';
import { Semester } from './entities/semester.entity';
import { StudentCyclicProgress } from './entities/student-cyclic-progress.entity';
import { ProgramCourseMapping } from '../programs/entities/program-course-mapping.entity';
import { Enrollment } from '../enrollment/entities/enrollment.entity';
import { AssessmentResult } from '../results/entities/assessmentResult.entity';

import { Program } from '../programs/entities/program.entity';
import { Course } from '../courses/entities/course.entity';
import {
  computeSubjectResult,
  computeSubjectResultsForCourse,
  SubjectResult,
} from '../../common/utils/subject-result.util';
import { logStudentActivity } from '../../common/utils/activity-log.util';
import { v4 as uuidv4 } from 'uuid';

@Injectable()
export class SemestersRolloverService {
  constructor(
    @InjectRepository(Semester)
    private semesterRepo: Repository<Semester>,
    @InjectRepository(StudentCyclicProgress)
    private cyclicProgressRepo: Repository<StudentCyclicProgress>,
    @InjectRepository(ProgramCourseMapping)
    private mappingRepo: Repository<ProgramCourseMapping>,
    @InjectRepository(Enrollment)
    private enrollmentRepo: Repository<Enrollment>,
    @InjectRepository(AssessmentResult)
    private resultsRepo: Repository<AssessmentResult>,
    @InjectRepository(Program)
    private programRepo: Repository<Program>,
    @InjectRepository(Course)
    private courseRepo: Repository<Course>,
  ) {}

  /**
   * Get preview summary of students in a semester before performing rollover
   */
  async getSemesterSummary(organizationId: string, semesterId: string) {
    const semester = await this.semesterRepo.findOne({
      where: { id: semesterId, organizationId },
    });
    if (!semester) {
      throw new NotFoundException('Semester not found');
    }

    const programId = semester.programId;
    const mappings = await this.mappingRepo.find({
      where: { organizationId, semesterId },
    });
    const courseIds = mappings.map((m) => m.courseId);

    const courses = courseIds.length > 0
      ? await this.courseRepo.find({ where: { organizationId, id: In(courseIds) } })
      : [];

    // Find all active program enrollments
    const enrollments = await this.enrollmentRepo.find({
      where: { organizationId, programId, status: 'ACTIVE' },
    });

    const studentIds = Array.from(new Set(enrollments.map((e) => e.studentId)));

    // Fetch cyclic records
    const cyclicRecords = studentIds.length > 0
      ? await this.cyclicProgressRepo.find({
          where: { organizationId, programId, studentId: In(studentIds) },
        })
      : [];

    const summaryStudents = [];
    let totalPassedSubjects = 0;
    let totalBacklogSubjects = 0;

    for (const studentId of studentIds) {
      let progress = cyclicRecords.find((r) => r.studentId === studentId);
      const passedList = progress?.passedCourseIds ? JSON.parse(progress.passedCourseIds) : [];
      const backlogList = progress?.backlogCourseIds ? JSON.parse(progress.backlogCourseIds) : [];

      // Check results for this semester's courses
      let semPassed = 0;
      let semFailed = 0;

      for (const courseId of courseIds) {
        if (passedList.includes(courseId)) {
          semPassed++;
        } else {
          const res = await this.resultsRepo.findOne({
            where: { organizationId, studentId, courseId },
            order: { createdAt: 'DESC' },
          });
          if (res && res.isPassed) {
            semPassed++;
          } else {
            semFailed++;
          }
        }
      }

      totalPassedSubjects += semPassed;
      totalBacklogSubjects += semFailed;

      summaryStudents.push({
        studentId,
        currentSemesterNumber: progress?.currentSemesterNumber || 1,
        currentCycleRound: progress?.currentCycleRound || 1,
        semPassed,
        semFailed,
        existingBacklogsCount: backlogList.length,
      });
    }

    return {
      semester: {
        id: semester.id,
        name: semester.name,
        term: semester.term,
        programId: semester.programId,
      },
      coursesCount: courses.length,
      courses: courses.map((c) => ({ id: c.id, title: c.title })),
      totalEnrolledStudents: studentIds.length,
      totalPassedSubjects,
      totalBacklogSubjects,
      students: summaryStudents,
    };
  }

  /**
   * Execute manual semester close & rollover for an active semester (A6)
   */
  async executeSemesterRollover(
    organizationId: string,
    semesterId: string,
    adminId?: string,
  ) {
    const semester = await this.semesterRepo.findOne({
      where: { id: semesterId, organizationId },
    });
    if (!semester) {
      throw new NotFoundException('Semester not found');
    }

    const program = semester.programId
      ? await this.programRepo.findOne({ where: { id: semester.programId, organizationId } })
      : null;

    const totalSemestersInCycle = program?.totalSemesters || 0;

    // A5: Resolve semesterNumber
    let targetSemesterNumber = semester.semesterNumber;
    if (!targetSemesterNumber && semester.programId) {
      const orderedSems = await this.semesterRepo.find({
        where: { organizationId, programId: semester.programId },
        order: { semesterNumber: 'ASC', createdAt: 'ASC' },
      });
      const idx = orderedSems.findIndex((s) => s.id === semester.id);
      targetSemesterNumber = idx >= 0 ? idx + 1 : 1;
    }
    targetSemesterNumber = targetSemesterNumber || 1;

    // A6: Allow closing a semester across different terms/cycles, but block duplicate close in the same term
    // when no active students are currently in this semester awaiting rollover.
    if (semester.closedAt && semester.programId) {
      const activeInSem = await this.cyclicProgressRepo.count({
        where: {
          organizationId,
          programId: semester.programId,
          currentSemesterNumber: targetSemesterNumber,
          status: 'IN_PROGRESS',
        },
      });
      if (activeInSem === 0) {
        throw new BadRequestException(
          'This semester has already been closed for the current term (no active students remaining in this semester).',
        );
      }
    }

    const mappings = await this.mappingRepo.find({
      where: { organizationId, semesterId },
    });
    const courseIds = mappings.map((m) => m.courseId);

    // Find all active program enrollments
    const enrollments = await this.enrollmentRepo.find({
      where: { organizationId, programId: semester.programId, status: In(['ACTIVE', 'COMPLETED']) },
    });

    const allStudentIds = Array.from(new Set(enrollments.map((e) => e.studentId)));

    // Load all cyclic progress records for this program in bulk
    const existingProgressList = allStudentIds.length
      ? await this.cyclicProgressRepo.find({
          where: { organizationId, programId: semester.programId, studentId: In(allStudentIds) },
        })
      : [];
    const progressByStudent = new Map<string, StudentCyclicProgress>();
    for (const p of existingProgressList) {
      progressByStudent.set(p.studentId, p);
    }

    // L2: Track students already moved in the current term (last 30 days) so closing Sem 1 then Sem 2
    // in the same term does not double-move the same student across two semesters.
    const recentHistoryRows = allStudentIds.length
      ? await this.semesterRepo.manager.query(
          `SELECT studentId, MAX(closedAt) AS lastClosedAt
           FROM student_semester_history
           WHERE organizationId = ? AND programId = ? AND studentId IN (?)
           GROUP BY studentId`,
          [organizationId, semester.programId, allStudentIds],
        )
      : [];
    const thirtyDaysAgoMs = Date.now() - 30 * 24 * 60 * 60 * 1000;
    const movedRecentlySet = new Set<string>();
    for (const row of recentHistoryRows || []) {
      if (row.lastClosedAt && new Date(row.lastClosedAt).getTime() >= thirtyDaysAgoMs) {
        movedRecentlySet.add(String(row.studentId));
      }
    }

    // A6 & L2: Only process students whose currentSemesterNumber matches this semester AND who weren't already moved this term
    const targetStudentIds = allStudentIds.filter((sid) => {
      if (movedRecentlySet.has(String(sid))) return false;
      const prog = progressByStudent.get(sid);
      const curSemNum = prog?.currentSemesterNumber || 1;
      return Number(curSemNum) === Number(targetSemesterNumber);
    });

    // Track which courses each student actually bought/enrolled in
    const enrolledCoursesByStudent = new Map<string, Set<string>>();
    for (const e of enrollments) {
      if (e.courseId) {
        const set = enrolledCoursesByStudent.get(e.studentId) || new Set<string>();
        set.add(String(e.courseId));
        enrolledCoursesByStudent.set(e.studentId, set);
      }
    }

    // Bulk compute A7 subject results per course across target students
    const subjectResultsByCourse = new Map<string, Map<string, SubjectResult>>();
    for (const courseId of courseIds) {
      if (targetStudentIds.length > 0) {
        const map = await computeSubjectResultsForCourse(
          this.enrollmentRepo.manager,
          organizationId,
          targetStudentIds,
          courseId,
          semesterId,
        );
        subjectResultsByCourse.set(courseId, map);
      }
    }

    const closedAt = new Date();
    const rolloverResults: any[] = [];

    await this.semesterRepo.manager.transaction(async (tx) => {
      const semRepoTx = tx.getRepository(Semester);
      const progressRepoTx = tx.getRepository(StudentCyclicProgress);
      const enrollRepoTx = tx.getRepository(Enrollment);

      for (const studentId of targetStudentIds) {
        let progress = progressByStudent.get(studentId);
        if (!progress) {
          progress = progressRepoTx.create({
            organizationId,
            programId: semester.programId,
            studentId,
            currentCycleRound: 1,
            currentSemesterNumber: 1,
            passedCourseIds: JSON.stringify([]),
            backlogCourseIds: JSON.stringify([]),
            status: 'IN_PROGRESS',
          });
        }

        const prevSemNumber = progress.currentSemesterNumber || 1;
        const prevCycleRound = progress.currentCycleRound || 1;

        let passedList: string[] = progress.passedCourseIds ? JSON.parse(progress.passedCourseIds) : [];
        let backlogList: string[] = progress.backlogCourseIds ? JSON.parse(progress.backlogCourseIds) : [];

        const studentEnrolledCourses = enrolledCoursesByStudent.get(studentId) || new Set<string>();
        const passedThisSem: string[] = [];
        const failedThisSem: string[] = [];
        const notTakenThisSem: string[] = [];

        for (const courseId of courseIds) {
          if (passedList.includes(courseId)) {
            passedThisSem.push(courseId);
            continue;
          }

          // A6: Only evaluate subjects the student was actually enrolled in; unbought = "not taken"
          if (!studentEnrolledCourses.has(String(courseId))) {
            notTakenThisSem.push(courseId);
            continue;
          }

          const subjectRes = subjectResultsByCourse.get(courseId)?.get(studentId);
          if (subjectRes?.passed) {
            passedList.push(courseId);
            passedThisSem.push(courseId);
            backlogList = backlogList.filter((id) => id !== courseId);
            await enrollRepoTx.update(
              { organizationId, studentId, courseId, status: In(['ACTIVE', 'COMPLETED']) },
              { status: 'COMPLETED' },
            );
          } else {
            failedThisSem.push(courseId);
            if (!backlogList.includes(courseId)) {
              backlogList.push(courseId);
            }
          }
        }

        // Advance semester index
        let newSemNumber = prevSemNumber + 1;
        let newCycleRound = prevCycleRound;
        let newStatus = progress.status;

        if (newSemNumber > totalSemestersInCycle) {
          newSemNumber = 1;
          newCycleRound += 1;
          if (backlogList.length > 0) {
            newStatus = 'CYCLE_REPEAT';
          } else {
            newStatus = 'COMPLETED';
          }
        }

        progress.passedCourseIds = JSON.stringify(passedList);
        progress.backlogCourseIds = JSON.stringify(backlogList);
        progress.currentSemesterNumber = newSemNumber;
        progress.currentCycleRound = newCycleRound;
        progress.status = newStatus;

        await progressRepoTx.save(progress);

        await enrollRepoTx.update(
          { organizationId, studentId, programId: semester.programId },
          { currentSemesterIndex: newSemNumber },
        );

        await tx.query(
          `INSERT INTO student_semester_history
           (id, organizationId, studentId, programId, semesterId, semesterNumber, cycleRound, passedCourseIds, failedCourseIds, notTakenCourseIds, closedAt, closedBy)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            uuidv4(),
            organizationId,
            studentId,
            semester.programId,
            semester.id,
            targetSemesterNumber,
            prevCycleRound,
            JSON.stringify(passedThisSem),
            JSON.stringify(failedThisSem),
            JSON.stringify(notTakenThisSem),
            closedAt,
            adminId || null,
          ],
        );

        rolloverResults.push({
          studentId,
          previousSemester: prevSemNumber,
          newSemesterNumber: newSemNumber,
          cycleRound: newCycleRound,
          passedCount: passedList.length,
          backlogsCount: backlogList.length,
          notTakenCount: notTakenThisSem.length,
          status: newStatus,
        });

        await logStudentActivity(
          tx,
          organizationId,
          studentId,
          'SEMESTER_CLOSED',
          `Semester ${targetSemesterNumber} closed: ${passedThisSem.length} passed, ${failedThisSem.length} backlog`,
          { programId: semester.programId, semesterId: semester.id, cycleRound: prevCycleRound },
          adminId || null,
        );
      }

      await semRepoTx.update(
        { id: semester.id, organizationId },
        { closedAt, closedBy: adminId || (null as any) },
      );
    });

    return {
      success: true,
      message: `Semester closed successfully for ${targetStudentIds.length} students in Semester ${targetSemesterNumber}.`,
      processedCount: targetStudentIds.length,
      details: rolloverResults,
    };
  }

  /**
   * Get student's detailed cyclic carousel status
   */
  async getStudentCyclicStatus(organizationId: string, studentId: string, programId?: string) {
    try {
      let resolvedOrgId = organizationId;
      let resolvedProgId = programId;

      // 1. If programId or organizationId is missing, check enrollment, then check student user entity
      if (!resolvedProgId || !resolvedOrgId) {
        const enrollment = await this.enrollmentRepo.findOne({
          where: resolvedOrgId
            ? { organizationId: resolvedOrgId, studentId }
            : { studentId },
          order: { createdAt: 'DESC' },
        });
        if (enrollment) {
          if (!resolvedOrgId) resolvedOrgId = enrollment.organizationId;
          if (!resolvedProgId) resolvedProgId = enrollment.programId;
        } else {
          // Check student user entity for organizationId, programId, or customProfile.interestedCourse
          try {
            const studentUser = await this.enrollmentRepo.manager.query(
              `SELECT organizationId, programId, customProfile FROM users WHERE id = ?`,
              [studentId],
            );
            if (studentUser && studentUser[0]) {
              if (!resolvedOrgId) resolvedOrgId = studentUser[0].organizationId;
              if (!resolvedProgId) {
                resolvedProgId = studentUser[0].programId;
                if (!resolvedProgId && studentUser[0].customProfile) {
                  let cp = studentUser[0].customProfile;
                  while (typeof cp === 'string') {
                    try { cp = JSON.parse(cp); } catch (e) { break; }
                  }
                  resolvedProgId = cp?.interestedCourse || null;
                }
              }
            }
          } catch (e) {}
        }
      }

      // 2. Find cyclic progress record
      const whereProgress: any = { studentId };
      if (resolvedOrgId) whereProgress.organizationId = resolvedOrgId;
      if (resolvedProgId) whereProgress.programId = resolvedProgId;

      const progress = await this.cyclicProgressRepo.findOne({
        where: whereProgress,
        order: { updatedAt: 'DESC' },
      });

      // 3. Find program info safely
      let program: any = null;
      if (resolvedProgId) {
        program = await this.programRepo.findOne({
          where: resolvedOrgId ? { id: resolvedProgId, organizationId: resolvedOrgId } : { id: resolvedProgId }
        });
        if (!program && resolvedOrgId) {
          program = await this.programRepo.findOne({
            where: { name: resolvedProgId, organizationId: resolvedOrgId }
          });
        }
      }

      // Safe JSON parsing helper
      const parseIds = (raw: any): string[] => {
        if (!raw) return [];
        if (Array.isArray(raw)) return raw;
        if (typeof raw === 'string') {
          try {
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed : [];
          } catch (e) {
            return [];
          }
        }
        return [];
      };

      const passedIds = parseIds(progress?.passedCourseIds);
      const backlogIds = parseIds(progress?.backlogCourseIds);

      const passedCourses = (passedIds.length > 0 && resolvedOrgId)
        ? await this.courseRepo.find({ where: { organizationId: resolvedOrgId, id: In(passedIds) } })
        : [];

      const backlogCourses = (backlogIds.length > 0 && resolvedOrgId)
        ? await this.courseRepo.find({ where: { organizationId: resolvedOrgId, id: In(backlogIds) } })
        : [];

      const progName = program?.name || '';
      const isDMin = program?.programType === 'THESIS_BASED' || /doctor\s*of\s*ministry|d\.?min/i.test(progName);
      const resolvedTotalSubjects = program?.totalSubjects ?? 0;
      const resolvedTotalSemesters = program?.totalSemesters ?? 0;

      return {
        success: true,
        studentId,
        programId: program?.id || resolvedProgId || '',
        programName: progName || 'Program',
        isDMin,
        totalSubjects: resolvedTotalSubjects,
        totalSemesters: resolvedTotalSemesters,
        currentSemesterIndex: progress?.currentSemesterNumber || 1,
        currentSemesterNumber: progress?.currentSemesterNumber || 1,
        currentCycleRound: progress?.currentCycleRound || 1,
        passedCount: passedIds.length,
        backlogCount: backlogIds.length,
        status: progress?.status || 'IN_PROGRESS',
        cyclicProgress: progress || {
          currentCycleRound: 1,
          currentSemesterNumber: 1,
          status: 'IN_PROGRESS',
        },
        passedCourses: passedCourses.map((c) => ({ id: c.id, title: c.title, credits: c.credits })),
        backlogCourses: backlogCourses.map((c) => ({ id: c.id, title: c.title, credits: c.credits })),
        canRetakeBacklogs: (progress?.currentCycleRound || 1) > 1,
      };
    } catch (err) {
      // Fallback graceful response to never break student profile
      return {
        success: true,
        studentId,
        programId: programId || '',
        programName: 'Degree Program',
        totalSubjects: 0,
        totalSemesters: 0,
        currentSemesterIndex: 1,
        currentSemesterNumber: 1,
        currentCycleRound: 1,
        passedCount: 0,
        backlogCount: 0,
        status: 'IN_PROGRESS',
        cyclicProgress: {
          currentCycleRound: 1,
          currentSemesterNumber: 1,
          status: 'IN_PROGRESS',
        },
        passedCourses: [],
        backlogCourses: [],
        canRetakeBacklogs: false,
      };
    }
  }

}
