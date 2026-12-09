import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, In, IsNull } from 'typeorm';

export function getProgramShortcut(name: string, degreeTitle?: string): string {
  const str = `${degreeTitle || ''} ${name || ''}`.trim();
  if (/doctor\s*of\s*ministry|d\.?min/i.test(str)) return 'D.Min';
  if (/b\.?th\s*upgrader/i.test(str)) return 'M.Div (Upgrader)';
  if (/master\s*of\s*divinity|m\.?div/i.test(str)) return 'M.Div';
  if (/master\s*of\s*arts|ma-bs|biblical\s*studies/i.test(str)) return 'MA-BS';
  const acronym = name.replace(/[^A-Za-z]/g, ' ').split(/\s+/).filter(Boolean).map(w => w[0]?.toUpperCase()).join('');
  return acronym.length >= 2 ? acronym : name.substring(0, 6).toUpperCase();
}

export function getCountryCode(countryStr?: string): string {
  if (!countryStr || typeof countryStr !== 'string') return 'IND';
  const c = countryStr.trim().toLowerCase();
  if (c.includes('india') || c === 'in' || c === 'ind') return 'IND';
  if (c.includes('united states') || c.includes('usa') || c === 'us' || c.includes('america')) return 'USA';
  if (c.includes('united kingdom') || c.includes('uk') || c === 'gbr' || c.includes('britain') || c.includes('england')) return 'GBR';
  if (c.includes('kenya') || c === 'ken') return 'KEN';
  if (c.includes('nigeria') || c === 'nga') return 'NGA';
  if (c.includes('philippines') || c === 'phl') return 'PHL';
  if (c.includes('canada') || c === 'can') return 'CAN';
  if (c.includes('australia') || c === 'aus') return 'AUS';
  if (c.includes('singapore') || c === 'sgp') return 'SGP';
  if (c.includes('south africa') || c === 'zaf') return 'ZAF';
  if (c.includes('ghana') || c === 'gha') return 'GHA';
  if (c.includes('malaysia') || c === 'mys') return 'MYS';
  if (c.includes('germany') || c === 'deu') return 'DEU';
  if (c.includes('korea') || c === 'kor') return 'KOR';
  if (c.includes('nepal') || c === 'npl') return 'NPL';
  if (c.includes('sri lanka') || c === 'lka') return 'LKA';
  if (c.includes('myanmar') || c === 'mmr') return 'MMR';
  if (c.includes('uae') || c.includes('emirates') || c === 'are') return 'ARE';
  const clean = countryStr.replace(/[^A-Za-z]/g, '').toUpperCase();
  return clean.length === 3 ? clean : (clean.length > 3 ? clean.substring(0, 3) : 'GLB');
}

export function computeStandardBatchName(programName: string, degreeTitle: string | undefined, countryStr: string | undefined, ataStatus: string | undefined, date = new Date()): string {
  const progShortcut = getProgramShortcut(programName, degreeTitle);
  const countryCode = getCountryCode(countryStr);
  const track = (ataStatus === 'ATA') ? 'ATA' : 'NON-ATA';
  const currentMonth = date.getMonth();
  const year = date.getFullYear();
  const season = (currentMonth >= 3 && currentMonth <= 7) ? 'Apr - Aug' : 'Sep - Mar';
  return `${progShortcut} - ${countryCode} - ${track} - ${season} ${year} Batch`;
}
import { PaginationQueryDto } from '../../common/dto/pagination.dto';
import { createPaginatedResponse } from '../../common/utils/pagination.util';
import { User } from '../users/entities/user.entity';
import { Enrollment } from '../enrollment/entities/enrollment.entity';
import { Region } from '../regions/entities/region.entity';
import { Course } from '../courses/entities/course.entity';
import { Exam } from '../exams/entities/exam.entity';
import { Attempt } from '../exams/entities/attempt.entity';
import { Lesson } from '../content/entities/lesson.entity';
import { LessonProgress } from '../progress/entities/lessonProgress.entity';
import { Assignment } from '../assignments/entities/assignment.entity';
import { Submission } from '../assignments/entities/submission.entity';
import { Program } from '../programs/entities/program.entity';
import { ProgramCourseMapping } from '../programs/entities/program-course-mapping.entity';
import { AcademicBatch } from '../transcripts/entities/academic-batch.entity';
import { Semester } from '../semesters/entities/semester.entity';
import { OfflineGrade } from '../manual-grades/entities/offline-grade.entity';
import { StudentProfile } from './entities/student-profile.entity';
import { RegionConfig } from '../regions/entities/region-config.entity';
import { EnrollmentService } from '../enrollment/enrollment.service';
import { computeSubjectResult } from '../../common/utils/subject-result.util';
import { logStudentActivity } from '../../common/utils/activity-log.util';

@Injectable()
export class StudentsService {
  constructor(
    private dataSource: DataSource,
    @InjectRepository(User) private userRepository: Repository<User>,
    @InjectRepository(StudentProfile) private studentProfileRepository: Repository<StudentProfile>,
    @InjectRepository(Enrollment)
    private enrollmentRepository: Repository<Enrollment>,
    @InjectRepository(Course) private courseRepository: Repository<Course>,
    @InjectRepository(Exam) private examRepository: Repository<Exam>,
    @InjectRepository(Attempt) private attemptRepository: Repository<Attempt>,
    @InjectRepository(Lesson) private lessonRepository: Repository<Lesson>,
    @InjectRepository(LessonProgress) private lessonProgressRepository: Repository<LessonProgress>,
    @InjectRepository(Assignment) private assignmentRepository: Repository<Assignment>,
    @InjectRepository(Submission) private submissionRepository: Repository<Submission>,
    @InjectRepository(Program) private programRepository: Repository<Program>,
    @InjectRepository(AcademicBatch) private batchRepository: Repository<AcademicBatch>,
    @InjectRepository(Semester) private semesterRepository: Repository<Semester>,
    @InjectRepository(OfflineGrade) private offlineGradeRepository: Repository<OfflineGrade>,
    private enrollmentService: EnrollmentService,
  ) {}

