import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In, IsNull } from 'typeorm';
import { assertAtaDeadlineNotExpired } from '../../common/utils/ata-deadline.util';
import { decryptSecret } from '../../common/utils/crypto.util';
import { createStripeCheckoutSession } from '../../common/utils/stripe.util';
import { logStudentActivity } from '../../common/utils/activity-log.util';
import { PaginationQueryDto } from '../../common/dto/pagination.dto';
import { createPaginatedResponse } from '../../common/utils/pagination.util';
import { v4 as uuidv4 } from 'uuid';
import { Payment } from '../payment/entities/payment.entity';
import { Enrollment } from './entities/enrollment.entity';
import { Course } from '../courses/entities/course.entity';
import { Lesson } from '../content/entities/lesson.entity';
import { LessonProgress } from '../progress/entities/lessonProgress.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { User } from '../users/entities/user.entity';
import { Program } from '../programs/entities/program.entity';
import { AcademicBatch } from '../transcripts/entities/academic-batch.entity';
import { Semester } from '../semesters/entities/semester.entity';
import { Region } from '../regions/entities/region.entity';
import { RegionConfig } from '../regions/entities/region-config.entity';
import { RegionCohort } from '../academic-batches/entities/batch.entity';

import { ProgramCourseMapping } from '../programs/entities/program-course-mapping.entity';
import { StudentCyclicProgress } from '../semesters/entities/student-cyclic-progress.entity';

@Injectable()
export class EnrollmentService {
  constructor(
    @InjectRepository(Payment) private paymentRepository: Repository<Payment>,
    @InjectRepository(Enrollment)
    private enrollmentRepository: Repository<Enrollment>,
    @InjectRepository(Course) private courseRepository: Repository<Course>,
    @InjectRepository(Lesson) private lessonRepository: Repository<Lesson>,
    @InjectRepository(LessonProgress)
    private lessonProgressRepository: Repository<LessonProgress>,
    @InjectRepository(Program) private programRepository: Repository<Program>,
    @InjectRepository(ProgramCourseMapping)
    private mappingRepository: Repository<ProgramCourseMapping>,
    @InjectRepository(StudentCyclicProgress)
    private cyclicProgressRepository: Repository<StudentCyclicProgress>,
    @InjectRepository(AcademicBatch) private batchRepository: Repository<AcademicBatch>,
    @InjectRepository(Semester) private semesterRepository: Repository<Semester>,
    @InjectRepository(RegionConfig) private regionConfigRepository: Repository<RegionConfig>,
    @InjectRepository(RegionCohort) private regionCohortRepository: Repository<RegionCohort>,
    @InjectRepository(User) private userRepository: Repository<User>,
    private notificationsService: NotificationsService,
  ) {}

  async getStudentRegionId(
    studentId: string,
    organizationId: string,
    fallbackRegionId?: string,
  ): Promise<string | undefined> {
    if (!studentId) return fallbackRegionId;
    const student = await this.userRepository.findOne({
      where: { id: studentId, organizationId },
      select: { id: true, regionId: true },
    });
    return student?.regionId || fallbackRegionId;
  }

  async enrollStudent(
    studentId: string,
    organizationId: string,
    courseId: string,

    regionId?: string,
  ) {
    const student = await this.userRepository.findOne({
      where: { id: studentId, organizationId },
    });
    if (student?.ataStatus === 'ATA') {
      throw new BadRequestException(
        'ATA accredited students cannot purchase standalone courses directly. Please enroll through your designated semester curriculum under My Program.',
      );
    }

    const course = await this.courseRepository.findOne({
      where: { id: courseId, organizationId },
    });
    if (!course) {
      throw new NotFoundException('Course not found');
    }

    // D1: Thesis-based programs (e.g. D.Min) do not buy semester courses
    if (student?.programId) {
      const progRows = await this.enrollmentRepository.manager.query(
        `SELECT programType FROM programs WHERE id = ? LIMIT 1`,
        [student.programId],
      );
      if (progRows?.[0]?.programType === 'THESIS_BASED') {
        throw new ForbiddenException(
          'Thesis-based programs do not use course purchases. Please submit your theses under My Theses.',
        );
      }
    }

    // A1: Department rule — student can only enroll in courses belonging to their selected program
    if (student?.programId) {
      let belongsToProgram = course.programId === student.programId;
      if (!belongsToProgram) {
        const mapped = await this.mappingRepository.findOne({
          where: { organizationId, programId: student.programId, courseId: course.id },
        });
        belongsToProgram = !!mapped;
      }
      if (!belongsToProgram) {
        throw new ForbiddenException(
          'You can only enroll in courses belonging to your selected department/program',
        );
      }
    }

    // S1: ATA deadline check
    await assertAtaDeadlineNotExpired(
      this.enrollmentRepository.manager,
      organizationId,
      studentId,
      course.programId || student?.programId,
    );

    const existingEnrollment = await this.enrollmentRepository.findOne({
      where: { organizationId, studentId, courseId, status: 'ACTIVE' },
    });
    if (existingEnrollment) {
      throw new BadRequestException('You are already enrolled in this course');
    }

    let isPaid = false;
    let amount = 0;
    let currency = 'USD';

    // 1. Check regional price first
    if (regionId && course.regionalPrices) {
      let parsedPrices = course.regionalPrices;
      if (typeof parsedPrices === 'string') {
        try {
          parsedPrices = JSON.parse(parsedPrices);
        } catch (e) {}
      }
      
      if (Array.isArray(parsedPrices) && parsedPrices.length > 0) {
        const rp = parsedPrices.find(
          (p: any) =>
            p.regionId === regionId ||
            (p.regionId && p.regionId._id === regionId) ||
            (p.regionId && p.regionId.id === regionId),
        );
        if (rp && rp.price !== undefined && rp.price !== null) {
          amount = parseFloat(rp.price) || 0;
          currency = rp.currency || 'USD';
          isPaid = true;
        }
      }
    }

    // 2. Fallback to base pricing if no regional price matched
    if (!isPaid) {
      const pricing = course.pricing;
      if (pricing?.isPaid) {
        isPaid = true;
        amount = parseFloat(pricing.amount) || 0;
        currency = pricing.currency || 'USD';
      } else if ((course as any).price) {
        isPaid = true;
        amount = parseFloat((course as any).price) || 0;
      }
    }

    let paymentRecord = null;

    if (isPaid) {
      const dummyPaymentId = `DUMMY-${uuidv4()}`;

      const payment = this.paymentRepository.create({
        organizationId,
        studentId,
        courseId,
        amount,
        currency,
        dummyPaymentId,
        status: 'COMPLETED',
        isPaid: true,
        paidAt: new Date(),
        createdBy: studentId,
      });
      paymentRecord = await this.paymentRepository.save(payment);
    }

    let expiresAt: Date | undefined = undefined;
    if (course.validityDays && course.validityDays > 0) {
      expiresAt = new Date(
        Date.now() + course.validityDays * 24 * 60 * 60 * 1000,
      );
    }

    // Link to program if applicable
    let batchId: string | undefined = undefined;
    if (course.programId) {
      const programEnrollment = await this.enrollmentRepository.findOne({
        where: {
          organizationId,
          studentId,
          programId: course.programId,
          status: 'ACTIVE',
        },
      });
      // We assume courseId IS NULL is the program enrollment, but simply finding any active enrollment 
      // for the program is enough to grab the batchId.
      if (programEnrollment) {
        batchId = programEnrollment.batchId;
      }
    }

    const enrollment = this.enrollmentRepository.create({
      organizationId,
      studentId,
      courseId,
      programId: course.programId,
      semesterId: course.semesterId,
      batchId,
      paymentStatus: (isPaid && amount > 0) ? 'PAID' : 'NOT_APPLICABLE',
      source: 'SELF_ENROLL',
      paymentId: paymentRecord ? paymentRecord.id : undefined,
      expiresAt,
    });

    await this.enrollmentRepository.save(enrollment);

    await this.courseRepository.update(
      { id: courseId, organizationId },
      { enrolledCount: (course.enrolledCount || 0) + 1 },
    );

    // Notify student of successful enrollment
    try {
      await this.notificationsService.createNotification(
        organizationId,
        studentId,
        'Enrolled in course',
        `You have been enrolled in course ${course.title || courseId}`,
        'ENROLLMENT',
        `/courses/${courseId}`,
      );
    } catch (e) {
      // ignore notification errors
    }

    // Notify faculty
    if (course.instructorIds && course.instructorIds.length > 0) {
      try {
        await this.notificationsService.createNotificationsBulk(
          organizationId,
          course.instructorIds,
          'New Student Enrolled',
          `A new student has enrolled in your course "${course.title || courseId}".`,
          'ENROLLMENT',
          `/faculty/courses/${courseId}/students`,
        );
      } catch (e) {}
    }

    return {
      success: true,
      dummyPaymentId: paymentRecord ? paymentRecord.dummyPaymentId : null,
      amount: paymentRecord ? paymentRecord.amount : null,
      debug: {
        regionId,
        parsedPrices: course.regionalPrices,
      },
      enrollment,
    };
  }

