import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In, Not, IsNull } from 'typeorm';
import { InjectQueue } from '@nestjs/bull';
import type { Queue } from 'bull';
import { Exam } from './entities/exam.entity';
import { Question } from './entities/question.entity';
import { Attempt } from './entities/attempt.entity';
import { AssessmentResult } from '../results/entities/assessmentResult.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { CoursesService } from '../courses/courses.service';
import { Course } from '../courses/entities/course.entity';
import { VideoQuiz } from '../content/entities/video-quiz.entity';
import { VideoQuizAnswer } from '../content/entities/video-quiz-answer.entity';
import { User } from '../users/entities/user.entity';
import { Enrollment } from '../enrollment/entities/enrollment.entity';
import { assertFacultyCanGradeCourse } from '../../common/utils/faculty-auth.util';
import { assertAtaDeadlineNotExpired } from '../../common/utils/ata-deadline.util';
import { logStudentActivity } from '../../common/utils/activity-log.util';
import { v4 as uuidv4 } from 'uuid';

@Injectable()
export class ExamsService {
  constructor(
    @InjectRepository(Exam) private examRepository: Repository<Exam>,
    @InjectRepository(Question)
    private questionRepository: Repository<Question>,
    @InjectRepository(Attempt) private attemptRepository: Repository<Attempt>,
    @InjectRepository(AssessmentResult)
    private resultRepository: Repository<AssessmentResult>,
    @InjectRepository(Enrollment) private enrollmentRepository: Repository<Enrollment>,
    @InjectRepository(User) private userRepository: Repository<User>,
    @InjectRepository(Course) private courseRepository: Repository<Course>,
    @InjectRepository(VideoQuiz) private videoQuizRepository: Repository<VideoQuiz>,
    @InjectRepository(VideoQuizAnswer) private videoQuizAnswerRepository: Repository<VideoQuizAnswer>,
    @InjectQueue('exams') private examsQueue: Queue,
    private notificationsService: NotificationsService,
    private coursesService: CoursesService,
  ) {}

  async createExam(
    organizationId: string,
    courseId: string,
    createdBy: string,
    examData: any,
  ) {
    const exam = this.examRepository.create({
      ...examData,
      organizationId,
      courseId,
      createdBy,
    });
    return this.examRepository.save(exam);
  }

  async getExams(organizationId: string, courseId: string) {
    return this.examRepository.find({
      where: { organizationId, courseId, isDeleted: false },
    });
  }

  async getExamById(organizationId: string, examId: string) {
    const exam = await this.examRepository.findOne({
      where: { id: examId, organizationId, isDeleted: false },
    });
    if (!exam) throw new NotFoundException('Exam not found');
    return exam;
  }

  async publishExam(organizationId: string, examId: string) {
    const exam = await this.examRepository.findOne({
      where: { id: examId, organizationId },
    });
    if (!exam) throw new NotFoundException('Exam not found');

    const questions = await this.questionRepository.find({
      where: { examId, organizationId, isDeleted: false },
    });

    const totalQuestionMarks = questions.reduce((sum, q) => sum + (Number(q.marks) || 0), 0);

    if (totalQuestionMarks !== exam.totalMarks) {
      throw new BadRequestException(
        `Cannot publish exam. The sum of question marks (${totalQuestionMarks}) must exactly match the exam's total marks (${exam.totalMarks}).`
      );
    }

    const course = await this.coursesService.getCourseById(exam.courseId, organizationId);
    const newStatus = course?.status === 'PUBLISHED' ? 'IN_REVIEW' : 'PUBLISHED';

    await this.examRepository.update(
      { id: examId, organizationId },
      { status: newStatus },
    );

    exam.status = newStatus;
    return exam;
  }

  async approveExam(organizationId: string, examId: string) {
    await this.examRepository.update(
      { id: examId, organizationId },
      { status: 'PUBLISHED' },
    );
    const exam = await this.examRepository.findOne({ where: { id: examId, organizationId }});
    return exam;
  }

  async rejectExam(organizationId: string, examId: string, reason: string) {
    await this.examRepository.update(
      { id: examId, organizationId },
      { status: 'DRAFT', reviewNotes: reason },
    );
    const exam = await this.examRepository.findOne({ where: { id: examId, organizationId }});
    return exam;
  }

  async addQuestion(organizationId: string, examId: string, questionData: any) {
    const exam = await this.examRepository.findOne({ where: { id: examId, organizationId }});
    if (exam && exam.status === 'PUBLISHED') {
      throw new BadRequestException('Cannot add questions to a published exam');
    }

    const question = this.questionRepository.create({
      ...questionData,
      organizationId,
      examId,
    });
    return this.questionRepository.save(question);
  }