  async getAllStudents(organizationId: string, queryDto: any) {
    const { page = 1, limit = 10, search, track, regionId, programId, batchId } = queryDto;
    const skip = (page - 1) * limit;

    const queryBuilder = this.userRepository
      .createQueryBuilder('user')
      .leftJoinAndMapOne('user.region', Region, 'region', 'region.id = user.regionId')
      .leftJoinAndSelect('user.studentProfile', 'sp')
      .where('user.organizationId = :organizationId', { organizationId })
      .andWhere('user.userType = :userType', { userType: 'STUDENT' })
      .andWhere('user.isDeleted = :isDeleted', { isDeleted: false });

    if (search) {
      queryBuilder.andWhere(
        '(user.fullName LIKE :search OR user.email LIKE :search)',
        { search: `%${search}%` },
      );
    }

    if (regionId) {
      queryBuilder.andWhere('user.regionId = :regionId', { regionId });
    }

    if (programId) {
      queryBuilder.andWhere('user.programId = :programId', { programId });
    }

    if (batchId) {
      queryBuilder.andWhere('user.batchId = :batchId', { batchId });
    }

    if (track === 'ATA') {
      // A3: users.ataStatus is the single source of truth
      queryBuilder.andWhere('user.ataStatus = :ataStatus', {
        ataStatus: 'ATA',
      });
    } else if (track === 'NON_ATA') {
      queryBuilder.andWhere('(user.ataStatus IS NULL OR user.ataStatus != :ataStatus)', {
        ataStatus: 'ATA',
      });
    }

    const [users, totalItems] = await queryBuilder
      .orderBy('user.createdAt', 'DESC')
      .skip(skip)
      .take(limit)
      .getManyAndCount();

    const data = users.map((userEntity) => {
      const resolvedAta = userEntity.ataStatus || ((userEntity as any).region?.isAta ? 'ATA' : 'NON_ATA');
      const isAtaFlag = resolvedAta === 'ATA';
      return {
        _id: userEntity.id,
        id: userEntity.id,
        fullName: userEntity.fullName,
        email: userEntity.email,
        mobile: userEntity.mobile,
        registrationId: userEntity.registrationId || (userEntity.customProfile as any)?.registrationId || null,
        status: userEntity.status,
        ataStatus: resolvedAta,
        isAtaStudent: isAtaFlag,
        interviewStatus: userEntity.interviewStatus || 'PENDING',
        interviewDetails: userEntity.interviewDetails || {},
        createdAt: userEntity.createdAt,
        customProfile: userEntity.customProfile || {},
        studentProfile: userEntity.studentProfile || null,
        regionId: (userEntity as any).region
          ? {
              _id: (userEntity as any).region.id,
              id: (userEntity as any).region.id,
              name: (userEntity as any).region.name,
              isAta: (userEntity as any).region.isAta,
            }
          : null,
      };
    });


    if (data.length > 0) {
      const studentIds = data.map((s) => s.id);

      const enrollmentsData = await this.enrollmentRepository
        .createQueryBuilder('enrollment')
        .where('enrollment.organizationId = :organizationId', { organizationId })
        .andWhere('enrollment.studentId IN (:...studentIds)', { studentIds })
        .andWhere('enrollment.status IN (:...status)', {
          status: ['ACTIVE', 'COMPLETED'],
        })
        .getMany();

      const programIds = [
        ...new Set(enrollmentsData.map((e) => e.programId).filter(Boolean)),
      ];
      const programsMap: Record<string, number> = {};
      if (programIds.length > 0) {
        const programRows = await this.enrollmentRepository.manager
          .createQueryBuilder()
          .select(['p.id AS id', 'p.totalSubjects AS totalSubjects'])
          .from('programs', 'p')
          .where('p.id IN (:...programIds)', { programIds })
          .getRawMany();
        programRows.forEach((p) => (programsMap[p.id] = p.totalSubjects));
      }

      data.forEach((s) => {
        const sEnrollments = enrollmentsData.filter((e) => e.studentId === s.id);
        const programEnrollment = sEnrollments.find(
          (e) => e.programId && !e.courseId,
        );

        if (programEnrollment) {
          const completedCourses = sEnrollments.filter(
            (e) =>
              e.programId === programEnrollment.programId &&
              e.courseId &&
              e.status === 'COMPLETED',
          ).length;
          const totalSubjects = programsMap[programEnrollment.programId] || 0;
          (s as any).programProgress = totalSubjects > 0 ? `${completedCourses} / ${totalSubjects}` : `${completedCourses}`;
          (s as any).enrolledCoursesCount = completedCourses;
          (s as any).expectedGraduationDate =
            programEnrollment.expectedGraduationDate;
        } else {
          const enrolledCourses = sEnrollments.filter((e) => e.courseId).length;
          (s as any).programProgress = `${enrolledCourses} Courses`;
          (s as any).enrolledCoursesCount = enrolledCourses;
        }
      });
    }

    return createPaginatedResponse(data, totalItems, page, limit);
  }

  async getStudentById(studentId: string, organizationId: string) {
    const student = await this.userRepository.findOne({
      where: {
        id: studentId,
        organizationId,
        userType: 'STUDENT',
        isDeleted: false,
      },
      relations: { studentProfile: true },
    });
    if (!student) throw new NotFoundException('Student not found');
    delete (student as any).passwordHash;
    return student;
  }

