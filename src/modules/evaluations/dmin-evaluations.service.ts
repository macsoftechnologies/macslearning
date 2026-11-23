import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { DMinEvaluation } from './entities/dmin-evaluation.entity';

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

  async findOne(organizationId: string, id: string) {
    const record = await this.dminRepo.findOne({
      where: { id, organizationId },
    });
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
    const evaluation = this.dminRepo.create({
      organizationId,
      studentId,
      ...data,
      status: 'SUBMITTED',
    });
    return this.dminRepo.save(evaluation);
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
  ) {
    const record = await this.findOne(organizationId, id);

    if (data.status) record.status = data.status;
    if (data.marksObtained !== undefined) record.marksObtained = data.marksObtained;
    if (data.grade) record.grade = data.grade;
    if (data.facultyFeedback) record.facultyFeedback = data.facultyFeedback;
    if (data.adminFeedback) record.adminFeedback = data.adminFeedback;

    record.reviewedBy = reviewerId;
    record.reviewedAt = new Date();

    return this.dminRepo.save(record);
  }

  async deleteSubmission(organizationId: string, id: string) {
    const record = await this.findOne(organizationId, id);
    return this.dminRepo.remove(record);
  }
}