  async saveAnswer(
    organizationId: string,
    studentId: string,
    examId: string,
    answer: any,
  ) {
    await assertAtaDeadlineNotExpired(this.examRepository.manager, organizationId, studentId);
    const attempt = await this.attemptRepository.findOne({
      where: { examId, studentId, organizationId, status: 'IN_PROGRESS' },
    });
    if (!attempt) throw new NotFoundException('Attempt not found');
    if (attempt.status !== 'IN_PROGRESS')
      throw new BadRequestException('Attempt is not in progress');

    let answers: any[] = attempt.answers || [];
    if (typeof answers === 'string') {
      try {
        answers = JSON.parse(answers);
      } catch (e) {
        answers = [];
      }
    }

    const existingIndex = answers.findIndex(
      (a) => String(a.questionId) === String(answer.questionId),
    );
    if (existingIndex >= 0) {
      answers[existingIndex] = {
        ...answers[existingIndex],
        ...answer,
      };
    } else {
      answers.push(answer);
    }

    attempt.answers = answers;
    await this.attemptRepository.save(attempt);

    return { message: 'Answer saved successfully', attemptId: attempt.id };
  }

  async getQuestions(organizationId: string, examId: string, role?: string) {
    const questions = await this.questionRepository.find({
      where: { organizationId, examId, isDeleted: false },
      order: { orderIndex: 'ASC' },
    });

    if (role === 'STUDENT') {
      return questions.map((q) => {
        const mapped = { ...q };
        if (mapped.options) {
          let opts = mapped.options;
          if (typeof opts === 'string') opts = JSON.parse(opts);
          mapped.options = opts.map((o) => ({ text: o.text, id: o.id }));
        }
        delete (mapped as any).correctAnswer;
        return mapped;
      });
    }
    return questions;
  }

  async updateQuestion(
    organizationId: string,
    examId: string,
    questionId: string,
    updateData: any,
  ) {
    const exam = await this.examRepository.findOne({ where: { id: examId, organizationId }});
    if (exam && exam.status === 'PUBLISHED') {
      delete updateData.marks;
    }

    await this.questionRepository.update(
      { id: questionId, examId, organizationId, isDeleted: false },
      updateData,
    );
    const question = await this.questionRepository.findOne({
      where: { id: questionId, examId, organizationId, isDeleted: false },
    });
    if (!question) throw new NotFoundException('Question not found');
    return question;
  }

  async deleteQuestion(
    organizationId: string,
    examId: string,
    questionId: string,
  ) {
    const exam = await this.examRepository.findOne({ where: { id: examId, organizationId }});
    if (exam && exam.status === 'PUBLISHED') {
      throw new BadRequestException('Cannot delete questions from a published exam');
    }

    await this.questionRepository.update(
      { id: questionId, examId, organizationId },
      { isDeleted: true },
    );
    const question = await this.questionRepository.findOne({
      where: { id: questionId, examId, organizationId, isDeleted: true },
    });
    if (!question) throw new NotFoundException('Question not found');
    return { message: 'Question deleted successfully' };
  }