  async enrollInProgram(
    studentId: string,
    organizationId: string,
    programId: string,
    batchId?: string,
    regionId?: string,
    selectedCourseIds?: string[],
  ) {
    const program = await this.programRepository.findOne({
      where: { id: programId, organizationId }
    });
    
    if (!program) {
      throw new NotFoundException('Program not found');
    }

    // D1: Thesis-based programs (e.g. D.Min) do not buy semester courses
    if ((program as any).programType === 'THESIS_BASED') {
      throw new ForbiddenException(
        'Thesis-based programs do not use semester course enrollment. Please submit your theses under My Theses.',
      );
    }

    if (!selectedCourseIds || !selectedCourseIds.length) {
      throw new BadRequestException('No courses selected for this program');
    }

    const student = await this.userRepository.findOne({
      where: { id: studentId, organizationId },
    });

    // A1: Department rule — reject when programId is not the student's selected programId
    if (student?.programId && student.programId !== programId) {
      throw new ForbiddenException(
        'You can only enroll in courses belonging to your selected department/program',
      );
    }

    // S1: ATA deadline check
    await assertAtaDeadlineNotExpired(
      this.enrollmentRepository.manager,
      organizationId,
      studentId,
      programId,
    );

    // 1. Fetch all selected courses for this program
    const courses = await this.courseRepository.find({
      where: { organizationId, id: In(selectedCourseIds), status: 'PUBLISHED' },
    });
    
    if (!courses.length) {
      throw new BadRequestException('No valid courses found for this program');
    }

    // A1: Verify every selected course belongs to this program (via course.programId or program_course_mappings)
    const progMappings = await this.mappingRepository.find({
      where: { organizationId, programId },
    });
    const mappedCourseIds = new Set(progMappings.map((m) => String(m.courseId)));
    for (const c of courses) {
      if (c.programId !== programId && !mappedCourseIds.has(String(c.id))) {
        throw new ForbiddenException(
          `Course "${c.title || c.id}" does not belong to your selected program`,
        );
      }
    }

    // ATA Track Strict Enforcement: Validate that selected courses belong ONLY to active semester (A5 & S4)
    let ataBacklogIds: string[] = [];
    if (student?.ataStatus === 'ATA') {
      const cyclicProgress = await this.cyclicProgressRepository.findOne({
        where: { organizationId, studentId, programId },
      });

      const activeSemesterNumber = cyclicProgress?.currentSemesterNumber || 1;
      ataBacklogIds = cyclicProgress?.backlogCourseIds
        ? (typeof cyclicProgress.backlogCourseIds === 'string'
            ? JSON.parse(cyclicProgress.backlogCourseIds)
            : cyclicProgress.backlogCourseIds)
        : [];

      // A5: Look up semesters by semesterNumber (ordered by semesterNumber ASC, createdAt ASC)
      const semesters = await this.semesterRepository.find({
        where: { organizationId, programId },
        order: { semesterNumber: 'ASC', createdAt: 'ASC' },
      });

      const activeSemester =
        semesters.find((s) => Number(s.semesterNumber) === Number(activeSemesterNumber)) ||
        semesters[activeSemesterNumber - 1] ||
        semesters[0];

      if (activeSemester) {
        const mappings = await this.mappingRepository.find({
          where: { organizationId, programId, semesterId: activeSemester.id },
        });
        // S4: Only courses in the active semester are buyable/retakeable now
        const allowedCourseIds = new Set<string>(mappings.map((m) => m.courseId));

        const semLabel = activeSemester.name || `Semester ${activeSemesterNumber}`;
        for (const courseId of selectedCourseIds) {
          if (!allowedCourseIds.has(courseId)) {
            throw new BadRequestException(
              `ATA Accreditation Guard: As an ATA student in ${semLabel}, you can only enroll in courses scheduled for this active term.`,
            );
          }
        }
      }
    }

    // 2. Determine expiration and graduation date
    let expiresAt: Date | undefined = undefined;
    let expectedGraduationDate: Date | undefined = undefined;
    
    // We are no longer relying on course validity for programs. 
    // Programs have maxDurationYears.
    if (program.maxDurationYears && program.maxDurationYears > 0) {
      const gradDate = new Date();
      gradDate.setFullYear(gradDate.getFullYear() + program.maxDurationYears);
      gradDate.setDate(gradDate.getDate() - 1);
      expectedGraduationDate = gradDate;
    }

    // Region Cohort Rules Logic
    const currentDate = new Date();
    const currentMonth = currentDate.getMonth(); // 0-11
    const currentYear = currentDate.getFullYear();
    const currentDay = currentDate.getDate();

    let regionNameRaw = '';
    let regionNameStr = '';
    if (regionId) {
      try {
        const regionObj = await this.batchRepository.manager.query(`SELECT name FROM regions WHERE id = ?`, [regionId]);
        if (regionObj && regionObj.length > 0) {
          regionNameRaw = regionObj[0].name;
          regionNameStr = ` - ${regionNameRaw}`;
        }
      } catch (err) {}
    }

    let autoBatchId: string | undefined = undefined;

    const regionConfigs = regionId
      ? await this.batchRepository.manager.query(
          `SELECT * FROM region_configs WHERE programId = ? AND (regionId = ? OR regionName = ?) LIMIT 1`,
          [programId, regionId, regionNameRaw]
        )
      : await this.batchRepository.manager.query(
          `SELECT * FROM region_configs WHERE programId = ? AND regionName = ? LIMIT 1`,
          [programId, regionNameRaw]
        );

    const config = regionConfigs.length > 0 ? regionConfigs[0] : null;

    // A14: Only ATA students use region_configs.customDurationYears; NON-ATA uses program.maxDurationYears
    const isAtaStudent = student?.ataStatus === 'ATA';
    if (isAtaStudent && config && config.customDurationYears) {
      const gradDate = new Date();
      gradDate.setFullYear(gradDate.getFullYear() + config.customDurationYears);
      gradDate.setDate(gradDate.getDate() - 1);
      expectedGraduationDate = gradDate;
    }

    if (!config || !config.hasFixedBatches) {
      // Rolling Admissions: No batch generated.
      autoBatchId = undefined;
    } else {
      // Fixed Batches: Use the configured batchDateRanges
      const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
      let batchRanges = [];
      try {
        if (typeof config.batchDateRanges === 'string') {
           batchRanges = JSON.parse(config.batchDateRanges);
        } else {
           batchRanges = config.batchDateRanges || [];
        }
      } catch(e) {}

      let targetRange = null;

      for (const range of batchRanges) {
        const startMonthIdx = monthNames.indexOf(range.startMonth);
        const endMonthIdx = monthNames.indexOf(range.endMonth);
        const startDateInt = parseInt(range.startDate || '1');
        const endDateInt = parseInt(range.endDate || '31');
        
        let fallsIn = false;
        let batchStartYear = currentYear;

        if (startMonthIdx <= endMonthIdx) {
           if (currentMonth > startMonthIdx && currentMonth < endMonthIdx) {
              fallsIn = true;
           } else if (currentMonth === startMonthIdx && currentMonth === endMonthIdx) {
              if (currentDay >= startDateInt && currentDay <= endDateInt) fallsIn = true;
           } else if (currentMonth === startMonthIdx) {
              if (currentDay >= startDateInt) fallsIn = true;
           } else if (currentMonth === endMonthIdx) {
              if (currentDay <= endDateInt) fallsIn = true;
           }
        } else {
           // A4: Cross-year range (e.g. December to March)
           if (currentMonth > startMonthIdx || currentMonth < endMonthIdx) {
              fallsIn = true;
           } else if (currentMonth === startMonthIdx) {
              if (currentDay >= startDateInt) fallsIn = true;
           } else if (currentMonth === endMonthIdx) {
              if (currentDay <= endDateInt) fallsIn = true;
           }
           if (fallsIn && currentMonth <= endMonthIdx) {
              batchStartYear = currentYear - 1;
           }
        }
        
        if (fallsIn) {
          targetRange = { ...range, startMonthIdx, endMonthIdx, startDateInt, endDateInt, batchStartYear };
          break;
        }
      }

      if (!targetRange && batchRanges.length > 0) {
        const r = batchRanges[0];
        const sIdx = monthNames.indexOf(r.startMonth);
        const eIdx = monthNames.indexOf(r.endMonth);
        const bYear = sIdx > eIdx && currentMonth <= eIdx ? currentYear - 1 : currentYear;
        targetRange = { ...r, startMonthIdx: sIdx, endMonthIdx: eIdx, startDateInt: parseInt(r.startDate || '1'), endDateInt: parseInt(r.endDate || '31'), batchStartYear: bYear };
      }

      if (targetRange) {
        const startShort = targetRange.startMonth.substring(0,3);
        const endShort = targetRange.endMonth.substring(0,3);
        const progTag = program?.name ? ` (${program.name})` : '';
        const bYear = targetRange.batchStartYear || currentYear;
        const batchName = `${startShort}-${endShort} ${bYear}${regionNameStr}${progTag}`;
        
        let activeBatch = await this.batchRepository.findOne({
          where: { organizationId, programId, name: batchName }
        });
        
        if (!activeBatch) {
          const startDateObj = new Date(bYear, targetRange.startMonthIdx, targetRange.startDateInt);
          
          let durationYears = program.maxDurationYears || 0;
          if (isAtaStudent && config && config.customDurationYears) {
             durationYears = config.customDurationYears;
          }
          
          const batchEndDateObj = new Date(startDateObj);
          batchEndDateObj.setFullYear(batchEndDateObj.getFullYear() + durationYears);
          batchEndDateObj.setDate(batchEndDateObj.getDate() - 1);
          
          activeBatch = this.batchRepository.create({
            organizationId, programId, name: batchName,
            degreeName: program.name || 'Program',
            totalSemesters: 0, courseMappings: {},
            startDate: startDateObj, endDate: batchEndDateObj,
            status: 'ACTIVE', currentEnrolledCount: 0
          });
          await this.batchRepository.save(activeBatch);
        }
        autoBatchId = activeBatch.id;
        
        // Sync ATA student's graduation date directly with the batch's end date
        if (isAtaStudent && activeBatch.endDate) {
          expectedGraduationDate = activeBatch.endDate;
        }
      }
    }

    // S2: Reuse existing program enrollment (batchId & expectedGraduationDate) if already exists
    let existingProgramEnrollment = await this.enrollmentRepository.findOne({
      where: {
        organizationId,
        studentId,
        programId,
        courseId: IsNull(),
        status: In(['ACTIVE', 'COMPLETED']),
      },
      order: { createdAt: 'ASC' },
    });

    if (existingProgramEnrollment) {
      if (existingProgramEnrollment.batchId) {
        autoBatchId = existingProgramEnrollment.batchId;
      }
      if (existingProgramEnrollment.expectedGraduationDate) {
        expectedGraduationDate = existingProgramEnrollment.expectedGraduationDate;
      }
    }

    // S3 & S4 & P1: Skip courses the student already owns as paid/free ACTIVE or COMPLETED; allow re-checkout for PENDING Stripe checkouts
    const existingCourseEnrollments = await this.enrollmentRepository.find({
      where: {
        organizationId,
        studentId,
        courseId: In(selectedCourseIds),
      },
      order: { createdAt: 'ASC' },
    });
    const activeOwnedCourseIds = new Set(
      existingCourseEnrollments
        .filter((e) => (e.status === 'ACTIVE' || e.status === 'COMPLETED') && e.paymentStatus !== 'PENDING')
        .map((e) => String(e.courseId)),
    );
    const pendingAbandonedEnrollIds = existingCourseEnrollments
      .filter((e) => e.paymentStatus === 'PENDING')
      .map((e) => e.id);
    const pendingAbandonedPaymentIds = existingCourseEnrollments
      .filter((e) => e.paymentStatus === 'PENDING' && e.paymentId)
      .map((e) => e.paymentId as string);
    const inactivePriorEnrollmentMap = new Map<string, Enrollment>();
    for (const e of existingCourseEnrollments) {
      if (e.courseId && e.status !== 'ACTIVE' && e.status !== 'COMPLETED') {
        inactivePriorEnrollmentMap.set(String(e.courseId), e);
      }
    }
    const coursesToEnrollIds = selectedCourseIds.filter(
      (cId) => !activeOwnedCourseIds.has(String(cId)),
    );

    let enrollmentsCount = 0;
    let totalAmountPaid = 0;

    // P1: Load organization paymentConfig (STRIPE vs DUMMY)
    const orgRows = await this.enrollmentRepository.manager.query(
      `SELECT paymentConfig FROM organizations WHERE id = ? LIMIT 1`,
      [organizationId],
    );
    let paymentConfig = orgRows?.[0]?.paymentConfig;
    if (typeof paymentConfig === 'string') {
      try { paymentConfig = JSON.parse(paymentConfig); } catch { paymentConfig = {}; }
    }
    paymentConfig = paymentConfig || {};
    const useStripe = paymentConfig.provider === 'STRIPE';
    if (!useStripe && process.env.NODE_ENV === 'production' && !paymentConfig.isTestOrganization) {
      throw new BadRequestException(
        'Dummy payments are disabled in production unless this organization is marked as a test organization.',
      );
    }

    const pendingStripePayments: { paymentId: string; name: string; amountMajor: number; currency: string }[] = [];

    // S3: Save program enrollment (only on first purchase), all payments, and all course enrollments in one transaction
    await this.enrollmentRepository.manager.transaction(async (tx) => {
      const enrollRepo = tx.getRepository(Enrollment);
      const payRepo = tx.getRepository(Payment);
      const crsRepo = tx.getRepository(Course);
      const cyclicRepo = tx.getRepository(StudentCyclicProgress);

      if (pendingAbandonedPaymentIds.length > 0) {
        await payRepo.update(
          { id: In(pendingAbandonedPaymentIds), status: 'PENDING' },
          { status: 'FAILED' },
        );
      }
      if (pendingAbandonedEnrollIds.length > 0) {
        await enrollRepo.delete({ id: In(pendingAbandonedEnrollIds) });
      }

      if (!existingProgramEnrollment) {
        const programEnrollment = enrollRepo.create({
          organizationId,
          studentId,
          courseId: undefined,
          programId,
          batchId: autoBatchId,
          semesterId: undefined,
          paymentStatus: 'NOT_APPLICABLE',
          source: 'SELF_ENROLL',
          paymentModel: 'PAY_PER_COURSE',
          expectedGraduationDate,
          paymentId: undefined,
          expiresAt,
        });
        await enrollRepo.save(programEnrollment);
        enrollmentsCount++;
      }

      for (const courseId of coursesToEnrollIds) {
        const c = courses.find((item) => item.id === courseId);
        if (!c) continue;

        // S4: If student already purchased this subject previously (e.g. backlog retake), reactivate at no charge
        const priorInactive = inactivePriorEnrollmentMap.get(String(c.id));
        if (priorInactive || ataBacklogIds.includes(String(c.id))) {
          if (priorInactive) {
            priorInactive.status = 'ACTIVE';
            priorInactive.batchId = autoBatchId || priorInactive.batchId;
            await enrollRepo.save(priorInactive);
            enrollmentsCount++;
            continue;
          }
        }

        let amount = 0;
        let currency = 'USD';
        let isPaid = false;

        // 1. Check regional price
        if (regionId && c.regionalPrices) {
          let parsedPrices = c.regionalPrices;
          if (typeof parsedPrices === 'string') {
            try { parsedPrices = JSON.parse(parsedPrices); } catch (e) {}
          }
          if (Array.isArray(parsedPrices)) {
            const rp = parsedPrices.find(
              (p: any) =>
                p.regionId === regionId ||
                (p.regionId && p.regionId._id === regionId) ||
                (p.regionId && p.regionId.id === regionId),
            );
            if (rp && rp.price !== undefined && rp.price !== null) {
              amount = parseFloat(rp.price) || 0;
              currency = rp.currency || 'USD';
              isPaid = true;
            }
          }
        }

        // 2. Fallback to base price
        if (!isPaid) {
          const pricing = c.pricing;
          if (pricing?.isPaid) {
            isPaid = true;
            amount = parseFloat(pricing.amount) || 0;
          } else if ((c as any).price) {
            isPaid = true;
            amount = parseFloat((c as any).price) || 0;
          }
        }

        let paymentRecord = null;
        if (isPaid && amount > 0) {
          if (useStripe) {
            const payment = payRepo.create({
              organizationId,
              studentId,
              courseId: c.id,
              programId,
              amount,
              currency,
              dummyPaymentId: undefined,
              status: 'PENDING',
              isPaid: false,
              createdBy: studentId,
            });
            paymentRecord = await payRepo.save(payment);
            pendingStripePayments.push({
              paymentId: paymentRecord.id,
              name: c.title || 'Course Enrollment',
              amountMajor: amount,
              currency,
            });
          } else {
            const dummyPaymentId = `DUMMY-${uuidv4()}`;
            const payment = payRepo.create({
              organizationId,
              studentId,
              courseId: c.id,
              programId,
              amount,
              currency,
              dummyPaymentId,
              status: 'COMPLETED',
              isPaid: true,
              paidAt: new Date(),
              createdBy: studentId,
            });
            paymentRecord = await payRepo.save(payment);
          }
          totalAmountPaid += amount;
        }

        const courseEnrollment = enrollRepo.create({
          organizationId,
          studentId,
          courseId: c.id,
          programId,
          batchId: autoBatchId,
          semesterId: c.semesterId || undefined,
          paymentStatus: (isPaid && amount > 0) ? (useStripe ? 'PENDING' : 'PAID') : 'NOT_APPLICABLE',
          source: 'SELF_ENROLL',
          paymentModel: 'PAY_PER_COURSE',
          expectedGraduationDate: undefined,
          paymentId: paymentRecord ? paymentRecord.id : undefined,
          expiresAt: undefined,
        });
        await enrollRepo.save(courseEnrollment);

        await crsRepo.update(
          { id: c.id, organizationId },
          { enrolledCount: (c.enrolledCount || 0) + 1 },
        );

        enrollmentsCount++;
      }

      // 4b. Ensure student cyclic progress is initialized for this student and program
      try {
        let cyclicRecord = await cyclicRepo.findOne({
          where: { organizationId, studentId, programId },
        });
        if (!cyclicRecord) {
          cyclicRecord = cyclicRepo.create({
            organizationId,
            studentId,
            programId,
            batchId: autoBatchId,
            currentCycleRound: 1,
            currentSemesterNumber: 1,
            passedCourseIds: JSON.stringify([]),
            backlogCourseIds: JSON.stringify([]),
            status: 'IN_PROGRESS',
          });
          await cyclicRepo.save(cyclicRecord);
        }
      } catch (e) {}
    });

    // P1: If Stripe is enabled and there are paid items, create Stripe Checkout session
    if (useStripe && pendingStripePayments.length > 0) {
      const secretKey = decryptSecret(paymentConfig.stripeSecretKeyEncrypted);
      if (!secretKey) {
        throw new BadRequestException('Stripe is enabled for this organization, but the Stripe secret key is not configured.');
      }
      const frontendBase = process.env.FRONTEND_URL || 'http://localhost:5175';
      const session = await createStripeCheckoutSession({
        secretKey,
        lineItems: pendingStripePayments.map((p) => ({
          name: p.name,
          amountMajor: p.amountMajor,
          currency: p.currency,
        })),
        successUrl: `${frontendBase}/student/programs/${programId}?payment=success`,
        cancelUrl: `${frontendBase}/student/programs/${programId}?payment=cancelled`,
        customerEmail: student?.email,
        metadata: {
          organizationId,
          studentId,
          programId,
          paymentIds: pendingStripePayments.map((p) => p.paymentId).join(','),
        },
      });

      await this.paymentRepository.update(
        { id: In(pendingStripePayments.map((p) => p.paymentId)) },
        { stripeSessionId: session.id },
      );

      return {
        success: true,
        requiresCheckout: true,
        checkoutUrl: session.url,
        sessionId: session.id,
        amount: totalAmountPaid,
        enrollmentsCount,
      };
    }

    // A11: Activity log for course enrollment & dummy payment
    const enrolledTitles = coursesToEnrollIds
      .map((cid) => courses.find((c) => c.id === cid)?.title)
      .filter(Boolean);
    if (enrolledTitles.length > 0) {
      await logStudentActivity(
        this.enrollmentRepository.manager,
        organizationId,
        studentId,
        'ENROLLMENT',
        `Enrolled in ${enrolledTitles.join(', ')}`,
        { programId, courseIds: coursesToEnrollIds },
        studentId,
      );
    }
    if (totalAmountPaid > 0) {
      await logStudentActivity(
        this.enrollmentRepository.manager,
        organizationId,
        studentId,
        'PAYMENT',
        `Paid ${totalAmountPaid} for ${enrolledTitles.join(', ') || program.name || 'Program'}`,
        { programId, amount: totalAmountPaid, provider: 'DUMMY' },
        studentId,
      );
    }

    // 5. Notify student
    try {
      await this.notificationsService.createNotification(
        organizationId,
        studentId,
        'Enrolled in Program',
        `You have been successfully enrolled in ${program.name || 'the program'}!`,
        'ENROLLMENT',
        `/student/programs/${programId}`,
      );
    } catch (e) {}

    return {
      success: true,
      dummyPaymentId: null,
      amount: totalAmountPaid,
      enrollmentsCount,
    };
  }

