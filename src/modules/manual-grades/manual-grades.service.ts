import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, IsNull, In, Not } from 'typeorm';
import { OfflineGrade } from './entities/offline-grade.entity';
import { Enrollment } from '../enrollment/entities/enrollment.entity';
import { User } from '../users/entities/user.entity';
import { AssessmentResult } from '../results/entities/assessmentResult.entity';
import { Semester } from '../semesters/entities/semester.entity';
import { assertFacultyCanGradeCourse } from '../../common/utils/faculty-auth.util';
import {
  calculateGradeLetter,
  computeSubjectResult,
  computeSubjectResultsForCourse,
} from '../../common/utils/subject-result.util';
import { logStudentActivity } from '../../common/utils/activity-log.util';

@Injectable()
export class ManualGradesService {
  constructor(
    @InjectRepository(OfflineGrade)
    private readonly offlineGradeRepository: Repository<OfflineGrade>,
    @InjectRepository(Enrollment)
    private readonly enrollmentRepository: Repository<Enrollment>,
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    @InjectRepository(AssessmentResult)
    private readonly assessmentResultRepository: Repository<AssessmentResult>,
  ) {}

  async assertFacultyAccess(user: any, organizationId: string, courseId: string) {
    return assertFacultyCanGradeCourse(
      this.enrollmentRepository.manager,
      organizationId,
      user,
      courseId,
    );
  }

