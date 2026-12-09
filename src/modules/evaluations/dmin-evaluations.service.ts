import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In } from 'typeorm';
import { DMinEvaluation } from './entities/dmin-evaluation.entity';
import { assertFacultyCanEvaluateDMin } from '../../common/utils/faculty-auth.util';
import { assertAtaDeadlineNotExpired } from '../../common/utils/ata-deadline.util';
import { logStudentActivity } from '../../common/utils/activity-log.util';

@Injectable()
export class DMinEvaluationsService {
  constructor(
    @InjectRepository(DMinEvaluation)
    private dminRepo: Repository<DMinEvaluation>,
  ) {}

  async findAll(
    organizationId: string,
    query?: { studentId?: string; programId?: string; status?: string; regionId?: string },
  ) {
    const where: any = { organizationId };
    if (query?.studentId) where.studentId = query.studentId;
    if (query?.programId) where.programId = query.programId;
    if (query?.status && query.status !== 'ALL') where.status = query.status;

    const records = await this.dminRepo.find({
      where,
      order: { submittedAt: 'DESC' },
    });

    if (records.length === 0) return [];

    const studentIds = [...new Set(records.map((r) => r.studentId).filter(Boolean))];
    const programIds = [...new Set(records.map((r) => r.programId).filter(Boolean))];

    let students: any[] = [];
    let regions: any[] = [];
    let programs: any[] = [];

    try {
      if (studentIds.length > 0) {
        students = await this.dminRepo.manager.query(
          `SELECT id, fullName, email, regionId FROM users WHERE id IN (?)`,
          [studentIds],
        );
      }
      regions = await this.dminRepo.manager.query(
        `SELECT id, name FROM regions WHERE orgId = ?`,
        [organizationId],
      );
      if (programIds.length > 0) {
        programs = await this.dminRepo.manager.query(
          `SELECT id, name FROM programs WHERE id IN (?)`,
          [programIds],
        );
      }
    } catch (e) {}

    const studentMap = new Map();
    students.forEach((s: any) => studentMap.set(s.id, s));

    const regionMap = new Map();
    regions.forEach((r: any) => regionMap.set(r.id, r.name));

    const programMap = new Map();
    programs.forEach((p: any) => programMap.set(p.id, p.name));

    const mapped = records.map((r) => {
      const s = studentMap.get(r.studentId);
      const regName = s?.regionId ? regionMap.get(s.regionId) : null;
      return {
        ...r,
        student: s
          ? {
              id: s.id,
              fullName: s.fullName,
              email: s.email,
              regionId: s.regionId,
              regionName: regName,
            }
          : null,
        regionName: regName,
        programName: programMap.get(r.programId) || null,
      };
    });

    if (query?.regionId) {
      return mapped.filter((item) => item.student?.regionId === query.regionId);
    }

    return mapped;
  }

  async findOne(organizationId: string, id: string, studentId?: string) {
    const where: any = { id, organizationId };
    if (studentId) where.studentId = studentId;
    const record = await this.dminRepo.findOne({ where });
    if (!record) {
      throw new NotFoundException('D.Min Submission record not found');
    }
    return record;
  }

  async createSubmission(
    organizationId: string,
    studentId: string,
    data: {
      programId: string;
      courseId?: string;
      modularTitle: string;
      documentUrl: string;
      documentName?: string;
      fileSizeBytes?: number;
    },
  ) {
    await assertAtaDeadlineNotExpired(
      this.dminRepo.manager,
      organizationId,
      studentId,
      data.programId,
    );

    // D3: Validate file type (PDF / DOC / DOCX) & size (max 20MB)
    const fileToCheck = (data.documentName || data.documentUrl || '').toLowerCase();
    if (!/\.(pdf|docx?)(\?.*)?$/i.test(fileToCheck)) {
      throw new BadRequestException('Only PDF, DOC, or DOCX files are allowed for thesis submissions');
    }
    const maxBytes = 20 * 1024 * 1024;
    if (data.fileSizeBytes && Number(data.fileSizeBytes) > maxBytes) {
      throw new BadRequestException('Thesis file size cannot exceed 20 MB');
    }

    // D3: Only one open/approved submission per module; new submission allowed only after REVISION_REQUESTED or REJECTED
    const openWhere: any[] = [];
    if (data.courseId) {
      openWhere.push({
        organizationId,
        studentId,
        programId: data.programId,
        courseId: data.courseId,
        status: In(['SUBMITTED', 'UNDER_REVIEW', 'APPROVED']),
      });
    }
    if (data.modularTitle) {
      openWhere.push({
        organizationId,
        studentId,
        programId: data.programId,
        modularTitle: data.modularTitle.trim(),
        status: In(['SUBMITTED', 'UNDER_REVIEW', 'APPROVED']),
      });
    }
    if (openWhere.length > 0) {
      const existingOpen = await this.dminRepo.findOne({ where: openWhere });
      if (existingOpen) {
        throw new BadRequestException(
          `A thesis submission for "${existingOpen.modularTitle}" is already ${existingOpen.status}. You may submit again only if revision is requested or rejected.`,
        );
      }
    }

    const evaluation = this.dminRepo.create({
      organizationId,
      studentId,
      ...data,
      status: 'SUBMITTED',
    });
    const saved = await this.dminRepo.save(evaluation);
    await logStudentActivity(
      this.dminRepo.manager,
      organizationId,
      studentId,
      'THESIS_SUBMITTED',
      `Submitted D.Min Thesis: ${saved.modularTitle}`,
      { evaluationId: saved.id, programId: saved.programId },
      studentId,
    );
    return saved;
  }