  async adminEnrollStudent(
    adminId: string,
    organizationId: string,
    enrollmentData: any,
  ) {
    const course = await this.courseRepository.findOne({
      where: { id: enrollmentData.courseId, organizationId },
    });
    if (!course) {
      throw new NotFoundException('Course not found');
    }

    const existingEnrollment = await this.enrollmentRepository.findOne({
      where: {
        organizationId,
        studentId: enrollmentData.studentId,
        courseId: enrollmentData.courseId,
        status: 'ACTIVE',
      },
    });
    if (existingEnrollment) {
      throw new BadRequestException(
        'Student is already actively enrolled in this course',
      );
    }

    let expiresAt: Date | undefined = undefined;
    if (course.validityDays && course.validityDays > 0) {
      expiresAt = new Date(
        Date.now() + course.validityDays * 24 * 60 * 60 * 1000,
      );
    }

    const paymentStatus = enrollmentData.paymentStatus || 'NOT_APPLICABLE';
    const enrollment = this.enrollmentRepository.create({
      ...enrollmentData,
      organizationId,
      source: 'ADMIN_ENROLL',
      paymentStatus,
      createdBy: adminId,
      expiresAt,
    });
    const saved = await this.enrollmentRepository.save(enrollment as any);

    await this.courseRepository.update(
      { id: enrollmentData.courseId, organizationId },
      { enrolledCount: (course.enrolledCount || 0) + 1 },
    );

    try {
      await this.notificationsService.createNotification(
        organizationId,
        saved.studentId,
        'Enrolled by admin',
        `You have been enrolled in course ${saved.courseId} by admin`,
        'ENROLLMENT',
        `/courses/${saved.courseId}`,
      );
    } catch (e) {}

    return saved;
  }