  async startAttempt(
    organizationId: string,
    studentId: string,
    examId: string,
  ) {
    await assertAtaDeadlineNotExpired(this.examRepository.manager, organizationId, studentId);
    const exam = await this.getExamById(organizationId, examId);
    if (exam.status !== 'PUBLISHED')
      throw new BadRequestException('Exam is not published');

    // D1: Thesis-based programs (e.g. D.Min) do not allow course exams
    try {
      const crsProgRows = await this.examRepository.manager.query(
        `SELECT p.programType FROM courses c
         INNER JOIN programs p ON p.id = c.programId
         WHERE c.id = ? AND c.organizationId = ? LIMIT 1`,
        [exam.courseId, organizationId],
      );
      if (crsProgRows?.[0]?.programType === 'THESIS_BASED') {
        throw new ForbiddenException('Thesis-based programs do not use course exams.');
      }
    } catch (e) {
      if (e instanceof ForbiddenException) throw e;
    }

    const existingInProgress = await this.attemptRepository.findOne({
      where: { examId, studentId, organizationId, status: 'IN_PROGRESS' },
    });
    if (existingInProgress) {
      return existingInProgress; // Resume active attempt
    }

    // F2: Resolve student's currentCycleRound & currentSemesterNumber
    let currentCycleRound = 1;
    let currentSemesterNumber = 1;
    let courseProgramId: string | null = null;
    try {
      const crsRows = await this.examRepository.manager.query(
        `SELECT programId, semesterId FROM courses WHERE id = ? AND organizationId = ? LIMIT 1`,
        [exam.courseId, organizationId],
      );
      courseProgramId = crsRows?.[0]?.programId || null;
      if (courseProgramId) {
        const cpRows = await this.examRepository.manager.query(
          `SELECT currentCycleRound, currentSemesterNumber FROM student_cyclic_progress
           WHERE organizationId = ? AND studentId = ? AND programId = ? LIMIT 1`,
          [organizationId, studentId, courseProgramId],
        );
        if (cpRows?.length) {
          currentCycleRound = Number(cpRows[0].currentCycleRound) || 1;
          currentSemesterNumber = Number(cpRows[0].currentSemesterNumber) || 1;
        }
      }
    } catch {}

    // Count completed attempts in the current cycleRound
    const completedInRound = await this.attemptRepository
      .createQueryBuilder('attempt')
      .where('attempt.examId = :examId', { examId })
      .andWhere('attempt.studentId = :studentId', { studentId })
      .andWhere('attempt.organizationId = :organizationId', { organizationId })
      .andWhere('attempt.status != :status', { status: 'IN_PROGRESS' })
      .andWhere('(attempt.cycleRound = :cycleRound OR attempt.cycleRound IS NULL)', {
        cycleRound: currentCycleRound,
      })
      .getCount();

    const totalCompletedAllRounds = await this.attemptRepository
      .createQueryBuilder('attempt')
      .where('attempt.examId = :examId', { examId })
      .andWhere('attempt.studentId = :studentId', { studentId })
      .andWhere('attempt.organizationId = :organizationId', { organizationId })
      .andWhere('attempt.status != :status', { status: 'IN_PROGRESS' })
      .getCount();

    // Check any Admin-granted extra attempts in this cycleRound
    let grantedCount = 0;
    try {
      const grantRows = await this.examRepository.manager.query(
        `SELECT COUNT(*) AS cnt FROM attempt_grants
         WHERE organizationId = ? AND studentId = ? AND examId = ? AND cycleRound = ?`,
        [organizationId, studentId, examId, currentCycleRound],
      );
      grantedCount = Number(grantRows?.[0]?.cnt) || 0;
    } catch {}

    if (exam.isFinalExam) {
      // F2: When in cycle > 1 without an Admin grant, verify the failed course's semester has returned
      if (currentCycleRound > 1 && grantedCount === 0) {
        try {
          const semRows = await this.examRepository.manager.query(
            `SELECT COALESCE(s1.semesterNumber, s2.semesterNumber) AS semNum
             FROM courses c
             LEFT JOIN semesters s1 ON s1.id = c.semesterId
             LEFT JOIN program_course_mappings pcm ON pcm.courseId = c.id AND pcm.organizationId = c.organizationId
             LEFT JOIN semesters s2 ON s2.id = pcm.semesterId
             WHERE c.id = ? AND c.organizationId = ? LIMIT 1`,
            [exam.courseId, organizationId],
          );
          const courseSemNum = Number(semRows?.[0]?.semNum) || 0;
          if (courseSemNum > 0 && courseSemNum !== currentSemesterNumber) {
            throw new BadRequestException(
              `You can only retake this subject when Semester ${courseSemNum} returns in the current cycle (you are currently in Semester ${currentSemesterNumber}), unless an Admin grants an early retake.`,
            );
          }
        } catch (err) {
          if (err instanceof BadRequestException) throw err;
        }
      }

      // F2: Attempt 1 in cycle 1; Attempts 2 & 3 back-to-back when semester returns in cycle > 1; >3 requires Admin grant
      const allowedInRound = (currentCycleRound === 1 ? 1 : 2) + grantedCount;
      if (completedInRound >= allowedInRound) {
        if (currentCycleRound === 1) {
          throw new BadRequestException(
            'Attempt 1 used for this semester cycle. If you did not pass, you can retake when this semester returns in the next cycle.',
          );
        }
        throw new BadRequestException(
          'Maximum retake attempts reached for this cycle. Please contact Admin to grant an additional attempt.',
        );
      }
    } else {
      const maxAttempts = (exam.maxAttempts !== undefined && exam.maxAttempts !== null ? exam.maxAttempts : 1) + grantedCount;
      if (completedInRound >= maxAttempts) {
        throw new BadRequestException(
          'Maximum exam attempts reached for this cycle.',
        );
      }
    }

    const attemptNumber = totalCompletedAllRounds + 1;
    const attempt = this.attemptRepository.create({
      organizationId,
      examId,
      studentId,
      totalMarks: exam.totalMarks,
      answers: [],
      attemptNumber,
      cycleRound: currentCycleRound,
    });

    await this.attemptRepository.save(attempt);

    // Schedule auto-submit based on exam duration
    const delayMs = (exam.durationMinutes || 60) * 60 * 1000;
    await this.examsQueue.add(
      'autoSubmit',
      { attemptId: attempt.id },
      { delay: delayMs },
    );

    return attempt;
  }