  async updateStudent(
    studentId: string,
    organizationId: string,
    updateData: any,
  ) {
    const student = await this.userRepository.findOne({
      where: {
        id: studentId,
        organizationId,
        userType: 'STUDENT',
        isDeleted: false,
      },
    });
    if (!student) throw new NotFoundException('Student not found');

    if (updateData.registrationId !== undefined) {
      student.registrationId = updateData.registrationId ? updateData.registrationId.trim() : null;
    }

    const userUpdateFields = ['fullName', 'mobile', 'regionId', 'ataStatus', 'registrationId', 'programId', 'batchId'];
    const userPayload: any = {};
    const incomingCustomProfile: any = {};

    for (const key of Object.keys(updateData)) {
      if (userUpdateFields.includes(key)) {
        userPayload[key] = updateData[key];
      } else if (key === 'customProfile' && typeof updateData[key] === 'object' && updateData[key] !== null) {
        Object.assign(incomingCustomProfile, updateData[key]);
      } else {
        incomingCustomProfile[key] = updateData[key];
      }
    }

    if (incomingCustomProfile.ataStatus && !userPayload.ataStatus) {
      userPayload.ataStatus = incomingCustomProfile.ataStatus;
    }

    if (Object.keys(userPayload).length > 0) {
      await this.userRepository.update(
        { id: studentId, organizationId, userType: 'STUDENT', isDeleted: false },
        userPayload,
      );
    }

    if (Object.keys(incomingCustomProfile).length > 0) {
      const mergedCustomProfile = {
        ...(student.customProfile || {}),
        ...incomingCustomProfile,
      };
      await this.userRepository.update({ id: studentId, organizationId }, { customProfile: mergedCustomProfile });
    }

    const updatedStudent = await this.userRepository.findOne({
      where: { id: studentId, organizationId },
    });
    if (updatedStudent) {
      delete (updatedStudent as any).passwordHash;
    }
    return updatedStudent;
  }

  async deleteStudent(studentId: string, organizationId: string) {
    const student = await this.userRepository.findOne({
      where: {
        id: studentId,
        organizationId,
        userType: 'STUDENT',
        isDeleted: false,
      },
    });
    if (!student) throw new NotFoundException('Student not found');

    await this.userRepository.update({ id: studentId }, { isDeleted: true });
    return { message: 'Student deleted successfully' };
  }

  async getPendingStudents(organizationId: string, queryDto: any) {
    const { page = 1, limit = 10, search, regionId } = queryDto;
    const skip = (page - 1) * limit;

    const queryBuilder = this.userRepository
      .createQueryBuilder('user')
      .leftJoinAndMapOne('user.region', Region, 'region', 'region.id = user.regionId')
      .leftJoinAndSelect('user.studentProfile', 'sp')
      .where('user.organizationId = :organizationId', { organizationId })
      .andWhere('user.userType = :userType', { userType: 'STUDENT' })
      .andWhere('user.status = :status', { status: 'PENDING' })
      .andWhere('user.isDeleted = :isDeleted', { isDeleted: false });

    if (search) {
      queryBuilder.andWhere(
        '(user.fullName LIKE :search OR user.email LIKE :search)',
        { search: `%${search}%` },
      );
    }

    if (regionId) {
      queryBuilder.andWhere('user.regionId = :regionId', { regionId });
    }

    const [users, totalItems] = await queryBuilder
      .orderBy('user.createdAt', 'DESC')
      .skip(skip)
      .take(limit)
      .getManyAndCount();

    const data = users.map((userEntity) => {
      return {
        _id: userEntity.id,
        id: userEntity.id,
        fullName: userEntity.fullName,
        email: userEntity.email,
        mobile: userEntity.mobile,
        status: userEntity.status,
        ataStatus: userEntity.ataStatus || 'NON_ATA',
        interviewStatus: userEntity.interviewStatus || 'PENDING',
        interviewDetails: userEntity.interviewDetails || {},
        createdAt: userEntity.createdAt,
        customProfile: userEntity.customProfile || {},
        studentProfile: userEntity.studentProfile || null,
        regionId: (userEntity as any).region
          ? {
              _id: (userEntity as any).region.id,
              id: (userEntity as any).region.id,
              name: (userEntity as any).region.name,
              isAta: (userEntity as any).region.isAta,
            }
          : null,
      };
    });

    return createPaginatedResponse(data, totalItems, page, limit);
  }

  async scheduleInterview(
    studentId: string,
    adminId: string,
    interviewData: {
      zoomMeetingUrl?: string;
      scheduledDate?: string;
      scheduledTime?: string;
      interviewerNotes?: string;
    },
    organizationId?: string,
  ) {
    const whereClause: any = {
      id: studentId,
      userType: 'STUDENT',
      isDeleted: false,
    };
    if (organizationId) whereClause.organizationId = organizationId;

    const student = await this.userRepository.findOne({ where: whereClause });
    if (!student) {
      throw new NotFoundException('Student not found');
    }

    const crypto = require('crypto');
    const confirmToken = crypto.randomBytes(24).toString('hex');
    const frontendBase = process.env.FRONTEND_URL || 'http://localhost:5175';
    const confirmLink = `${frontendBase}/confirm-interview?token=${confirmToken}`;

    let zoomMeetingUrl = interviewData.zoomMeetingUrl || '';
    let zoomMeetingId: string | null = null;
    if (!zoomMeetingUrl && organizationId) {
      const { createZoomMeeting } = require('../../common/utils/zoom.util');
      const zoomRes = await createZoomMeeting(this.userRepository.manager, organizationId, {
        topic: `Admission Interview - ${student.fullName}`,
        durationMinutes: 30,
        fallbackUrl: '',
      });
      zoomMeetingUrl = zoomRes.joinUrl || '';
      zoomMeetingId = zoomRes.meetingId || null;
    }

    student.interviewStatus = 'SCHEDULED';
    student.interviewDetails = {
      ...(student.interviewDetails || {}),
      ...interviewData,
      ...(zoomMeetingUrl ? { zoomMeetingUrl } : {}),
      ...(zoomMeetingId ? { zoomMeetingId } : {}),
      confirmToken,
      confirmLink,
      scheduledAt: new Date(),
      scheduledBy: adminId,
    };

    await this.userRepository.save(student);

    // A2: Attempt to email confirmation link if SMTP is configured
    if (student.email && process.env.SMTP_HOST) {
      try {
        const nodemailer = require('nodemailer');
        const transporter = nodemailer.createTransport({
          host: process.env.SMTP_HOST,
          port: Number(process.env.SMTP_PORT || 587),
          secure: process.env.SMTP_SECURE === 'true',
          auth: process.env.SMTP_USER
            ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
            : undefined,
        });
        await transporter.sendMail({
          from: process.env.SMTP_FROM || process.env.SMTP_USER || 'noreply@cotr.local',
          to: student.email,
          subject: 'Admission Interview Scheduled — Please Confirm',
          text: `Hello ${student.fullName},\n\nYour admission interview has been scheduled${interviewData.scheduledDate ? ` for ${interviewData.scheduledDate}` : ''}${interviewData.scheduledTime ? ` at ${interviewData.scheduledTime}` : ''}.\n${zoomMeetingUrl ? `Meeting URL: ${zoomMeetingUrl}\n` : ''}\nPlease confirm your attendance using this one-time link:\n${confirmLink}\n`,
        });
      } catch {}
    }

    return { message: 'Interview scheduled successfully', confirmLink, zoomMeetingUrl, student };
  }