  async evaluateSubmission(
    organizationId: string,
    id: string,
    reviewerId: string,
    data: {
      status: string; // 'APPROVED', 'REVISION_REQUESTED', 'REJECTED', 'UNDER_REVIEW'
      marksObtained?: number;
      grade?: string;
      facultyFeedback?: string;
      adminFeedback?: string;
    },
    reqUser?: { userType?: string; userId?: string; id?: string; _id?: string },
  ) {
    const record = await this.findOne(organizationId, id);
    if (reqUser) {
      await assertFacultyCanEvaluateDMin(this.dminRepo.manager, organizationId, reqUser, record);
    }

    // D4: Reject marks below 0 or above totalMarks
    const maxMarks = Number(record.totalMarks) || 100;
    if (data.marksObtained !== undefined && data.marksObtained !== null) {
      const m = Number(data.marksObtained);
      if (Number.isNaN(m) || m < 0 || m > maxMarks) {
        throw new BadRequestException(`Marks must be between 0 and ${maxMarks}`);
      }
    }

    if (data.status) record.status = data.status;
    if (data.marksObtained !== undefined) record.marksObtained = data.marksObtained;
    if (data.grade) record.grade = data.grade;
    if (data.facultyFeedback) record.facultyFeedback = data.facultyFeedback;
    if (data.adminFeedback) record.adminFeedback = data.adminFeedback;

    record.reviewedBy = reviewerId;
    record.reviewedAt = new Date();

    const saved = await this.dminRepo.save(record);

    await logStudentActivity(
      this.dminRepo.manager,
      organizationId,
      saved.studentId,
      'THESIS_REVIEWED',
      `Thesis "${saved.modularTitle}" marked ${saved.status}`,
      { evaluationId: saved.id, status: saved.status, marksObtained: saved.marksObtained },
      reviewerId,
    );

    // A10: If approved, check if all required modules are approved -> mark program enrollment COMPLETED
    if (saved.status === 'APPROVED' && saved.programId && saved.studentId) {
      try {
        const progRows = await this.dminRepo.manager.query(
          `SELECT requiredModules, totalSubjects FROM programs WHERE id = ? LIMIT 1`,
          [saved.programId],
        );
        const requiredModules =
          Number(progRows?.[0]?.requiredModules) ||
          Number(progRows?.[0]?.totalSubjects) ||
          10;

        const approvedRows = await this.dminRepo.find({
          where: {
            organizationId,
            studentId: saved.studentId,
            programId: saved.programId,
            status: 'APPROVED',
          },
        });
        const uniqueModules = new Set(
          approvedRows.map((r) => r.courseId || (r.modularTitle || '').trim().toLowerCase()),
        );
        if (uniqueModules.size >= requiredModules) {
          await this.dminRepo.manager.query(
            `UPDATE enrollments SET status = 'COMPLETED'
             WHERE organizationId = ? AND studentId = ? AND programId = ? AND courseId IS NULL AND status = 'ACTIVE'`,
            [organizationId, saved.studentId, saved.programId],
          );
        }
      } catch {}
    }

    return saved;
  }

  async deleteSubmission(organizationId: string, id: string) {
    const record = await this.findOne(organizationId, id);
    return this.dminRepo.remove(record);
  }
}