  async getEnrollments(organizationId: string, queryDto: any) {
    const { page = 1, limit = 10, search, batchId, regionId } = queryDto;
    const skip = (page - 1) * limit;

    const queryBuilder = this.enrollmentRepository
      .createQueryBuilder('enrollment')
      .leftJoinAndSelect('enrollment.student', 'student')
      .leftJoinAndMapOne('student.region', Region, 'region', 'region.id = student.regionId')
      .leftJoinAndSelect('enrollment.batch', 'batch')
      .where('enrollment.organizationId = :organizationId', { organizationId });

    if (batchId) {
      queryBuilder.andWhere('enrollment.batchId = :batchId', { batchId });
    }

    if (regionId) {
      queryBuilder.andWhere('student.regionId = :regionId', { regionId });
    }

    if (search) {
      queryBuilder.andWhere(
        '(enrollment.paymentStatus LIKE :search OR enrollment.source LIKE :search OR student.fullName LIKE :search OR student.email LIKE :search)',
        { search: `%${search}%` },
      );
    }

    const [data, totalItems] = await queryBuilder
      .orderBy('enrollment.createdAt', 'DESC')
      .skip(skip)
      .take(limit)
      .getManyAndCount();

    if (data.length === 0) {
      return createPaginatedResponse(data, totalItems, page, limit);
    }

    const courseIds = [...new Set(data.map((e: any) => e.courseId).filter(Boolean))];
    const studentIds = [...new Set(data.map((e: any) => e.studentId).filter(Boolean))];
    const programIds = [...new Set(data.map((e: any) => e.programId).filter(Boolean))];

    const programs = programIds.length > 0 ? await this.programRepository.createQueryBuilder('program')
      .where('program.id IN (:...programIds)', { programIds })
      .andWhere('program.organizationId = :organizationId', { organizationId })
      .getMany() : [];

    const programsMap: Record<string, any> = {};
    programs.forEach(p => programsMap[p.id] = p);

    const lessonsQuery = this.lessonRepository
      .createQueryBuilder('lesson')
      .where('lesson.organizationId = :organizationId', { organizationId })
      .andWhere('lesson.isDeleted = :isDeleted', { isDeleted: false });

    if (courseIds.length > 0) {
      lessonsQuery.andWhere('lesson.courseId IN (:...courseIds)', {
        courseIds,
      });
    }
    const lessons = await lessonsQuery.getMany();

    const totalLessonsMap: Record<string, number> = {};
    for (const l of lessons) {
      totalLessonsMap[l.courseId] = (totalLessonsMap[l.courseId] || 0) + 1;
    }

    const progressesQuery = this.lessonProgressRepository
      .createQueryBuilder('progress')
      .where('progress.organizationId = :organizationId', { organizationId })
      .andWhere('progress.isCompleted = :isCompleted', { isCompleted: true });

    if (studentIds.length > 0) {
      progressesQuery.andWhere('progress.studentId IN (:...studentIds)', {
        studentIds,
      });
    }
    if (courseIds.length > 0) {
      progressesQuery.andWhere('progress.courseId IN (:...courseIds)', {
        courseIds,
      });
    }
    const progresses = await progressesQuery.getMany();

    const completedMap: Record<string, number> = {};
    for (const p of progresses) {
      const key = `${p.courseId}_${p.studentId}`;
      completedMap[key] = (completedMap[key] || 0) + 1;
    }

    const programEnrollments = data.filter((e: any) => e.programId && !e.courseId);
    const completedCoursesMap: Record<string, number> = {};
    if (programEnrollments.length > 0 && studentIds.length > 0) {
      const counts = await this.enrollmentRepository.createQueryBuilder('e')
        .select(['e.studentId AS studentId', 'e.programId AS programId'])
        .addSelect('COUNT(e.id)', 'count')
        .where('e.organizationId = :organizationId', { organizationId })
        .andWhere('e.courseId IS NOT NULL')
        .andWhere('e.status = :status', { status: 'COMPLETED' })
        .andWhere('e.studentId IN (:...studentIds)', { studentIds })
        .groupBy('e.studentId')
        .addGroupBy('e.programId')
        .getRawMany();
      
      counts.forEach(row => {
        completedCoursesMap[`${row.studentId}_${row.programId}`] = parseInt(row.count, 10);
      });
    }

    const enrichedData = data.map((e: any) => {
      const cId = e.courseId || '';
      const sId = e.studentId || '';
      const total = totalLessonsMap[cId] || 0;
      const completed = completedMap[`${cId}_${sId}`] || 0;
      
      let programProgress = undefined;
      if (e.programId && !e.courseId) {
         const compCourses = completedCoursesMap[`${sId}_${e.programId}`] || 0;
         const totSubjects = programsMap[e.programId]?.totalSubjects || 0;
         programProgress = totSubjects > 0 ? `${compCourses} / ${totSubjects}` : `${compCourses}`;
      }

      return {
        ...e,
        program: programsMap[e.programId] || null,
        programProgress,
        progressPercentage:
          total === 0 ? 0 : Math.round((completed / total) * 100),
      };
    });

    return createPaginatedResponse(enrichedData, totalItems, page, limit);
  }