  async confirmInterviewByToken(token: string) {
    if (!token || typeof token !== 'string') {
      throw new BadRequestException('Confirmation token is required');
    }

    const candidates = await this.userRepository.find({
      where: { userType: 'STUDENT', isDeleted: false },
    });
    const student = candidates.find(
      (u) => u.interviewDetails?.confirmToken === token,
    );
    if (!student) {
      throw new NotFoundException('Invalid or expired interview confirmation link');
    }

    student.interviewStatus = 'CONFIRMED';
    const nextDetails = { ...(student.interviewDetails || {}) };
    delete nextDetails.confirmToken;
    nextDetails.studentAccepted = true;
    nextDetails.confirmedAt = new Date();
    student.interviewDetails = nextDetails;

    await this.userRepository.save(student);
    return {
      success: true,
      message: 'Interview schedule confirmed successfully',
      studentName: student.fullName,
      scheduledDate: nextDetails.scheduledDate || null,
      scheduledTime: nextDetails.scheduledTime || null,
    };
  }

  async confirmInterview(studentId: string, organizationId?: string) {
    const whereClause: any = {
      id: studentId,
      userType: 'STUDENT',
      isDeleted: false,
    };
    if (organizationId) whereClause.organizationId = organizationId;

    const student = await this.userRepository.findOne({
      where: whereClause,
    });
    if (!student) {
      throw new NotFoundException('Student not found');
    }

    student.interviewStatus = 'CONFIRMED';
    student.interviewDetails = {
      ...(student.interviewDetails || {}),
      studentAccepted: true,
      confirmedAt: new Date(),
    };

    await this.userRepository.save(student);
    return { message: 'Interview schedule confirmed successfully', student };
  }