  private calculateGradeLetter(totalScore: number): string {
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

  async getGradesForCourse(organizationId: string, batchId: string, semesterId: string | null, courseId: string) {
    // 1. Get enrollments for this course AND batch
    const whereEnrollment: any = { organizationId, courseId, status: In(['ACTIVE', 'COMPLETED']) };
    if (batchId === 'none') {
      whereEnrollment.batchId = IsNull();
    } else if (batchId && batchId !== 'all') {
      whereEnrollment.batchId = batchId;
    }

    const enrollments = await this.enrollmentRepository.find({
      where: whereEnrollment,
    });

    if (!enrollments.length) return [];

    const studentIds = enrollments.map(e => e.studentId);

    // 2. Get students
    const students = await this.userRepository.createQueryBuilder('user')
      .where('user.id IN (:...studentIds)', { studentIds })
      .andWhere('user.organizationId = :organizationId', { organizationId })
      .select(['user.id', 'user.fullName', 'user.email', 'user.regionId', 'user.registrationId'])
      .getMany();

    // 3. A7 & A8: Compute subject results via single shared helper
    const subjectResultMap = await computeSubjectResultsForCourse(
      this.enrollmentRepository.manager,
      organizationId,
      studentIds,
      courseId,
      semesterId,
    );

    const results = enrollments.map(enrollment => {
      const student = students.find(s => s.id === enrollment.studentId);
      const sr = subjectResultMap.get(enrollment.studentId);

      return {
        studentId: enrollment.studentId,
        student: {
          firstName: student?.fullName || 'Unknown Student',
          lastName: '',
          email: student?.email || '',
          regionId: student?.regionId || null,
          registrationId: student?.registrationId || null,
        },
        regionId: student?.regionId || null,
        assignmentScore: sr?.internalMarks ?? 0,
        attendanceScore: sr?.attendanceMarks ?? 0,
        finalExamScore: sr?.finalExamMarks ?? 0,
        totalScore: sr?.totalScore ?? 0,
        grade: sr?.grade ?? 'F',
        passed: sr?.passed ?? false,
        passingMarks: sr?.passingMarks ?? 0,
        isGraded: sr?.hasOfflineGrade ?? false,
        weightage: sr?.weightage ?? { cia: 0, attendance: 0, finalExam: 0 },
      };
    });

    return results;
  }

  async bulkUpsert(gradesData: any[]) {
    const results = [];
    for (const data of gradesData) {
      const { studentId, courseId, semesterId, academicBatchId, assignmentScore, attendanceScore, finalExamScore, organizationId } = data;
      
      let score65 = Number(assignmentScore) || 0;
      let attScore5 = Number(attendanceScore) !== undefined && attendanceScore !== null ? Number(attendanceScore) : 0;
      let score30 = Number(finalExamScore) || 0;
      
      const totalScore = Math.min(100, Math.round((score65 + attScore5 + score30) * 100) / 100);
      const grade = this.calculateGradeLetter(totalScore);

      // A9: Resolve student's current cycleRound so retake grades do not overwrite earlier cycles
      let cycleRound = Number(data.cycleRound) || 1;
      if (!data.cycleRound && organizationId) {
        try {
          const cpRows = await this.enrollmentRepository.manager.query(
            `SELECT scp.currentCycleRound
             FROM student_cyclic_progress scp
             INNER JOIN enrollments e ON e.programId = scp.programId AND e.studentId = scp.studentId
             WHERE scp.organizationId = ? AND scp.studentId = ? AND e.courseId = ?
             ORDER BY scp.updatedAt DESC LIMIT 1`,
            [organizationId, studentId, courseId],
          );
          if (cpRows?.length) {
            cycleRound = Number(cpRows[0].currentCycleRound) || 1;
          }
        } catch {}
      }

      // Find existing record for this student, course, and cycleRound (preserve history across cycles)
      const existingList = await this.offlineGradeRepository.find({
        where: {
          studentId,
          courseId,
          cycleRound,
          ...(organizationId ? { organizationId } : {})
        },
        order: { updatedAt: 'DESC' }
      });

      const batchVal = academicBatchId === 'none' || !academicBatchId ? null : academicBatchId;
      const semVal = semesterId === 'all' || semesterId === 'none' || !semesterId ? null : semesterId;

      if (existingList.length > 0) {
        const [primary] = existingList;
        primary.assignmentScore = score65;
        primary.attendanceScore = attScore5;
        primary.finalExamScore = score30;
        primary.totalScore = totalScore;
        primary.grade = grade;
        primary.cycleRound = cycleRound;
        primary.academicBatchId = batchVal;
        primary.semesterId = semVal;
        if (organizationId) primary.organizationId = organizationId;
        results.push(await this.offlineGradeRepository.save(primary));
      } else {
        const newGrade = this.offlineGradeRepository.create({
          studentId,
          courseId,
          semesterId: semVal || undefined,
          academicBatchId: batchVal || undefined,
          organizationId,
          assignmentScore: score65,
          attendanceScore: attScore5,
          finalExamScore: score30,
          totalScore,
          grade,
          cycleRound,
        });
        results.push(await this.offlineGradeRepository.save(newGrade));
      }

      // A11: Log marks entry per student
      if (organizationId) {
        await logStudentActivity(
          this.enrollmentRepository.manager,
          organizationId,
          studentId,
          'MARKS_ENTERED',
          `Marks entered for course (${totalScore}/100, Grade ${grade})`,
          { courseId, totalScore, grade, cycleRound },
          null,
        );
      }

      // A7 & F1: Evaluate subject result using semester pass mark; complete course & check program completion
      if (organizationId) {
        try {
          const subjectRes = await computeSubjectResult(
            this.enrollmentRepository.manager,
            organizationId,
            studentId,
            courseId,
            semVal,
          );
          if (subjectRes?.passed) {
            await this.enrollmentRepository.update(
              { studentId, courseId, organizationId, status: In(['ACTIVE', 'COMPLETED']) },
              { status: 'COMPLETED' },
            );

            const cEnrollment = await this.enrollmentRepository.findOne({
              where: { studentId, courseId, organizationId },
            });
            if (cEnrollment?.programId) {
              const programRows = await this.enrollmentRepository.manager.query(
                `SELECT totalSubjects FROM programs WHERE id = ?`,
                [cEnrollment.programId],
              );
              const totalSubjects = programRows?.[0]?.totalSubjects;
              if (totalSubjects > 0) {
                const completedCount = await this.enrollmentRepository.count({
                  where: {
                    studentId,
                    programId: cEnrollment.programId,
                    organizationId,
                    status: 'COMPLETED',
                    courseId: Not(IsNull()),
                  },
                });
                if (completedCount >= totalSubjects) {
                  await this.enrollmentRepository.update(
                    {
                      studentId,
                      programId: cEnrollment.programId,
                      organizationId,
                      courseId: IsNull(),
                      status: In(['ACTIVE', 'COMPLETED']),
                    },
                    { status: 'COMPLETED' },
                  );
                }
              }
            }
          }
        } catch {}
      }
    }
    return results;
  }
}