  async updateEnrollmentStatus(
    enrollmentId: string,
    organizationId: string,
    status: string,
  ) {
    await this.enrollmentRepository.update(
      { id: enrollmentId, organizationId },
      { status },
    );
    const enrollment = await this.enrollmentRepository.findOne({
      where: { id: enrollmentId, organizationId },
    });
    if (!enrollment) throw new NotFoundException('Enrollment not found');

    try {
      await this.notificationsService.createNotification(
        organizationId,
        enrollment.studentId,
        'Enrollment status updated',
        `Your enrollment status for course ${enrollment.courseId} is now ${status}`,
        'ENROLLMENT',
        `/courses/${enrollment.courseId}`,
      );
    } catch (e) {}
    return enrollment;
  }

  async getCourseStudents(courseId: string, organizationId: string) {
    const enrollments = await this.enrollmentRepository
      .createQueryBuilder('enrollment')
      .leftJoin(User, 'student', 'student.id = enrollment.studentId')
      .where('enrollment.courseId = :courseId', { courseId })
      .andWhere('enrollment.organizationId = :organizationId', {
        organizationId,
      })
      .select([
        'enrollment.*',
        'student.id as student_id',
        'student.fullName as student_fullName',
        'student.email as student_email',
        'student.userType as student_userType',
        'student.status as student_status',
      ])
      .orderBy('enrollment.createdAt', 'DESC')
      .getRawMany();

    const mappedEnrollments = enrollments.map((e) => ({
      ...e,
      studentId: {
        _id: e.student_id,
        id: e.student_id,
        fullName: e.student_fullName,
        email: e.student_email,
        userType: e.student_userType,
        status: e.student_status,
      },
    }));

    const totalLessons = await this.lessonRepository.count({
      where: { courseId, organizationId, isDeleted: false },
    });

    if (totalLessons === 0) return mappedEnrollments;

    const progresses = await this.lessonProgressRepository.find({
      where: { courseId, organizationId, isCompleted: true },
    });

    const progressMap: Record<string, number> = {};
    for (const p of progresses) {
      const sId = p.studentId;
      progressMap[sId] = (progressMap[sId] || 0) + 1;
    }

    return mappedEnrollments.map((e) => {
      const studentId = e.studentId.id || '';
      const completed = progressMap[studentId] || 0;
      return {
        ...e,
        progressPercentage: Math.round((completed / totalLessons) * 100),
      };
    });
  }