  async approveStudent(
    studentId: string,
    adminId: string,
    organizationId?: string,
    approvalData?: {
      registrationId?: string;
      admissionNotes?: string;
      batchId?: string;
      semesterId?: string;
      programId?: string;
      ataStatus?: 'ATA' | 'NON_ATA';
      deferEnrollmentUntilPurchase?: boolean;
    },
  ) {
    const whereClause: any = {
      id: studentId,
      userType: 'STUDENT',
      status: 'PENDING',
    };
    if (organizationId) whereClause.organizationId = organizationId;

    const student = await this.userRepository.findOne({ where: whereClause });
    if (!student) {
      throw new NotFoundException('Pending student not found');
    }

    student.status = 'ACTIVE';
    student.interviewStatus = 'COMPLETED';
    student.approvedBy = adminId;
    student.approvedAt = new Date();

    if (approvalData) {
      if (approvalData.registrationId) student.registrationId = approvalData.registrationId.trim();
      if (approvalData.programId) student.programId = approvalData.programId;
      if (approvalData.batchId) student.batchId = approvalData.batchId;
      if (approvalData.semesterId) student.semesterId = approvalData.semesterId;
      if (approvalData.ataStatus === 'ATA' || approvalData.ataStatus === 'NON_ATA') {
        student.ataStatus = approvalData.ataStatus;
      }
      if (approvalData.admissionNotes) {
        student.interviewDetails = {
          ...(student.interviewDetails || {}),
          admissionNotes: approvalData.admissionNotes,
          completedAt: new Date(),
        };
      }
    }

    // Auto-resolve or create cohort batch for student upon admission approval
    let targetBatch: AcademicBatch | null = null;
    if (approvalData?.batchId && !approvalData.batchId.startsWith('auto:') && approvalData.batchId !== 'deferred') {
      targetBatch = await this.batchRepository.findOne({
        where: { id: approvalData.batchId, organizationId: student.organizationId },
      });
    }

    if (!targetBatch && student.programId) {
      const program = await this.programRepository.findOne({
        where: { id: student.programId },
      });

      let rawCp: any = student.customProfile;
      while (typeof rawCp === 'string') {
        try { rawCp = JSON.parse(rawCp); } catch (e) { break; }
      }

      const countryStr = rawCp?.countryLivingIn || rawCp?.countryOfCitizenship || (student as any).region?.name;
      const ataTrack = (student.ataStatus === 'ATA' || rawCp?.ataStatus === 'ATA') ? 'ATA' : 'NON-ATA';
      const computedName = computeStandardBatchName(program?.name || '', program?.degreeTitle, countryStr, ataTrack);

      const defaultBatchName =
        (approvalData as any)?.autoBatchName?.replace(/\s*\(Auto\)/i, '').trim() ||
        computedName;

      targetBatch = await this.batchRepository.findOne({
        where: [
          {
            name: defaultBatchName,
            organizationId: student.organizationId,
            programId: student.programId,
          },
          {
            name: computedName,
            organizationId: student.organizationId,
            programId: student.programId,
          },
        ],
        order: { createdAt: 'DESC' },
      });

      if (!targetBatch) {
        // First student in this cohort: create on-demand
        const now = new Date();

        // A14: ATA uses Country's customDurationYears if available; NON-ATA uses main program maxDurationYears
        let durationYears = program?.maxDurationYears || 3;
        if (ataTrack === 'ATA') {
          try {
            const regionConfigRepo = this.dataSource.getRepository(RegionConfig);
            const regConfig = await regionConfigRepo.findOne({
              where: [
                { programId: student.programId, regionName: countryStr, organizationId: student.organizationId },
                { programId: student.programId, regionName: countryStr },
              ],
            });
            if (regConfig && regConfig.customDurationYears) {
              durationYears = regConfig.customDurationYears;
            }
          } catch (e) {}
        }

        const endDate = new Date(now);
        endDate.setFullYear(endDate.getFullYear() + durationYears);
        endDate.setDate(endDate.getDate() - 1);

        targetBatch = this.batchRepository.create({
          organizationId: student.organizationId,
          programId: student.programId,
          name: defaultBatchName,
          degreeName: program?.name || 'Degree Program',
          totalSemesters: program?.totalSemesters || 1,
          totalCreditsRequired: 0,
          courseMappings: [],
          startDate: now,
          endDate: endDate,
          status: 'ACTIVE',
          currentEnrolledCount: 1,
        });
        targetBatch = await this.batchRepository.save(targetBatch);

        try {
          const threadRepo = this.dataSource.getRepository('Thread');
          const group = threadRepo.create({
            organizationId: student.organizationId,
            threadType: 'BATCH_GROUP',
            batchId: targetBatch.id,
            title: `${targetBatch.name} Cohort Discussion`,
            content: `Welcome to the official cohort group for ${targetBatch.name}!`,
            lastMessage: 'Welcome to your cohort discussion group!',
            lastMessageAt: new Date(),
          });
          await threadRepo.save(group);
        } catch (e) {}
      } else {
        targetBatch.currentEnrolledCount = (targetBatch.currentEnrolledCount || 0) + 1;
        await this.batchRepository.save(targetBatch);
      }
    }

    if (targetBatch) {
      student.batchId = targetBatch.id;
    } else {
      student.batchId = null as any;
      student.semesterId = null as any;
    }

    await this.userRepository.save(student);

    // Ensure program-level enrollment record exists
    if (student.programId) {
      try {
        let progEnroll = await this.enrollmentRepository.findOne({
          where: {
            studentId: student.id,
            programId: student.programId,
            courseId: IsNull(),
          },
        });
        if (!progEnroll) {
          progEnroll = this.enrollmentRepository.create({
            organizationId: student.organizationId,
            studentId: student.id,
            programId: student.programId,
            batchId: targetBatch?.id || student.batchId,
            status: 'ACTIVE',
            paymentStatus: 'PAID',
            source: 'ADMIN_ENROLL',
            createdAt: new Date(),
            updatedAt: new Date(),
          });
          await this.enrollmentRepository.save(progEnroll);
        } else if (targetBatch) {
          progEnroll.batchId = targetBatch.id;
          progEnroll.status = 'ACTIVE';
          await this.enrollmentRepository.save(progEnroll);
        }
      } catch (err: any) {
        console.warn(`Program enrollment sync skipped: ${err.message}`);
      }
    }

    await logStudentActivity(
      this.userRepository.manager,
      student.organizationId,
      student.id,
      'STUDENT_APPROVED',
      'Admission Approved',
      { programId: student.programId, batchId: student.batchId, ataStatus: student.ataStatus },
      adminId,
    );

    return { message: 'Student admission approved successfully. Cohort and courses will be assigned upon first course purchase.', student };
  }

  async rejectStudent(
    studentId: string,
    adminId: string,
    reason: string,
    organizationId?: string,
  ) {
    const whereClause: any = {
      id: studentId,
      userType: 'STUDENT',
      status: 'PENDING',
    };
    if (organizationId) whereClause.organizationId = organizationId;

    const student = await this.userRepository.findOne({ where: whereClause });
    if (!student) {
      throw new NotFoundException('Pending student not found');
    }

    student.status = 'REJECTED';
    student.interviewStatus = 'REJECTED';
    student.rejectionReason = reason;
    student.rejectedBy = adminId;
    student.rejectedAt = new Date();

    await this.userRepository.save(student);

    return { message: 'Student rejected successfully', student };
  }