  async grantExtraAttempt(
    organizationId: string,
    adminId: string,
    examId: string,
    studentId: string,
    reason?: string,
  ) {
    const exam = await this.getExamById(organizationId, examId);
    let currentCycleRound = 1;
    try {
      const crsRows = await this.examRepository.manager.query(
        `SELECT programId FROM courses WHERE id = ? AND organizationId = ? LIMIT 1`,
        [exam.courseId, organizationId],
      );
      const programId = crsRows?.[0]?.programId;
      if (programId) {
        const cpRows = await this.examRepository.manager.query(
          `SELECT currentCycleRound FROM student_cyclic_progress
           WHERE organizationId = ? AND studentId = ? AND programId = ? LIMIT 1`,
          [organizationId, studentId, programId],
        );
        if (cpRows?.length) currentCycleRound = Number(cpRows[0].currentCycleRound) || 1;
      }
    } catch {}

    const id = uuidv4();
    await this.examRepository.manager.query(
      `INSERT INTO attempt_grants (id, organizationId, studentId, examId, grantedBy, reason, cycleRound)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [id, organizationId, studentId, examId, adminId, reason || 'Admin granted retake attempt', currentCycleRound],
    );

    await logStudentActivity(
      this.examRepository.manager,
      organizationId,
      studentId,
      'EXTRA_ATTEMPT_GRANTED',
      `Extra retake attempt granted for ${exam.title || 'Exam'}`,
      { examId, cycleRound: currentCycleRound, reason },
      adminId,
    );

    return {
      success: true,
      id,
      examId,
      studentId,
      cycleRound: currentCycleRound,
      message: 'Extra exam attempt granted successfully.',
    };
  }

  async submitAttempt(
    organizationId: string,
    studentId: string,
    examId: string,
    answers: any[],
  ) {
    await assertAtaDeadlineNotExpired(this.examRepository.manager, organizationId, studentId);
    const attempt = await this.attemptRepository.findOne({
      where: { examId, studentId, organizationId, status: 'IN_PROGRESS' },
    });
    if (!attempt) throw new NotFoundException('Attempt not found');
    if (attempt.status !== 'IN_PROGRESS')
      throw new BadRequestException('Attempt already submitted');

    const exam = await this.getExamById(organizationId, examId);
    const questions = await this.questionRepository.find({
      where: { examId, organizationId, isDeleted: false },
    });

    let savedAnswers: any[] = attempt.answers || [];
    if (typeof savedAnswers === 'string') {
      try {
        savedAnswers = JSON.parse(savedAnswers);
      } catch (e) {
        savedAnswers = [];
      }
    }

    let mergedAnswers = savedAnswers;
    if (answers && answers.length) {
      const answerMap = new Map<string, any>();
      savedAnswers.forEach((answer) =>
        answerMap.set(String(answer.questionId), answer),
      );
      answers.forEach((answer) => {
        const existing = answerMap.get(String(answer.questionId)) || {};
        answerMap.set(String(answer.questionId), {
          questionId: answer.questionId,
          selectedOption: answer.selectedOption,
          textAnswer: answer.textAnswer,
          fileUrl: answer.fileUrl || existing.fileUrl || null,
          fileName: answer.fileName || existing.fileName || null,
          isCorrect: existing.isCorrect || false,
          marks: existing.marks ?? 0,
          isGraded: existing.isGraded || false,
        });
      });
      mergedAnswers = Array.from(answerMap.values());
    }

    let marksObtained = 0;
    const evaluatedAnswers = mergedAnswers.map((answer) => {
      const question = questions.find(
        (q) => String(q.id) === String(answer.questionId),
      );
      if (!question) return answer;

      let isCorrect = false;
      let answerMarks = typeof answer.marks === 'number' ? answer.marks : 0;

      let qOptions = question.options;
      if (typeof qOptions === 'string')
        try {
          qOptions = JSON.parse(qOptions);
        } catch (e) {
          qOptions = [];
        }

      if (question.type === 'MCQ') {
        const correctOption = (qOptions || []).find(
          (opt: any) => opt.isCorrect,
        );
        if (
          correctOption &&
          (correctOption.text === answer.selectedOption ||
            String(correctOption.id) === String(answer.selectedOption))
        ) {
          isCorrect = true;
          answerMarks = question.marks || 1;
          marksObtained += answerMarks;
        }
      } else if (question.type === 'TRUE_FALSE') {
        if (
          question.correctAnswer &&
          question.correctAnswer.toLowerCase() ===
            (answer.selectedOption || '').toLowerCase()
        ) {
          isCorrect = true;
          answerMarks = question.marks || 1;
          marksObtained += answerMarks;
        }
      } else {
        // manual grading required for short answer
      }

      return {
        questionId: answer.questionId,
        selectedOption: answer.selectedOption,
        textAnswer: answer.textAnswer,
        fileUrl: answer.fileUrl,
        fileName: answer.fileName,
        isCorrect,
        marks: answerMarks,
        isGraded: (question.type === 'MCQ' || question.type === 'TRUE_FALSE') ? true : (isCorrect ? true : (answer.isGraded || false)),
      };
    });


    const totalMarks = exam.totalMarks || 100;
    const hasUngradedWritten = evaluatedAnswers.some((a: any) => !a.isGraded);
    const percentage = hasUngradedWritten ? 0 : (marksObtained / totalMarks) * 100;
    const isPassed = hasUngradedWritten ? false : percentage >= (exam.passingPercentage || 0);

    attempt.answers = evaluatedAnswers;
    attempt.status = hasUngradedWritten ? 'AWAITING_GRADING' : 'SUBMITTED';
    attempt.submittedAt = new Date();
    attempt.marksObtained = marksObtained;
    attempt.percentage = percentage;
    attempt.isPassed = isPassed;

    await this.attemptRepository.save(attempt);

    // F5: Only save AssessmentResult once all written answers are graded
    if (!hasUngradedWritten) {
      let result = await this.resultRepository.findOne({
        where: { examId, studentId, organizationId },
      });
      if (result) {
        result.attemptId = attempt.id;
        result.marksObtained = marksObtained;
        result.totalMarks = totalMarks;
        result.percentage = percentage;
        result.isPassed = isPassed;
      } else {
        result = this.resultRepository.create({
          organizationId,
          studentId,
          courseId: exam.courseId,
          examId,
          attemptId: attempt.id,
          marksObtained,
          totalMarks: totalMarks,
          percentage,
          isPassed,
        });
      }

      await this.resultRepository.save(result);
    }
    // F1: Passing an exam/quiz alone no longer completes the course enrollment; course completion happens when subject result passes.

    // Notify the course faculty
    try {
      const course = await this.coursesService.getCourseById(exam.courseId, organizationId);
      if (course && course.instructorIds && course.instructorIds.length > 0) {
        await this.notificationsService.createNotificationsBulk(
          organizationId,
          course.instructorIds,
          'Exam Submitted',
          `A student has submitted the exam "${exam.title}" for course "${course.title}".`,
          'EXAM',
          `/faculty/courses/${exam.courseId}/exams/${exam.id}/results`,
        );
      }
    } catch (e) {}

    await logStudentActivity(
      this.examRepository.manager,
      organizationId,
      studentId,
      'EXAM_SUBMITTED',
      `Submitted exam ${exam.title || 'Exam'}`,
      { examId, attemptId: attempt.id, status: attempt.status },
      studentId,
    );

    return { message: 'Exam submitted successfully', attemptId: attempt.id };
  }

  async getMyResult(organizationId: string, studentId: string, examId: string) {
    const result = await this.resultRepository.findOne({
      where: { organizationId, studentId, examId, isPublished: true },
      order: { publishedAt: 'DESC' },
    });
    if (!result) throw new NotFoundException('Result not found');
    return result;
  }

  async getAttemptHistory(
    organizationId: string,
    studentId: string,
    examId: string,
  ) {
    return this.attemptRepository.find({
      where: { organizationId, studentId, examId },
      order: { attemptNumber: 'ASC', createdAt: 'ASC' },
    });
  }

  async getExamResults(organizationId: string, examId: string) {
    const results = await this.resultRepository
      .createQueryBuilder('result')
      .leftJoin(User, 'student', 'student.id = result.studentId')
      .leftJoin(Attempt, 'attempt', 'attempt.id = result.attemptId')
      .where('result.organizationId = :organizationId', { organizationId })
      .andWhere('result.examId = :examId', { examId })
      .select([
        'result.*',
        'student.id as student_id',
        'student.fullName as student_fullName',
        'student.email as student_email',
        'attempt.answers as attempt_answers'
      ])
      .getRawMany();

    return results.map((r) => {
      let needsGrading = false;
      try {
        const answers = typeof r.attempt_answers === 'string' ? JSON.parse(r.attempt_answers) : (r.attempt_answers || []);
        needsGrading = answers.some((a: any) => a.isGraded === false);
      } catch (e) {
        // ignore
      }

      return {
        ...r,
        needsGrading,
        studentId: {
          _id: r.student_id,
          id: r.student_id,
          fullName: r.student_fullName,
          email: r.student_email,
        },
      };
    });
  }

  async getAttemptReview(
    organizationId: string,
    studentId: string,
    examId: string,
    attemptId: string,
  ) {
    const attempt = await this.attemptRepository.findOne({
      where: { id: attemptId, examId, studentId, organizationId },
    });
    if (!attempt) throw new NotFoundException('Attempt not found');
    if (attempt.status !== 'SUBMITTED')
      throw new BadRequestException('Attempt not yet submitted');

    const questions = await this.questionRepository.find({
      where: { examId, organizationId, isDeleted: false },
      order: { orderIndex: 'ASC' },
    });

    return { attempt, questions };
  }

  private async assertFacultyForExam(
    organizationId: string,
    examId: string,
    reqUser?: { userType?: string; userId?: string; id?: string; _id?: string },
  ) {
    if (reqUser?.userType !== 'FACULTY') return;
    const exam = await this.examRepository.findOne({
      where: { id: examId, organizationId },
      select: { id: true, courseId: true },
    });
    if (!exam) throw new NotFoundException('Exam not found');
    await assertFacultyCanGradeCourse(
      this.examRepository.manager,
      organizationId,
      reqUser,
      String(exam.courseId),
    );
  }

  async getAttemptReviewForFaculty(
    organizationId: string,
    examId: string,
    attemptId: string,
    reqUser?: { userType?: string; userId?: string; id?: string; _id?: string },
  ) {
    await this.assertFacultyForExam(organizationId, examId, reqUser);
    const attemptRaw = await this.attemptRepository
      .createQueryBuilder('attempt')
      .leftJoin(User, 'student', 'student.id = attempt.studentId')
      .where('attempt.id = :attemptId', { attemptId })
      .andWhere('attempt.examId = :examId', { examId })
      .andWhere('attempt.organizationId = :organizationId', { organizationId })
      .select([
        'attempt.*',
        'student.id as student_id',
        'student.fullName as student_fullName',
        'student.email as student_email',
      ])
      .getRawOne();

    if (!attemptRaw) throw new NotFoundException('Attempt not found');

    const attempt = {
      ...attemptRaw,
      studentId: {
        _id: attemptRaw.student_id,
        id: attemptRaw.student_id,
        fullName: attemptRaw.student_fullName,
        email: attemptRaw.student_email,
      },
    };

    if (typeof attempt.answers === 'string') {
      try {
        attempt.answers = JSON.parse(attempt.answers);
      } catch (e) {
        attempt.answers = [];
      }
    }

    const questions = await this.questionRepository.find({
      where: { examId, organizationId, isDeleted: false },
      order: { orderIndex: 'ASC' },
    });

    return { attempt, questions };
  }

  async getShortAnswers(
    organizationId: string,
    examId: string,
    attemptId: string,
    reqUser?: { userType?: string; userId?: string; id?: string; _id?: string },
  ) {
    await this.assertFacultyForExam(organizationId, examId, reqUser);
    const attempt = await this.attemptRepository.findOne({
      where: { id: attemptId, examId, organizationId },
    });
    if (!attempt) throw new NotFoundException('Attempt not found');

    let answers: any[] = attempt.answers || [];
    if (typeof answers === 'string') {
      try {
        answers = JSON.parse(answers);
      } catch (e) {
        answers = [];
      }
    }

    const questionIds = answers.map((a) => a.questionId).filter(Boolean);
    const questions =
      questionIds.length > 0
        ? await this.questionRepository
            .createQueryBuilder('question')
            .where('question.id IN (:...questionIds)', { questionIds })
            .andWhere('question.organizationId = :organizationId', { organizationId })
            .getMany()
        : [];

    const shortAnswers = answers
      .filter((a) => a.textAnswer !== undefined && a.textAnswer !== null)
      .map((a) => {
        const q = questions.find(
          (qt) => String(qt.id) === String(a.questionId),
        );
        return {
          questionId: a.questionId,
          questionText: q ? q.questionText : null,
          textAnswer: a.textAnswer,
          selectedOption: a.selectedOption,
          isGraded: a.isGraded || false,
          marks: a.marks || 0,
        };
      });

    return shortAnswers;
  }

  async gradeShortAnswer(
    organizationId: string,
    graderId: string,
    examId: string,
    attemptId: string,
    questionId: string,
    marks: number,
    reqUser?: { userType?: string; userId?: string; id?: string; _id?: string },
  ) {
    await this.assertFacultyForExam(organizationId, examId, reqUser);
    const attempt = await this.attemptRepository.findOne({
      where: { id: attemptId, examId, organizationId },
    });
    if (!attempt) throw new NotFoundException('Attempt not found');

    let answers: any[] = attempt.answers || [];
    if (typeof answers === 'string') {
      try {
        answers = JSON.parse(answers);
      } catch (e) {
        answers = [];
      }
    }

    const answerIndex = answers.findIndex(
      (a) => String(a.questionId) === String(questionId),
    );
    if (answerIndex < 0) throw new NotFoundException('Answer not found');

    answers[answerIndex].marks = marks;
    answers[answerIndex].isGraded = true;
    attempt.answers = answers;

    // Recompute marksObtained
    let marksObtained = 0;
    for (const a of answers) {
      if ((a.isCorrect || a.isGraded) && typeof a.marks === 'number') {
        marksObtained += a.marks;
      }
    }

    const exam = await this.getExamById(organizationId, examId);
    const hasUngradedWritten = answers.some((a: any) => !a.isGraded);
    const percentage = hasUngradedWritten ? 0 : (marksObtained / (exam.totalMarks || 100)) * 100;
    const isPassed = hasUngradedWritten ? false : percentage >= (exam.passingPercentage || 0);

    attempt.marksObtained = marksObtained;
    attempt.percentage = percentage;
    attempt.isPassed = isPassed;
    attempt.status = hasUngradedWritten ? 'AWAITING_GRADING' : 'SUBMITTED';

    await this.attemptRepository.save(attempt);

    // F5: Only save/finalize AssessmentResult once all written answers are graded
    if (!hasUngradedWritten) {
      const existingResult = await this.resultRepository.findOne({
        where: { examId, studentId: attempt.studentId, organizationId },
      });
      if (existingResult) {
        existingResult.attemptId = attempt.id;
        existingResult.marksObtained = marksObtained;
        existingResult.percentage = percentage;
        existingResult.isPassed = isPassed;
        await this.resultRepository.save(existingResult);
      } else {
        const result = this.resultRepository.create({
          organizationId,
          studentId: attempt.studentId,
          courseId: exam.courseId,
          examId,
          attemptId: attempt.id,
          marksObtained,
          totalMarks: exam.totalMarks,
          percentage,
          isPassed,
        });
        await this.resultRepository.save(result);
      }

      await logStudentActivity(
        this.examRepository.manager,
        organizationId,
        attempt.studentId,
        'EXAM_MARKED',
        `Exam ${exam.title || 'Exam'} marked (${marksObtained}/${exam.totalMarks || 0})`,
        { examId, attemptId: attempt.id, marksObtained, percentage, isPassed },
        null,
      );
    }
    // F1: Course completion is handled by subject result (A7) when final marks are saved or at semester close.

    // Notify student that their short-answer has been graded
    try {
      await this.notificationsService.createNotification(
        organizationId,
        attempt.studentId,
        'Exam answer graded',
        `Your answer for exam ${exam.title || exam.id} has been graded. Marks: ${marksObtained}`,
        'GRADING',
        `/courses/${exam.courseId}/exams/${examId}/attempts/${attempt.id}`,
      );
    } catch (e) {}

    return { message: 'Answer graded', marksObtained, percentage, isPassed };
  }

  
  async getAllSubmissions(organizationId: string, query: any = {}) {
    const [attempts, videoQuizAnswers, videoQuizzes] = await Promise.all([
      this.attemptRepository.find({
        where: { organizationId },
        order: { createdAt: 'DESC' },
      }),
      this.videoQuizAnswerRepository.find({
        where: { organizationId },
        order: { createdAt: 'DESC' },
      }),
      this.videoQuizRepository.find({
        where: { organizationId },
      }),
    ]);

    const finishedAttempts = attempts.filter(a => a.status !== 'IN_PROGRESS' || (a.answers && (Array.isArray(a.answers) ? a.answers.length : true)));

    const examIds = [...new Set(finishedAttempts.map(a => a.examId).filter(Boolean))];
    const studentIds = [...new Set([
      ...finishedAttempts.map(a => a.studentId).filter(Boolean),
      ...videoQuizAnswers.map(a => a.studentId).filter(Boolean),
    ])];
    const courseIdsFromVideo = videoQuizAnswers.map(a => a.courseId).filter(Boolean);

    const [exams, students, rawEnrollments, questions, rawCourses, rawRegions] = await Promise.all([
      examIds.length ? this.examRepository.find({ where: { id: In(examIds), organizationId } }) : [],
      studentIds.length ? this.userRepository.find({ where: { id: In(studentIds), organizationId } }) : [],
      studentIds.length ? this.enrollmentRepository.find({ where: { studentId: In(studentIds), organizationId }, relations: { batch: true } }) : [],
      examIds.length ? this.questionRepository.find({ where: { examId: In(examIds), organizationId, isDeleted: false } }) : [],
      this.courseRepository.find({ where: { organizationId } }),
      this.userRepository.manager.query('SELECT id, name FROM regions WHERE orgId = ?', [organizationId]),
    ]);

    const regionMap = new Map<string, string>();
    (rawRegions || []).forEach((r: any) => regionMap.set(String(r.id), r.name));

    const examMap = new Map<string, Exam>();
    exams.forEach(e => examMap.set(String(e.id), e));

    const studentMap = new Map<string, User>();
    students.forEach(s => studentMap.set(String(s.id), s));

    const enrollmentMap = new Map<string, any>();
    (rawEnrollments as any[]).forEach((e: any) => {
      enrollmentMap.set(`${e.studentId}_${e.courseId}`, e);
      if (!enrollmentMap.has(String(e.studentId))) {
        enrollmentMap.set(String(e.studentId), e);
      }
    });

    const questionMap = new Map<string, Question>();
    questions.forEach(q => questionMap.set(String(q.id), q));

    const courseMap = new Map<string, Course>();
    rawCourses.forEach(c => courseMap.set(String(c.id), c));

    const vqMap = new Map<string, VideoQuiz>();
    videoQuizzes.forEach(vq => vqMap.set(String(vq.id), vq));

    // Map Exam Attempts
    const examResults = finishedAttempts.map(attempt => {
      const exam = examMap.get(String(attempt.examId));
      const student = studentMap.get(String(attempt.studentId));
      const course = exam ? courseMap.get(String(exam.courseId)) : null;
      const enrollment = enrollmentMap.get(`${attempt.studentId}_${exam?.courseId}`) || enrollmentMap.get(String(attempt.studentId));

      let answers = attempt.answers || [];
      if (typeof answers === 'string') {
        try { answers = JSON.parse(answers); } catch(e) { answers = []; }
      }

      let hasBookReviewOrPaper = false;
      let hasPendingGrading = false;
      let questionTypesSet = new Set<string>();

      (Array.isArray(answers) ? answers : []).forEach((ans: any) => {
        const q = questionMap.get(String(ans.questionId));
        if (q) {
          questionTypesSet.add(q.type);
          if (q.type === 'BOOK_REVIEW' || q.type === 'RESEARCH_PAPER' || q.type === 'SHORT_ANSWER') {
            hasBookReviewOrPaper = true;
            if (ans.isGraded === false || ans.isGraded === undefined || ans.marks === undefined || ans.marks === null) {
              hasPendingGrading = true;
            }
          }
        }
      });

      return {
        attemptId: attempt.id,
        attemptNumber: attempt.attemptNumber || 1,
        status: attempt.status,
        submittedAt: attempt.submittedAt || attempt.createdAt,
        marksObtained: attempt.marksObtained || 0,
        percentage: attempt.percentage || 0,
        isPassed: attempt.isPassed || false,
        hasBookReviewOrPaper,
        needsGrading: hasPendingGrading,
        questionTypes: Array.from(questionTypesSet),
        submissionType: 'EXAM',
        exam: {
          id: exam?.id || attempt.examId,
          title: exam?.title || 'Exam',
          isFinalExam: !!exam?.isFinalExam,
          totalMarks: exam?.totalMarks || 100,
          passingPercentage: exam?.passingPercentage || 70,
        },
        course: {
          id: exam?.courseId || course?.id,
          title: course?.title || 'Course Subject',
        },
        student: {
          id: student?.id || attempt.studentId,
          fullName: student?.fullName || 'Student',
          email: student?.email || '',
          regionId: student?.regionId || null,
          regionName: student?.regionId ? regionMap.get(String(student.regionId)) || null : null,
        },
        regionName: student?.regionId ? regionMap.get(String(student.regionId)) || null : null,
        batch: enrollment?.batch ? {
          id: enrollment.batch.id,
          name: enrollment.batch.name,
        } : null,
      };
    });

    // Map Video Quiz Submissions
    const videoQuizResults = videoQuizAnswers.map(vqa => {
      const vq = vqMap.get(String(vqa.quizId));
      const student = studentMap.get(String(vqa.studentId));
      const course = courseMap.get(String(vqa.courseId));
      const enrollment = enrollmentMap.get(`${vqa.studentId}_${vqa.courseId}`) || enrollmentMap.get(String(vqa.studentId));

      const maxMarks = vq?.maxMarks || 1;
      const marksObtained = vqa.marks ?? (vqa.isCorrect ? maxMarks : 0);
      const isGraded = vqa.isGraded ?? (vq?.type === 'MCQ' || vq?.type === 'TRUE_FALSE');

      return {
        attemptId: vqa.id,
        attemptNumber: 1,
        status: 'SUBMITTED',
        submittedAt: vqa.createdAt,
        marksObtained,
        percentage: maxMarks > 0 ? (marksObtained / maxMarks) * 100 : 0,
        isPassed: vqa.isCorrect || marksObtained > 0,
        hasBookReviewOrPaper: false,
        needsGrading: !isGraded,
        questionTypes: ['VIDEO_QUIZ'],
        submissionType: 'VIDEO_QUIZ',
        lessonId: vqa.lessonId,
        exam: {
          id: vq?.id || vqa.quizId,
          title: vq?.questionText ? `Video Quiz: ${vq.questionText.substring(0, 45)}...` : 'In-Video Pop-up Quiz',
          isFinalExam: false,
          totalMarks: maxMarks,
          passingPercentage: 70,
        },
        course: {
          id: course?.id || vqa.courseId,
          title: course?.title || 'Course Subject',
        },
        student: {
          id: student?.id || vqa.studentId,
          fullName: student?.fullName || 'Student',
          email: student?.email || '',
          regionId: student?.regionId || null,
          regionName: student?.regionId ? regionMap.get(String(student.regionId)) || null : null,
        },
        regionName: student?.regionId ? regionMap.get(String(student.regionId)) || null : null,
        batch: enrollment?.batch ? {
          id: enrollment.batch.id,
          name: enrollment.batch.name,
        } : null,
      };
    });

    let combined = [...examResults, ...videoQuizResults].sort((a, b) => new Date(b.submittedAt).getTime() - new Date(a.submittedAt).getTime());
    if (query?.regionId) {
      combined = combined.filter((item: any) => item.student?.regionId === query.regionId);
    }
    return combined;
  }

  async publishAttempt(
    organizationId: string,
    examId: string,
    attemptId: string,
    gradedBy: string,
  ) {
    const attempt = await this.attemptRepository.findOne({
      where: { id: attemptId, examId, organizationId },
    });
    if (!attempt) throw new NotFoundException('Attempt not found');

    const exam = await this.getExamById(organizationId, examId);
    let result = await this.resultRepository.findOne({
      where: { examId, studentId: attempt.studentId, organizationId },
    });

    if (!result) {
      result = this.resultRepository.create({
        organizationId,
        studentId: attempt.studentId,
        courseId: exam.courseId,
        examId,
        attemptId: attempt.id,
        marksObtained: attempt.marksObtained,
        totalMarks: exam.totalMarks,
        percentage: attempt.percentage,
        isPassed: attempt.isPassed,
        isPublished: true,
        publishedAt: new Date(),
        gradedBy,
      });
    } else {
      result.isPublished = true;
      result.publishedAt = new Date();
      result.gradedBy = gradedBy;
      result.marksObtained = attempt.marksObtained;
      result.percentage = attempt.percentage;
      result.isPassed = attempt.isPassed;
    }

    await this.resultRepository.save(result);

    try {
      await this.notificationsService.createNotification(
        organizationId,
        result.studentId,
        'Exam Result Published',
        `Your final result for "${exam.title}" has been published. Score: ${result.marksObtained}/${exam.totalMarks} (${Math.round(result.percentage)}%).`,
        'RESULT',
        '/student/results',
      );
    } catch (e) {}

    return result;
  }

  async publishResult(
    organizationId: string,
    resultId: string,
    gradedBy: string,
  ) {
    await this.resultRepository.update(
      { id: resultId, organizationId },
      { isPublished: true, publishedAt: new Date(), gradedBy },
    );
    const result = await this.resultRepository.findOne({
      where: { id: resultId, organizationId },
    });
    if (!result) throw new NotFoundException('Result not found');

    // Notify student about published result
    try {
      await this.notificationsService.createNotification(
        organizationId,
        result.studentId,
        'Result published',
        `Your result for exam ${result.examId} has been published. Marks: ${result.marksObtained}`,
        'RESULT',
        `/courses/${result.courseId}/exams/${result.examId}/results/${result.id}`,
      );
    } catch (e) {}

    return result;
  }
}