  async getStudentEnrollments(studentId: string, organizationId: string) {
    const enrollments = await this.enrollmentRepository
      .createQueryBuilder('enrollment')
      .leftJoin(Course, 'course', 'course.id = enrollment.courseId')
      .where('enrollment.studentId = :studentId', { studentId })
      .andWhere('enrollment.organizationId = :organizationId', {
        organizationId,
      })
      .andWhere('enrollment.courseId IS NOT NULL')
      .select([
        'enrollment.*',
        'course.id as course_id',
        'course.title as course_title',
        'course.description as course_description',
        'course.status as course_status',
        'course.pricing as course_pricing',
        'course.thumbnailUrl as course_thumbnailUrl',
        'course.credits as course_credits',
      ])
      .orderBy('enrollment.createdAt', 'DESC')
      .getRawMany();

    const mappedEnrollments = enrollments.map((e) => ({
      ...e,
      thumbnailUrl: e.course_thumbnailUrl,
      thumbnail: e.course_thumbnailUrl,
      courseId: {
        _id: e.course_id,
        id: e.course_id,
        title: e.course_title,
        description: e.course_description,
        status: e.course_status,
        pricing: e.course_pricing,
        thumbnailUrl: e.course_thumbnailUrl,
        thumbnail: e.course_thumbnailUrl,
        credits: e.course_credits,
      },
      course: {
        _id: e.course_id,
        id: e.course_id,
        title: e.course_title,
        description: e.course_description,
        status: e.course_status,
        pricing: e.course_pricing,
        thumbnailUrl: e.course_thumbnailUrl,
        thumbnail: e.course_thumbnailUrl,
        credits: e.course_credits,
      },
    }));

    if (mappedEnrollments.length === 0) return mappedEnrollments;

    const courseIds = mappedEnrollments.map((e) => e.courseId.id);

    const lessonsQuery = this.lessonRepository
      .createQueryBuilder('lesson')
      .where('lesson.organizationId = :organizationId', { organizationId })
      .andWhere('lesson.isDeleted = :isDeleted', { isDeleted: false });

    if (courseIds.length > 0) {
      lessonsQuery.andWhere('lesson.courseId IN (:...courseIds)', {
        courseIds,
      });
    }
    const lessons = await lessonsQuery.getMany();

    const totalLessonsMap: Record<string, number> = {};
    for (const l of lessons) {
      totalLessonsMap[l.courseId] = (totalLessonsMap[l.courseId] || 0) + 1;
    }

    const progressesQuery = this.lessonProgressRepository
      .createQueryBuilder('progress')
      .where('progress.organizationId = :organizationId', { organizationId })
      .andWhere('progress.studentId = :studentId', { studentId })
      .andWhere('progress.isCompleted = :isCompleted', { isCompleted: true });

    if (courseIds.length > 0) {
      progressesQuery.andWhere('progress.courseId IN (:...courseIds)', {
        courseIds,
      });
    }
    const progresses = await progressesQuery.getMany();

    const completedMap: Record<string, number> = {};
    for (const p of progresses) {
      completedMap[p.courseId] = (completedMap[p.courseId] || 0) + 1;
    }

    const programIds = [...new Set(mappedEnrollments.map(e => e.programId).filter(Boolean))];
    const batchIds = [...new Set(mappedEnrollments.map(e => e.batchId).filter(Boolean))];
    const semesterIds = [...new Set(mappedEnrollments.map(e => e.semesterId).filter(Boolean))];

    const programs = programIds.length > 0 ? await this.programRepository.createQueryBuilder('program').where('program.id IN (:...programIds)', { programIds }).andWhere('program.organizationId = :organizationId', { organizationId }).getMany() : [];
    const batches = batchIds.length > 0 ? await this.batchRepository.createQueryBuilder('batch').where('batch.id IN (:...batchIds)', { batchIds }).andWhere('batch.organizationId = :organizationId', { organizationId }).getMany() : [];
    const semesters = semesterIds.length > 0 ? await this.semesterRepository.createQueryBuilder('semester').where('semester.id IN (:...semesterIds)', { semesterIds }).andWhere('semester.organizationId = :organizationId', { organizationId }).getMany() : [];

    return mappedEnrollments.map((e) => {
      const cId = e.courseId.id || '';
      const total = totalLessonsMap[cId] || 0;
      const completed = completedMap[cId] || 0;
      return {
        ...e,
        program: programs.find(p => p.id === e.programId) || null,
        batch: batches.find(b => b.id === e.batchId) || null,
        semester: semesters.find(s => s.id === e.semesterId) || null,
        progressPercentage:
          total === 0 ? 0 : Math.round((completed / total) * 100),
      };
    });
  }