  async getDetailedStudentById(
    studentId: string,
    organizationId: string,
    facultyId?: string,
  ) {
    // 1. Fetch Student Profile
    const student = await this.userRepository.findOne({
      where: {
        id: studentId,
        organizationId,
        userType: 'STUDENT',
        isDeleted: false,
      },
      select: {
        id: true,
        fullName: true,
        email: true,
        mobile: true,
        status: true,
        programId: true,
        batchId: true,
        semesterId: true,
        ataStatus: true,
        interviewStatus: true,
        interviewDetails: true,
        createdAt: true,
        registrationId: true,
        customProfile: true,
        regionId: true,
      },
    });

    if (!student) throw new NotFoundException('Student not found');

    // Ensure customProfile is an object
    if (typeof (student as any).customProfile === 'string') {
      try {
        (student as any).customProfile = JSON.parse(
          (student as any).customProfile,
        );
      } catch (e) {
        (student as any).customProfile = {};
      }
    } else if (!(student as any).customProfile) {
      (student as any).customProfile = {};
    }

    // Load and merge structured profile from student_profiles table
    try {
      const sp = await this.studentProfileRepository.findOne({ where: { userId: studentId } });
      if (sp) {
        (student as any).studentProfile = sp;
        (student as any).customProfile = {
          ...sp,
          ...((student as any).customProfile || {}),
        };
        if (!student.registrationId && ((sp as any).registrationId || (student.customProfile as any).registrationId)) {
          student.registrationId = (sp as any).registrationId || (student.customProfile as any).registrationId;
        }
      }
    } catch (e) {}

    // Map region name if exists
    if ((student as any).regionId) {
      try {
        const regionRepo = this.dataSource.getRepository('Region');
        const region = await regionRepo.findOne({
          where: { id: (student as any).regionId },
        });
        if (region) {
          (student as any).regionId = { id: region.id, name: (region as any).name };
        }
      } catch (e) {}
    }

    // 2. Fetch Enrollments (read-only: never write batches or enrollments on profile view)
    const enrollments = await this.enrollmentRepository.find({
      where: {
        studentId,
        organizationId,
        status: In(['ACTIVE', 'COMPLETED']),
      },
    });

    const courseIds = enrollments.map((e) => e.courseId);
    let courses: any[] = [];

    let totalVideosMap = new Map();
    let totalExamsMap = new Map();
    let totalAssignmentsMap = new Map();

    let completedVideosMap = new Map();
    let completedExamsMap = new Map();
    let completedAssignmentsMap = new Map();

    let totalLessonsMap = new Map();
    let completedLessonsMap = new Map();
    let completedLessonIdsSet = new Set<string>();

    if (courseIds.length > 0) {
      const courseQuery = this.courseRepository
        .createQueryBuilder('course')
        .where('course.id IN (:...courseIds)', { courseIds })
        .andWhere('course.organizationId = :organizationId', {
          organizationId,
        });

      if (facultyId) {
        courseQuery.andWhere('course.instructorIds LIKE :facultyId', {
          facultyId: `%${facultyId}%`,
        });
      }

      courses = await courseQuery.getMany();

      const filteredCourseIds = courses.map((c) => c.id);
      if (filteredCourseIds.length > 0) {
        const tLessons = await this.lessonRepository
          .createQueryBuilder('lesson')
          .where('lesson.courseId IN (:...filteredCourseIds)', {
            filteredCourseIds,
          })
          .andWhere('lesson.organizationId = :organizationId', {
            organizationId,
          })
          .andWhere('lesson.isDeleted = :isDeleted', { isDeleted: false })
          .select('lesson.courseId', 'courseId')
          .addSelect('COUNT(*)', 'count')
          .groupBy('lesson.courseId')
          .getRawMany();
        totalLessonsMap = new Map(
          tLessons.map((l) => [l.courseId, parseInt(l.count, 10)]),
        );

        const tVideos = await this.lessonRepository
          .createQueryBuilder('lesson')
          .where('lesson.courseId IN (:...filteredCourseIds)', {
            filteredCourseIds,
          })
          .andWhere('lesson.organizationId = :organizationId', {
            organizationId,
          })
          .andWhere('lesson.isDeleted = :isDeleted', { isDeleted: false })
          .andWhere('(lesson.type = :type OR lesson.videoUrl IS NOT NULL)', {
            type: 'VIDEO',
          })
          .select('lesson.courseId', 'courseId')
          .addSelect('COUNT(*)', 'count')
          .groupBy('lesson.courseId')
          .getRawMany();
        totalVideosMap = new Map(
          tVideos.map((v) => [v.courseId, parseInt(v.count, 10)]),
        );

        const tExams = await this.examRepository
          .createQueryBuilder('exam')
          .where('exam.courseId IN (:...filteredCourseIds)', {
            filteredCourseIds,
          })
          .andWhere('exam.organizationId = :organizationId', {
            organizationId,
          })
          .select('exam.courseId', 'courseId')
          .addSelect('COUNT(*)', 'count')
          .groupBy('exam.courseId')
          .getRawMany();
        totalExamsMap = new Map(
          tExams.map((e) => [e.courseId, parseInt(e.count, 10)]),
        );

        const tAssignments = await this.assignmentRepository
          .createQueryBuilder('assignment')
          .where('assignment.courseId IN (:...filteredCourseIds)', {
            filteredCourseIds,
          })
          .andWhere('assignment.organizationId = :organizationId', {
            organizationId,
          })
          .select('assignment.courseId', 'courseId')
          .addSelect('COUNT(*)', 'count')
          .groupBy('assignment.courseId')
          .getRawMany();
        totalAssignmentsMap = new Map(
          tAssignments.map((a) => [a.courseId, parseInt(a.count, 10)]),
        );

        const cLessons = await this.lessonProgressRepository
          .createQueryBuilder('lp')
          .where('lp.studentId = :studentId', { studentId })
          .andWhere('lp.courseId IN (:...filteredCourseIds)', {
            filteredCourseIds,
          })
          .andWhere('lp.isCompleted = :completed', { completed: true })
          .select('lp.courseId', 'courseId')
          .addSelect('COUNT(DISTINCT lp.lessonId)', 'count')
          .groupBy('lp.courseId')
          .getRawMany();
        completedLessonsMap = new Map(
          cLessons.map((l) => [l.courseId, parseInt(l.count, 10)]),
        );

        const allCompletedLps = await this.lessonProgressRepository.find({
          where: { studentId, isCompleted: true },
        });
        completedLessonIdsSet = new Set(
          allCompletedLps.map((p) => p.lessonId),
        );

        const cVideos = await this.lessonProgressRepository
          .createQueryBuilder('lp')
          .innerJoin(Lesson, 'lesson', 'lesson.id = lp.lessonId')
          .where('lp.studentId = :studentId', { studentId })
          .andWhere('lp.courseId IN (:...filteredCourseIds)', {
            filteredCourseIds,
          })
          .andWhere('lp.isCompleted = :completed', { completed: true })
          .andWhere('(lesson.type = :type OR lesson.videoUrl IS NOT NULL)', {
            type: 'VIDEO',
          })
          .select('lp.courseId', 'courseId')
          .addSelect('COUNT(DISTINCT lp.lessonId)', 'count')
          .groupBy('lp.courseId')
          .getRawMany();
        completedVideosMap = new Map(
          cVideos.map((v) => [v.courseId, parseInt(v.count, 10)]),
        );

        const cExams = await this.attemptRepository
          .createQueryBuilder('attempt')
          .leftJoin(Exam, 'exam', 'exam.id = attempt.examId')
          .where('attempt.studentId = :studentId', { studentId })
          .andWhere('exam.courseId IN (:...filteredCourseIds)', {
            filteredCourseIds,
          })
          .select('exam.courseId', 'courseId')
          .addSelect('COUNT(DISTINCT attempt.examId)', 'count')
          .groupBy('exam.courseId')
          .getRawMany();
        completedExamsMap = new Map(
          cExams.map((e) => [e.courseId, parseInt(e.count, 10)]),
        );

        const cAssignments = await this.submissionRepository
          .createQueryBuilder('sub')
          .leftJoin(Assignment, 'assignment', 'assignment.id = sub.assignmentId')
          .where('sub.studentId = :studentId', { studentId })
          .andWhere('assignment.courseId IN (:...filteredCourseIds)', {
            filteredCourseIds,
          })
          .select('assignment.courseId', 'courseId')
          .addSelect('COUNT(DISTINCT sub.assignmentId)', 'count')
          .groupBy('assignment.courseId')
          .getRawMany();
        completedAssignmentsMap = new Map(
          cAssignments.map((a) => [a.courseId, parseInt(a.count, 10)]),
        );
      }
    }

    // Fetch Programs, Batches, Semesters for these enrollments
    const programIds = [
      ...new Set(enrollments.map((e) => e.programId).filter(Boolean)),
    ];
    const batchIds = [
      ...new Set(enrollments.map((e) => e.batchId).filter(Boolean)),
    ];
    const semesterIds = [
      ...new Set([
        ...enrollments.map((e) => e.semesterId),
        ...courses.map((c: any) => c.semesterId),
      ].filter(Boolean)),
    ];

    const programs =
      programIds.length > 0
        ? await this.programRepository
            .createQueryBuilder('program')
            .where('program.id IN (:...programIds)', { programIds })
            .andWhere('program.organizationId = :organizationId', {
              organizationId,
            })
            .getMany()
        : [];
    const batches =
      batchIds.length > 0
        ? await this.batchRepository
            .createQueryBuilder('batch')
            .where('batch.id IN (:...batchIds)', { batchIds })
            .andWhere('batch.organizationId = :organizationId', {
              organizationId,
            })
            .getMany()
        : [];
    const semesters =
      semesterIds.length > 0
        ? await this.semesterRepository
            .createQueryBuilder('semester')
            .where('semester.id IN (:...semesterIds)', { semesterIds })
            .andWhere('semester.organizationId = :organizationId', {
              organizationId,
            })
            .getMany()
        : [];

    const offlineGrades = await this.offlineGradeRepository.find({
      where: { studentId, organizationId },
    });

    const validCourseIds = new Set(courses.map((c: any) => c.id));
    const filteredEnrollments = await Promise.all(
      enrollments
        .filter((e) => validCourseIds.has(e.courseId))
        .map(async (e) => {
          const totalL = totalLessonsMap.get(e.courseId) || 0;
          const compL = completedLessonsMap.get(e.courseId) || 0;
          const progPct = totalL > 0 ? Math.round((compL / totalL) * 100) : 0;

          const matchedCourse = courses.find((c: any) => c.id === e.courseId);
          const matchedSem =
            semesters.find(
              (s) =>
                s.id ===
                (e.semesterId ||
                  courses.find((c: any) => c.id === e.courseId)?.semesterId),
            ) || null;
          const rawGrade = offlineGrades.find((g) => g.courseId === e.courseId) || null;
          const subjectResult = await computeSubjectResult(
            this.enrollmentRepository.manager,
            organizationId,
            studentId,
            e.courseId,
            matchedSem?.id || e.semesterId || null,
          );

          return {
            ...e,
            progressPercentage: progPct,
            courseId: matchedCourse || e.courseId,
            course: matchedCourse || null,
            courseTitle: matchedCourse?.title || '',
            thumbnailUrl: matchedCourse?.thumbnailUrl || null,
            thumbnail: matchedCourse?.thumbnailUrl || null,
            program: programs.find((p) => p.id === e.programId)
              ? {
                  ...programs.find((p) => p.id === e.programId),
                  expectedGraduationDate:
                    enrollments.find(
                      (pe) => pe.programId === e.programId && !pe.courseId,
                    )?.expectedGraduationDate || null,
                }
              : null,
            batch: batches.find((b) => b.id === e.batchId) || null,
            semester: matchedSem,
            grade: rawGrade
              ? {
                  ...rawGrade,
                  totalScore: subjectResult?.totalScore ?? rawGrade.totalScore,
                  grade: subjectResult?.grade ?? rawGrade.grade,
                  passed: subjectResult?.passed ?? false,
                  passingMarks: subjectResult?.passingMarks ?? 0,
                  weightage: subjectResult?.weightage,
                }
              : null,
            subjectResult,
            completedLessonIds: Array.from(completedLessonIdsSet),
            curriculum: {
              videos: {
                total: totalVideosMap.get(e.courseId) || 0,
                completed: completedVideosMap.get(e.courseId) || 0,
              },
              exams: {
                total: totalExamsMap.get(e.courseId) || 0,
                completed: completedExamsMap.get(e.courseId) || 0,
              },
            },
          };
        }),
    );

    let attempts: any[] = [];
    if (validCourseIds.size > 0) {
      attempts = await this.attemptRepository.find({
        where: { studentId, organizationId },
      });

      if (attempts.length > 0) {
        const examIds = attempts.map((a) => a.examId);
        const exams = await this.examRepository
          .createQueryBuilder('exam')
          .where('exam.id IN (:...examIds)', { examIds })
          .andWhere('exam.courseId IN (:...courseIds)', {
            courseIds: Array.from(validCourseIds),
          })
          .getMany();

        const validExamIds = new Set(exams.map((e: any) => e.id));

        attempts = attempts
          .filter((a) => validExamIds.has(a.examId))
          .map((a: any) => ({
            ...a,
            exam: exams.find((e: any) => e.id === a.examId),
          }));
      }
    }

    // Include In-Video Quiz Answers and Lesson Checkpoint Answers in examResults
    try {
      const vqAnswers = await this.dataSource.getRepository('videoquizanswers')
        .createQueryBuilder('vqa')
        .leftJoin('videoquizs', 'vq', 'vq.id = vqa.quizId')
        .leftJoin('lessons', 'l', 'l.id = vqa.lessonId')
        .where('vqa.studentId = :studentId', { studentId })
        .andWhere('vqa.organizationId = :organizationId', { organizationId })
        .select([
          'vqa.id as id',
          'vqa.isCorrect as isCorrect',
          'vqa.marks as marks',
          'vqa.createdAt as createdAt',
          'vq.questionText as questionText',
          'l.courseId as courseId',
          'l.title as lessonTitle',
        ])
        .getRawMany();

      const mappedVqAttempts = vqAnswers.map(v => ({
        id: v.id,
        status: 'SUBMITTED',
        isPassed: !!v.isCorrect,
        score: v.marks !== null && v.marks !== undefined ? v.marks : (v.isCorrect ? 1 : 0),
        marksObtained: v.marks !== null && v.marks !== undefined ? v.marks : (v.isCorrect ? 1 : 0),
        courseId: v.courseId,
        createdAt: v.createdAt,
        exam: {
          title: `[In-Video Quiz] ${v.lessonTitle ? v.lessonTitle + ': ' : ''}${v.questionText || 'Checkpoint'}`,
          totalMarks: 1,
          isFinalExam: false,
          courseId: v.courseId,
        },
      }));

      attempts = [...attempts, ...mappedVqAttempts];
    } catch (err) {
      console.warn('Video quiz answers query:', err.message);
    }

    // V2: Load payments & admission history, and A11 activity log
    let payments: any[] = [];
    try {
      payments = await this.dataSource.query(
        `SELECT p.*, c.title AS courseTitle, pr.name AS programName
         FROM payments p
         LEFT JOIN courses c ON c.id = p.courseId
         LEFT JOIN programs pr ON pr.id = p.programId
         WHERE p.studentId = ? AND p.organizationId = ?
         ORDER BY p.createdAt DESC`,
        [studentId, organizationId],
      );
    } catch {}

    let activityLog: any[] = [];
    try {
      activityLog = await this.dataSource.query(
        `SELECT * FROM student_activity_log
         WHERE studentId = ? AND organizationId = ?
         ORDER BY createdAt DESC LIMIT 100`,
        [studentId, organizationId],
      );
    } catch {}

    return {
      profile: student,
      enrollments: filteredEnrollments,
      examResults: attempts,
      payments,
      admission: {
        registeredAt: student.createdAt,
        status: student.status,
        interviewStatus: student.interviewStatus,
        interviewDetails: student.interviewDetails || {},
        approvedBy: (student as any).approvedBy || null,
        approvedAt: (student as any).approvedAt || null,
        rejectedBy: (student as any).rejectedBy || null,
        rejectedAt: (student as any).rejectedAt || null,
        rejectionReason: (student as any).rejectionReason || null,
      },
      activityLog,
      stats: {
        totalCourses: filteredEnrollments.length,
        totalExamsAttempted: attempts.length,
        totalPayments: payments.length,
      },
    };
  }