  async getStudentPrograms(studentId: string, organizationId: string) {
    const enrollments = await this.enrollmentRepository
      .createQueryBuilder('enrollment')
      .leftJoin(Program, 'program', 'program.id = enrollment.programId')
      .where('enrollment.studentId = :studentId', { studentId })
      .andWhere('enrollment.organizationId = :organizationId', { organizationId })
      .andWhere('enrollment.courseId IS NULL')
      .select([
        'enrollment.*',
        'program.id as program_id',
        'program.name as program_name',
        'program.description as program_description',
        'program.totalSubjects as program_totalSubjects',
        'program.maxDurationYears as program_maxDurationYears',
        'program.degreeTitle as program_degreeTitle',
      ])
      .orderBy('enrollment.createdAt', 'DESC')
      .getRawMany();

    const mappedEnrollments = enrollments.map((e) => ({
      ...e,
      program: {
        id: e.program_id,
        name: e.program_name,
        description: e.program_description,
        totalSubjects: e.program_totalSubjects,
        maxDurationYears: e.program_maxDurationYears,
        degreeTitle: e.program_degreeTitle,
      },
    }));

    // Find completed courses for these programs
    const programIds = mappedEnrollments.map(e => e.programId).filter(Boolean);
    if (programIds.length === 0) return mappedEnrollments;

    // We count how many course enrollments have status = 'COMPLETED' for this student/program
    const completedCourses = await this.enrollmentRepository
      .createQueryBuilder('enrollment')
      .where('enrollment.studentId = :studentId', { studentId })
      .andWhere('enrollment.organizationId = :organizationId', { organizationId })
      .andWhere('enrollment.courseId IS NOT NULL')
      .andWhere('enrollment.programId IN (:...programIds)', { programIds })
      .andWhere('enrollment.status = :status', { status: 'COMPLETED' })
      .select('enrollment.programId', 'programId')
      .addSelect('COUNT(*)', 'count')
      .groupBy('enrollment.programId')
      .getRawMany();

    const completedMap: Record<string, number> = {};
    for (const row of completedCourses) {
      completedMap[row.programId] = parseInt(row.count, 10);
    }

    return mappedEnrollments.map((e) => {
      const completed = completedMap[e.programId] || 0;
      const total = e.program.totalSubjects || 0;
      return {
        ...e,
        completedCourses: completed,
        progressPercentage: total === 0 ? 0 : Math.round((completed / total) * 100),
      };
    });
  }

  async verifyActiveEnrollment(
    organizationId: string,
    studentId: string,
    courseId: string,
  ) {
    const enrollment = await this.enrollmentRepository.findOne({
      where: {
        organizationId,
        studentId,
        courseId,
        status: In(['ACTIVE', 'COMPLETED']),
      },
    });
    if (!enrollment) {
      throw new BadRequestException(
        'Active enrollment is required to access this course',
      );
    }

    if (enrollment.paymentStatus === 'PENDING') {
      throw new BadRequestException(
        'Payment is still pending for this course. Please complete checkout to unlock access.',
      );
    }

    if (enrollment.expiresAt && new Date() > enrollment.expiresAt) {
      await this.enrollmentRepository.update(
        { id: enrollment.id },
        { status: 'EXPIRED' },
      );
      throw new BadRequestException('Your access to this course has expired');
    }

    return enrollment;
  }

  private async determineBatchForRegion(organizationId: string, programId: string, regionId: string) {
    // 1. Fetch Region Config for this program/region (M2: match by regionId first, fallback to regionName)
    const config = await this.regionConfigRepository.findOne({
      where: [
        { organizationId, programId, regionId },
        { organizationId, programId, regionName: regionId },
      ],
    });

    // If no config or rolling admissions (no fixed batches), return null batch
    if (!config || !config.hasFixedBatches) {
      return null;
    }

    // 2. Determine current date and find matching date range
    const currentMonth = new Date().toLocaleString('default', { month: 'long' });
    const currentYear = new Date().getFullYear();
    
    // Check if there is an active RegionCohort for this config and year (Simplified lookup)
    let activeCohort = await this.regionCohortRepository.findOne({
      where: { organizationId, regionConfigId: config.id } // Ideally filter by active date range
    });

    // 3. Dynamic Batch Creation (First Person Rule)
    if (!activeCohort) {
      const cohortName = `${currentMonth} ${currentYear} Batch`;
      const newCohort = this.regionCohortRepository.create({
        organizationId,
        name: cohortName,
        regionConfigId: config.id,
        startDate: new Date(),
        // Deadline calculation would go here based on config.customDurationYears or program default
      });
      activeCohort = await this.regionCohortRepository.save(newCohort);
    }

    return activeCohort.id;
  }

  /**
   * Returns courses available for student to buy/learn for a program.
   * For ATA programs, strictly filters to the student's active semester courses (+ backlog courses if cycle re-opened).
   */
  async getMyProgramCourses(
    studentId: string,
    organizationId: string,
    programId: string,
    regionId?: string,
  ) {
    const program = await this.programRepository.findOne({
      where: { id: programId, organizationId },
    });
    if (!program) {
      throw new NotFoundException('Program not found');
    }

    // D1: Thesis-based programs (e.g. D.Min) do not buy semester courses
    if ((program as any).programType === 'THESIS_BASED') {
      throw new ForbiddenException(
        'Thesis-based programs do not use semester course enrollment. Please submit your theses under My Theses.',
      );
    }

    // Check student's cyclic progress
    let cyclicProgress = await this.cyclicProgressRepository.findOne({
      where: { organizationId, studentId, programId },
    });

    const activeSemesterNumber = cyclicProgress?.currentSemesterNumber || 1;
    const currentCycleRound = cyclicProgress?.currentCycleRound || 1;
    const passedIds: string[] = cyclicProgress?.passedCourseIds ? JSON.parse(cyclicProgress.passedCourseIds) : [];
    const backlogIds: string[] = cyclicProgress?.backlogCourseIds ? JSON.parse(cyclicProgress.backlogCourseIds) : [];

    // A5: Fetch all semesters for this program ordered by semesterNumber
    const semesters = await this.semesterRepository.find({
      where: { organizationId, programId },
      order: { semesterNumber: 'ASC', createdAt: 'ASC' },
    });

    // Identify the active semester object by semesterNumber
    const activeSemester =
      semesters.find((s) => Number(s.semesterNumber) === Number(activeSemesterNumber)) ||
      semesters[activeSemesterNumber - 1] ||
      semesters[0] ||
      null;

    // Get mappings for all semesters
    const allMappings = await this.mappingRepository.find({
      where: { organizationId, programId },
    });

    // S4: Active semester course IDs (both new and backlog subjects in this semester are open now)
    const activeSemesterCourseIds = activeSemester
      ? allMappings.filter((m) => m.semesterId === activeSemester.id).map((m) => m.courseId)
      : [];

    const allowedCourseIds = new Set<string>([...activeSemesterCourseIds]);
    const semNumberByCourseId = new Map<string, number>();
    for (const m of allMappings) {
      const semObj = semesters.find((s) => s.id === m.semesterId);
      if (semObj?.semesterNumber) {
        semNumberByCourseId.set(String(m.courseId), Number(semObj.semesterNumber));
      }
    }

    // Fetch courses
    const allProgramCourseIds = Array.from(new Set(allMappings.map((m) => m.courseId)));
    const allCourses = allProgramCourseIds.length > 0
      ? await this.courseRepository.find({
          where: { organizationId, id: In(allProgramCourseIds), status: 'PUBLISHED' },
        })
      : [];

    // Check existing course-level active enrollments
    const existingEnrollments = await this.enrollmentRepository.find({
      where: { organizationId, studentId, status: 'ACTIVE' },
    });
    const enrolledCourseIds = new Set(existingEnrollments.map((e) => e.courseId).filter(Boolean));

    const enrichedCourses = allCourses.map((course) => {
      const isAllowedInActiveSem = allowedCourseIds.has(course.id);
      const isPassed = passedIds.includes(course.id);
      const isBacklog = backlogIds.includes(course.id);
      const isEnrolled = enrolledCourseIds.has(course.id);

      // Resolve regional price (S6: unified default currency USD)
      let effectivePrice = 0;
      let currency = 'USD';
      if (regionId && course.regionalPrices) {
        try {
          let rpList = typeof course.regionalPrices === 'string' ? JSON.parse(course.regionalPrices) : course.regionalPrices;
          const matched = rpList.find((p: any) => p.regionId === regionId || p.regionId?.id === regionId || p.regionId?._id === regionId);
          if (matched) {
            effectivePrice = parseFloat(matched.price || matched.amount) || 0;
            currency = matched.currency || 'USD';
          }
        } catch (e) {}
      }
      if (!effectivePrice) {
        effectivePrice = parseFloat((course as any).price) || (course.pricing?.amount ? parseFloat(course.pricing.amount) : 0);
        currency = course.pricing?.currency || 'USD';
      }


      const courseSemNum = semNumberByCourseId.get(String(course.id)) || activeSemesterNumber;
      const isPastSemester = courseSemNum < activeSemesterNumber;

      return {
        id: course.id,
        title: course.title,
        description: course.description,
        thumbnailUrl: course.thumbnailUrl,
        credits: course.credits || 3,
        price: effectivePrice,
        currency,
        isAllowedInActiveSem,
        isEnrolled,
        isPassed,
        isBacklog,
        status: isPassed
          ? 'PASSED'
          : isEnrolled
          ? 'ENROLLED'
          : isAllowedInActiveSem
          ? (isBacklog ? 'BACKLOG_AVAILABLE' : 'AVAILABLE_TO_BUY')
          : isPastSemester
          ? 'CLOSED'
          : 'LOCKED_FUTURE_SEMESTER',
        lockReason: !isAllowedInActiveSem && !isPassed && !isEnrolled
          ? (isPastSemester ? 'Closed' : 'Upcoming semester')
          : null,
      };
    });

    return {
      program: {
        id: program.id,
        name: program.name,
        totalSemesters: program.totalSemesters,
        totalSubjects: program.totalSubjects,
      },
      activeSemester: activeSemester
        ? {
            id: activeSemester.id,
            name: activeSemester.name,
            term: activeSemester.term,
            semesterNumber: activeSemesterNumber,
          }
        : null,
      currentCycleRound,
      isAtaTrack: true,
      activeSemesterCourses: enrichedCourses.filter((c) => c.isAllowedInActiveSem),
      allCourses: enrichedCourses,
    };
  }
}