  async getStudentJourney(organizationId: string, studentId: string) {
    const [payments, activityLog, progEnrolls, cyclicRows] = await Promise.all([
      this.dataSource.query(
        `SELECT p.id, p.amount, p.currency, p.status, p.paidAt, p.createdAt, p.invoiceNumber, c.title AS courseTitle
         FROM payments p LEFT JOIN courses c ON c.id = p.courseId
         WHERE p.studentId = ? AND p.organizationId = ? ORDER BY p.createdAt DESC`,
        [studentId, organizationId],
      ),
      this.dataSource.query(
        `SELECT * FROM student_activity_log
         WHERE studentId = ? AND organizationId = ? ORDER BY createdAt DESC LIMIT 100`,
        [studentId, organizationId],
      ),
      this.dataSource.query(
        `SELECT e.expectedGraduationDate, b.name AS batchName, b.endDate AS batchEndDate
         FROM enrollments e LEFT JOIN academic_batches b ON b.id = e.batchId
         WHERE e.studentId = ? AND e.organizationId = ? AND e.courseId IS NULL
         ORDER BY e.createdAt ASC LIMIT 1`,
        [studentId, organizationId],
      ),
      this.dataSource.query(
        `SELECT currentSemesterNumber, currentCycleRound, status FROM student_cyclic_progress
         WHERE studentId = ? AND organizationId = ? LIMIT 1`,
        [studentId, organizationId],
      ),
    ]);

    const deadline = progEnrolls?.[0]?.expectedGraduationDate || progEnrolls?.[0]?.batchEndDate || null;
    const daysLeft = deadline ? Math.ceil((new Date(deadline).getTime() - Date.now()) / (1000 * 60 * 60 * 24)) : null;

    return {
      deadline,
      daysLeft,
      batchName: progEnrolls?.[0]?.batchName || null,
      currentSemesterNumber: cyclicRows?.[0]?.currentSemesterNumber || 1,
      currentCycleRound: cyclicRows?.[0]?.currentCycleRound || 1,
      payments,
      activityLog,
    };
  }
}
