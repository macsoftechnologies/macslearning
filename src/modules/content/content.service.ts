import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CourseModule } from './entities/courseModule.entity';
import { Lesson } from './entities/lesson.entity';
import { LessonCheckpoint } from './entities/lessonCheckpoint.entity';
import { LessonProgress } from '../progress/entities/lessonProgress.entity';
import { LessonCheckpointAnswer } from './entities/lessonCheckpointAnswer.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { VideoQuiz } from './entities/video-quiz.entity';
import { VideoQuizAnswer } from './entities/video-quiz-answer.entity';
import { LessonAiData } from './entities/lesson-ai-data.entity';
import { LessonAiAttempt } from './entities/lesson-ai-attempt.entity';
import { Course } from '../courses/entities/course.entity';
import { assertFacultyCanGradeCourse } from '../../common/utils/faculty-auth.util';
import { assertAtaDeadlineNotExpired } from '../../common/utils/ata-deadline.util';

@Injectable()
export class ContentService {
  constructor(
    @InjectRepository(CourseModule)
    private moduleRepository: Repository<CourseModule>,
    @InjectRepository(Lesson) private lessonRepository: Repository<Lesson>,
    @InjectRepository(LessonCheckpoint)
    private checkpointRepository: Repository<LessonCheckpoint>,
    @InjectRepository(LessonProgress)
    private progressRepository: Repository<LessonProgress>,
    @InjectRepository(LessonCheckpointAnswer)
    private checkpointAnswerRepository: Repository<LessonCheckpointAnswer>,
    @InjectRepository(VideoQuiz)
    private videoQuizRepository: Repository<VideoQuiz>,
    @InjectRepository(VideoQuizAnswer)
    private videoQuizAnswerRepository: Repository<VideoQuizAnswer>,
    @InjectRepository(LessonAiData)
    private lessonAiDataRepository: Repository<LessonAiData>,
    @InjectRepository(LessonAiAttempt)
    private lessonAiAttemptRepository: Repository<LessonAiAttempt>,
    @InjectRepository(Course) private courseRepository: Repository<Course>,
    private notificationsService: NotificationsService,
  ) {}

  async createModule(
    organizationId: string,
    courseId: string,
    moduleData: any,
    userType?: string,
  ) {
    const course = await this.courseRepository.findOne({ where: { id: courseId, organizationId } });
    const contentStatus = (userType === 'FACULTY' && course?.status === 'PUBLISHED') ? 'IN_REVIEW' : 'PUBLISHED';

    const courseModule = this.moduleRepository.create({
      ...moduleData,
      organizationId,
      courseId,
      contentStatus,
      orderIndex: moduleData.orderIndex ?? moduleData.order,
    });
    return this.moduleRepository.save(courseModule);
  }

  async getModules(courseId: string, organizationId: string, userType?: string) {
    const whereClause: any = { courseId, organizationId, isDeleted: false };
    if (userType === 'STUDENT') {
      whereClause.contentStatus = 'PUBLISHED';
    }
    const modules = await this.moduleRepository.find({
      where: whereClause,
      order: { orderIndex: 'ASC' },
    });

    if (modules.length > 0) {
      const { In } = require('typeorm');
      const moduleIds = modules.map(m => m.id);
      const lessonWhere: any = { moduleId: In(moduleIds), isDeleted: false };
      if (userType === 'STUDENT') {
        lessonWhere.contentStatus = 'PUBLISHED';
      }
      const lessons = await this.lessonRepository.find({
        where: lessonWhere,
        order: { orderIndex: 'ASC' },
      });
      modules.forEach(m => {
        (m as any).lessons = lessons.filter(l => l.moduleId === m.id);
      });
    }

    return modules;
  }

  async createLesson(
    organizationId: string,
    courseId: string,
    moduleId: string,
    lessonData: any,
    userType?: string,
  ) {
    const course = await this.courseRepository.findOne({ where: { id: courseId, organizationId } });
    const contentStatus = (userType === 'FACULTY' && course?.status === 'PUBLISHED') ? 'IN_REVIEW' : 'PUBLISHED';

    let orderIndex = lessonData.orderIndex ?? lessonData.order;
    if (orderIndex === undefined || orderIndex === null) {
      const count = await this.lessonRepository.count({
        where: { courseId, moduleId, organizationId, isDeleted: false },
      });
      orderIndex = count + 1;
    }

    const { order, ...sanitizedData } = lessonData;

    const lesson = this.lessonRepository.create({
      ...sanitizedData,
      type: (lessonData.type === 'DOCUMENT' || !lessonData.type) ? 'PDF' : lessonData.type,
      organizationId,
      courseId,
      moduleId,
      contentStatus,
      orderIndex,
    });
    return this.lessonRepository.save(lesson);
  }

  async getLessons(courseId: string, moduleId: string, organizationId: string, userType?: string) {
    const whereClause: any = { courseId, moduleId, organizationId, isDeleted: false };
    if (userType === 'STUDENT') {
      whereClause.contentStatus = 'PUBLISHED';
    }
    return this.lessonRepository.find({
      where: whereClause,
      order: { orderIndex: 'ASC', createdAt: 'ASC' },
    });
  }

  async updateModule(
    organizationId: string,
    courseId: string,
    moduleId: string,
    updateData: any,
    userType?: string,
  ) {
    const course = await this.courseRepository.findOne({ where: { id: courseId, organizationId } });
    if (userType === 'FACULTY' && course?.status === 'PUBLISHED' && !updateData.contentStatus) {
      updateData.contentStatus = 'IN_REVIEW';
    }
    
    await this.moduleRepository.update(
      { id: moduleId, courseId, organizationId, isDeleted: false },
      updateData,
    );
    const module = await this.moduleRepository.findOne({
      where: { id: moduleId, courseId, organizationId, isDeleted: false },
    });
    if (!module) throw new NotFoundException('Module not found');
    return module;
  }

  async deleteModule(
    organizationId: string,
    courseId: string,
    moduleId: string,
  ) {
    await this.moduleRepository.update(
      { id: moduleId, courseId, organizationId, isDeleted: false },
      { isDeleted: true },
    );
    const module = await this.moduleRepository.findOne({
      where: { id: moduleId, courseId, organizationId, isDeleted: true },
    });
    if (!module) throw new NotFoundException('Module not found');
    return module;
  }

  async updateLesson(
    organizationId: string,
    courseId: string,
    moduleId: string,
    lessonId: string,
    updateData: any,
    userType?: string,
  ) {
    const course = await this.courseRepository.findOne({ where: { id: courseId, organizationId } });
    if (userType === 'FACULTY' && course?.status === 'PUBLISHED' && !updateData.contentStatus) {
      updateData.contentStatus = 'IN_REVIEW';
    }

    const { order, ...cleanUpdate } = updateData;
    if (cleanUpdate.type === 'DOCUMENT') {
      cleanUpdate.type = 'PDF';
    }
    if (order !== undefined && cleanUpdate.orderIndex === undefined) {
      cleanUpdate.orderIndex = order;
    }

    await this.lessonRepository.update(
      { id: lessonId, moduleId, courseId, organizationId, isDeleted: false },
      cleanUpdate,
    );
    const lesson = await this.lessonRepository.findOne({
      where: {
        id: lessonId,
        moduleId,
        courseId,
        organizationId,
        isDeleted: false,
      },
    });
    if (!lesson) throw new NotFoundException('Lesson not found');
    return lesson;
  }

  async deleteLesson(
    organizationId: string,
    courseId: string,
    moduleId: string,
    lessonId: string,
  ) {
    await this.lessonRepository.update(
      { id: lessonId, moduleId, courseId, organizationId, isDeleted: false },
      { isDeleted: true },
    );
    const lesson = await this.lessonRepository.findOne({
      where: {
        id: lessonId,
        moduleId,
        courseId,
        organizationId,
        isDeleted: true,
      },
    });
    if (!lesson) throw new NotFoundException('Lesson not found');
    return lesson;
  }

  async createLessonCheckpoint(
    organizationId: string,
    courseId: string,
    lessonId: string,
    dto: any,
  ) {
    const lesson = await this.lessonRepository.findOne({
      where: { id: lessonId, organizationId, courseId, isDeleted: false },
    });
    if (!lesson) throw new NotFoundException('Lesson not found');

    const checkpoint = this.checkpointRepository.create({
      ...dto,
      organizationId,
      lessonId,
      courseId,
      moduleId: lesson.moduleId,
    });
    return this.checkpointRepository.save(checkpoint);
  }

  async getLessonCheckpoints(
    organizationId: string,
    courseId: string,
    lessonId: string,
  ) {
    return this.checkpointRepository.find({
      where: { organizationId, courseId, lessonId, isDeleted: false },
      order: { timestampSeconds: 'ASC' },
    });
  }

  async answerLessonCheckpoint(
    organizationId: string,
    studentId: string,
    courseId: string,
    lessonId: string,
    checkpointId: string,
    answer: any,
  ) {
    await assertAtaDeadlineNotExpired(this.checkpointRepository.manager, organizationId, studentId);
    const checkpoint = await this.checkpointRepository.findOne({
      where: {
        id: checkpointId,
        organizationId,
        lessonId,
        courseId,
        isDeleted: false,
      },
    });
    if (!checkpoint) throw new NotFoundException('Checkpoint not found');

    // Simple validation for MCQ/TRUE_FALSE
    let isCorrect = false;
    if (
      (checkpoint.type === 'MCQ' || checkpoint.type === 'TRUE_FALSE') &&
      checkpoint.options
    ) {
      const correctOpt = checkpoint.options.find((o: any) => o.isCorrect);
      if (correctOpt && correctOpt.text === answer.selectedOption)
        isCorrect = true;
    }

    // Store the student's answer (for both MCQ and SHORT_ANSWER). Short answers are stored for manual grading.
    const answerDoc = this.checkpointAnswerRepository.create({
      organizationId,
      courseId,
      lessonId,
      checkpointId,
      studentId,
      selectedOption: answer.selectedOption,
      textAnswer: answer.textAnswer,
      isGraded: false,
    });
    await this.checkpointAnswerRepository.save(answerDoc);

    // If auto-graded and correct (MCQ/TRUE_FALSE), mark progress pass
    if (
      (checkpoint.type === 'MCQ' || checkpoint.type === 'TRUE_FALSE') &&
      isCorrect
    ) {
      let progress = await this.progressRepository.findOne({
        where: { organizationId, studentId, courseId, lessonId },
      });
      if (!progress) {
        progress = this.progressRepository.create({
          organizationId,
          studentId,
          courseId,
          lessonId,
          checkpointPassedIds: [checkpoint.id],
          lastAccessedAt: new Date(),
        });
      } else {
        progress.lastAccessedAt = new Date();
        const existingPassed = progress.checkpointPassedIds || [];
        if (!existingPassed.includes(checkpoint.id)) {
          progress.checkpointPassedIds = [...existingPassed, checkpoint.id];
        }
      }
      await this.progressRepository.save(progress);
    }

    return {
      accepted: !checkpoint.required || isCorrect,
      isCorrect,
      storedAnswerId: answerDoc.id,
    };
  }

  async getUngradedCheckpointAnswers(
    organizationId: string,
    checkpointId: string,
  ) {
    return this.checkpointAnswerRepository.find({
      where: { organizationId, checkpointId, isGraded: false },
      order: { createdAt: 'ASC' },
    });
  }

  async gradeCheckpointAnswer(
    organizationId: string,
    graderId: string,
    answerId: string,
    marks: number,
  ) {
    await this.checkpointAnswerRepository.update(
      { id: answerId, organizationId },
      { isGraded: true, marks, gradedBy: graderId, gradedAt: new Date() },
    );
    const ans = await this.checkpointAnswerRepository.findOne({
      where: { id: answerId, organizationId },
    });
    if (!ans) throw new NotFoundException('Answer not found');

    // If passing marks, add checkpoint to progress
    if (marks > 0) {
      let progress = await this.progressRepository.findOne({
        where: {
          organizationId,
          studentId: ans.studentId,
          courseId: ans.courseId,
          lessonId: ans.lessonId,
        },
      });
      if (!progress) {
        progress = this.progressRepository.create({
          organizationId,
          studentId: ans.studentId,
          courseId: ans.courseId,
          lessonId: ans.lessonId,
          checkpointPassedIds: [ans.checkpointId],
          lastAccessedAt: new Date(),
        });
      } else {
        progress.lastAccessedAt = new Date();
        const existingPassed = progress.checkpointPassedIds || [];
        if (!existingPassed.includes(ans.checkpointId)) {
          progress.checkpointPassedIds = [...existingPassed, ans.checkpointId];
        }
      }
      await this.progressRepository.save(progress);
    }

    // Notify student that their checkpoint answer was graded
    try {
      await this.notificationsService.createNotification(
        ans.organizationId,
        ans.studentId,
        'Checkpoint graded',
        `Your answer to checkpoint in lesson ${ans.lessonId} has been graded. Marks: ${marks}`,
        'GRADING',
        `/courses/${ans.courseId}/lessons/${ans.lessonId}`,
      );
    } catch (e) {
      // don't fail grading if notification fails
    }

    return ans;
  }

  async createVideoQuiz(
    organizationId: string,
    courseId: string,
    lessonId: string,
    quizData: any,
  ) {
    const lesson = await this.lessonRepository.findOne({
      where: { id: lessonId, organizationId, courseId, isDeleted: false },
    });
    if (!lesson) throw new NotFoundException('Lesson not found');
    const quiz = this.videoQuizRepository.create({
      ...quizData,
      organizationId,
      courseId,
      lessonId,
    });
    return this.videoQuizRepository.save(quiz);
  }

  async getVideoQuizzes(
    organizationId: string,
    courseId: string,
    lessonId: string,
  ) {
    return this.videoQuizRepository.find({
      where: { organizationId, courseId, lessonId },
      order: { timestampSeconds: 'ASC' },
    });
  }

  async deleteVideoQuiz(
    organizationId: string,
    courseId: string,
    lessonId: string,
    quizId: string,
  ) {
    const quiz = await this.videoQuizRepository.findOne({
      where: { id: quizId, organizationId, courseId, lessonId },
    });
    if (!quiz) throw new NotFoundException('Video Quiz not found');
    await this.videoQuizRepository.delete({
      id: quizId,
      organizationId,
      courseId,
      lessonId,
    });
    return quiz;
  }

  async submitVideoQuizAnswer(
    organizationId: string,
    studentId: string,
    courseId: string,
    lessonId: string,
    quizId: string,
    answer: any,
  ) {
    // F3: Verify active enrollment (paid) and S1 deadline check
    const enrollRows = await this.videoQuizRepository.manager.query(
      `SELECT id, paymentStatus FROM enrollments
       WHERE organizationId = ? AND studentId = ? AND courseId = ? AND status IN ('ACTIVE', 'COMPLETED')
       LIMIT 1`,
      [organizationId, studentId, courseId],
    );
    if (!enrollRows.length || enrollRows[0].paymentStatus === 'PENDING') {
      throw new ForbiddenException('Active enrollment is required to answer video questions');
    }

    await assertAtaDeadlineNotExpired(this.videoQuizRepository.manager, organizationId, studentId);
    const quiz = await this.videoQuizRepository.findOne({
      where: { id: quizId, organizationId, courseId, lessonId },
    });
    if (!quiz) throw new NotFoundException('Quiz not found');

    // F3: Refuse a second answer to the same video question
    const existingAnswer = await this.videoQuizAnswerRepository.findOne({
      where: { organizationId, studentId, quizId },
    });
    if (existingAnswer) {
      throw new BadRequestException('You have already answered this video question');
    }

    let isCorrect = false;
    let isGraded = false;
    let marks = 0;

    if (quiz.type === 'MCQ' || quiz.type === 'TRUE_FALSE') {
      isGraded = true;
      if (quiz.options) {
        const correctOpt = quiz.options.find((o: any) => o.isCorrect);
        if (correctOpt && correctOpt.text === answer.selectedOption) {
          isCorrect = true;
          marks = quiz.maxMarks || 1;
        }
      }
    }

    const answerDoc = this.videoQuizAnswerRepository.create({
      organizationId,
      courseId,
      lessonId,
      quizId,
      studentId,
      selectedOption: answer.selectedOption,
      textAnswer: answer.textAnswer,
      isCorrect,
      isGraded,
      marks,
    });

    return this.videoQuizAnswerRepository.save(answerDoc);
  }

  async getVideoQuizAnswers(
    organizationId: string,
    courseId: string,
    lessonId: string,
    reqUser?: { userType?: string; userId?: string; id?: string; _id?: string },
  ) {
    if (reqUser?.userType === 'FACULTY') {
      await assertFacultyCanGradeCourse(this.videoQuizAnswerRepository.manager, organizationId, reqUser, courseId);
    }
    const answers = await this.videoQuizAnswerRepository
      .createQueryBuilder('ans')
      .leftJoin('users', 'u', 'u.id = ans.studentId')
      .leftJoin('videoquizs', 'vq', 'vq.id = ans.quizId')
      .where('ans.organizationId = :organizationId', { organizationId })
      .andWhere('ans.courseId = :courseId', { courseId })
      .andWhere('ans.lessonId = :lessonId', { lessonId })
      .select([
        'ans.*',
        'u.id as student_id',
        'u.fullName as student_fullName',
        'u.email as student_email',
        'vq.id as quiz_id',
        'vq.questionText as quiz_questionText',
        'vq.type as quiz_type',
        'vq.maxMarks as quiz_maxMarks',
        'vq.options as quiz_options',
        'vq.correctAnswer as quiz_correctAnswer',
        'vq.timestampSeconds as quiz_timestampSeconds',
      ])
      .orderBy('ans.createdAt', 'DESC')
      .getRawMany();

    return answers.map((a) => ({
      ...a,
      studentId: {
        _id: a.student_id,
        id: a.student_id,
        fullName: a.student_fullName,
        email: a.student_email,
      },
      quizId: {
        _id: a.quiz_id,
        id: a.quiz_id,
        questionText: a.quiz_questionText,
        type: a.quiz_type,
        maxMarks: a.quiz_maxMarks,
        options:
          typeof a.quiz_options === 'string'
            ? JSON.parse(a.quiz_options)
            : a.quiz_options,
        correctAnswer: a.quiz_correctAnswer,
        timestampSeconds: a.quiz_timestampSeconds,
      },
    }));
  }

  async getMyVideoQuizAnswers(
    organizationId: string,
    studentId: string,
    courseId: string,
    lessonId: string,
  ) {
    const answers = await this.videoQuizAnswerRepository
      .createQueryBuilder('ans')
      .leftJoin('videoquizs', 'vq', 'vq.id = ans.quizId')
      .where('ans.organizationId = :organizationId', { organizationId })
      .andWhere('ans.studentId = :studentId', { studentId })
      .andWhere('ans.courseId = :courseId', { courseId })
      .andWhere('ans.lessonId = :lessonId', { lessonId })
      .select([
        'ans.*',
        'vq.id as quiz_id',
        'vq.questionText as quiz_questionText',
        'vq.type as quiz_type',
        'vq.maxMarks as quiz_maxMarks',
        'vq.options as quiz_options',
        'vq.correctAnswer as quiz_correctAnswer',
        'vq.timestampSeconds as quiz_timestampSeconds',
      ])
      .orderBy('ans.createdAt', 'ASC')
      .getRawMany();

    return answers.map((a) => ({
      ...a,
      quizId: {
        _id: a.quiz_id,
        id: a.quiz_id,
        questionText: a.quiz_questionText,
        type: a.quiz_type,
        maxMarks: a.quiz_maxMarks,
        options:
          typeof a.quiz_options === 'string'
            ? JSON.parse(a.quiz_options)
            : a.quiz_options,
        correctAnswer: a.quiz_correctAnswer,
        timestampSeconds: a.quiz_timestampSeconds,
      },
    }));
  }

  async gradeVideoQuizAnswer(
    organizationId: string,
    graderId: string,
    answerId: string,
    marks: number,
    reqUser?: { userType?: string; userId?: string; id?: string; _id?: string },
  ) {
    const existing = await this.videoQuizAnswerRepository.findOne({
      where: { id: answerId, organizationId },
    });
    if (!existing) throw new NotFoundException('Answer not found');

    if (reqUser?.userType === 'FACULTY') {
      await assertFacultyCanGradeCourse(
        this.videoQuizAnswerRepository.manager,
        organizationId,
        reqUser,
        existing.courseId,
      );
    }

    await this.videoQuizAnswerRepository.update(
      { id: answerId, organizationId },
      { isGraded: true, marks, gradedBy: graderId, gradedAt: new Date() },
    );
    const ans = await this.videoQuizAnswerRepository.findOne({
      where: { id: answerId, organizationId },
    });
    if (!ans) throw new NotFoundException('Answer not found');
    return ans;
  }

  async getLessonAiData(
    courseId: string,
    lessonId: string,
    organizationId: string,
    studentId?: string,
  ) {
    const lesson = await this.lessonRepository.findOne({
      where: { id: lessonId, courseId, organizationId },
    });
    if (!lesson) {
      throw new NotFoundException('Lesson not found');
    }

    const orgId = lesson.organizationId || organizationId;
    const cId = lesson.courseId || courseId;

    // 1. Check if AI Data exists in Database
    let aiRecord = await this.lessonAiDataRepository.findOne({
      where: { lessonId: lesson.id, organizationId: orgId },
    });

    // 2. If not in DB, search JSON file and Auto-Sync to DB
    if (!aiRecord) {
      const videoUrl = (lesson.videoUrl || lesson.contentUrl || '').trim();
      let vimeoId = '';
      let hash = '';

      const matchWithSlash = videoUrl.match(/vimeo\.com\/(?:video\/)?(\d+)(?:\/|\?h=)([a-zA-Z0-9]+)/);
      if (matchWithSlash) {
        vimeoId = matchWithSlash[1];
        hash = matchWithSlash[2];
      } else {
        const matchOnlyNum = videoUrl.match(/(\d{6,})/);
        if (matchOnlyNum) vimeoId = matchOnlyNum[1];
        const matchHashParam = videoUrl.match(/[?&]h=([a-zA-Z0-9]+)/);
        if (matchHashParam) hash = matchHashParam[1];
      }

      const fs = require('fs');
      const path = require('path');
      const possibleBasePaths = [
        path.resolve(process.cwd(), '../frontend_lms/newlms/newlms/public'),
        path.resolve(process.cwd(), 'public'),
        path.resolve(process.cwd(), 'public/uploads/aijsonfiles'),
        path.resolve(process.cwd(), '../public'),
        path.resolve(process.cwd(), '../public/uploads/aijsonfiles'),
        path.resolve(__dirname, '../../../../frontend_lms/newlms/newlms/public'),
        path.resolve(__dirname, '../../../../public'),
        path.resolve(__dirname, '../../../../public/uploads/aijsonfiles'),
        path.resolve(__dirname, '../../../public/uploads/aijsonfiles'),
        path.resolve('/var/www/backend/public/uploads/aijsonfiles'),
        path.resolve('/app/public/uploads/aijsonfiles'),
        path.resolve('/var/www/frontend/public'),
      ];

      let matchedFilePath: string | null = null;
      for (const basePath of possibleBasePaths) {
        if (!fs.existsSync(basePath)) continue;

        const courseDir = path.join(basePath, cId);
        if (fs.existsSync(courseDir)) {
          const files = fs.readdirSync(courseDir);
          if (vimeoId && hash) {
            const found = files.find((f: string) => f.includes(vimeoId) && f.includes(hash) && f.endsWith('.json'));
            if (found) { matchedFilePath = path.join(courseDir, found); break; }
          }
          if (vimeoId) {
            const found = files.find((f: string) => f.includes(vimeoId) && f.endsWith('.json'));
            if (found) { matchedFilePath = path.join(courseDir, found); break; }
          }
        }

        const allDirs = fs.readdirSync(basePath);
        for (const d of allDirs) {
          const fullDir = path.join(basePath, d);
          if (fs.statSync(fullDir).isDirectory()) {
            const subFiles = fs.readdirSync(fullDir);
            if (vimeoId && hash) {
              const found = subFiles.find((f: string) => f.includes(vimeoId) && f.includes(hash) && f.endsWith('.json'));
              if (found) { matchedFilePath = path.join(fullDir, found); break; }
            }
            if (vimeoId) {
              const found = subFiles.find((f: string) => f.includes(vimeoId) && f.endsWith('.json'));
              if (found) { matchedFilePath = path.join(fullDir, found); break; }
            }
          }
        }
        if (matchedFilePath) break;
      }

      if (matchedFilePath && fs.existsSync(matchedFilePath)) {
        try {
          const fileContent = fs.readFileSync(matchedFilePath, 'utf8');
          const parsed = JSON.parse(fileContent);

          aiRecord = this.lessonAiDataRepository.create({
            organizationId: orgId,
            courseId: cId,
            lessonId: lesson.id,
            vimeoVideoId: vimeoId || undefined,
            summary: parsed.summary || '',
            quizPool: Array.isArray(parsed.quiz_pool) ? parsed.quiz_pool : [],
            backstory: Array.isArray(parsed.backstory) ? parsed.backstory : [],
            keyTakeaways: Array.isArray(parsed.key_takeaways) ? parsed.key_takeaways : [],
          });
          await this.lessonAiDataRepository.save(aiRecord);
          console.log(`Auto-synced AI data to DB for lesson: ${lesson.title}`);
        } catch (err) {
          console.error('Error auto-syncing AI JSON to DB', err);
        }
      }
    }

    if (!aiRecord || (!aiRecord.summary && (!aiRecord.quizPool || !aiRecord.quizPool.length) && (!aiRecord.keyTakeaways || !aiRecord.keyTakeaways.length))) {
      return {
        success: true,
        found: false,
        hasAiData: false,
        data: null,
      };
    }

    const fullQuizPool = Array.isArray(aiRecord?.quizPool) ? aiRecord.quizPool : [];
    
    // Pick 5 random questions for this student's attempt
    const shuffled = [...fullQuizPool].sort(() => 0.5 - Math.random());
    const random5Questions = shuffled.slice(0, 5).map((q, idx) => ({
      id: q.id || `q_${idx}`,
      question: q.question,
      options: q.options || [],
      correct_index: q.correct_index,
      explanation: q.explanation || '',
    }));

    // Fetch latest student attempt if studentId provided
    let latestAttempt: any = null;
    if (studentId) {
      latestAttempt = await this.lessonAiAttemptRepository.findOne({
        where: { studentId, lessonId: lesson.id, organizationId: orgId },
        order: { createdAt: 'DESC' }
      });
    }

    return {
      success: true,
      found: true,
      hasAiData: true,
      data: {
        summary: aiRecord?.summary || '',
        quiz_pool: random5Questions,
        total_pool_count: fullQuizPool.length,
        backstory: Array.isArray(aiRecord?.backstory) ? aiRecord.backstory : [],
        key_takeaways: Array.isArray(aiRecord?.keyTakeaways) ? aiRecord.keyTakeaways : [],
        latest_attempt: latestAttempt ? {
          score: latestAttempt.score,
          totalQuestions: latestAttempt.totalQuestions,
          percentage: latestAttempt.percentage,
          completedAt: latestAttempt.completedAt,
        } : null,
      },
    };
  }

  async submitLessonAiQuiz(
    courseId: string,
    lessonId: string,
    organizationId: string,
    studentId: string,
    submitData: { answers: Array<{ questionId: string; selectedIndex: number; questionText?: string }> }
  ) {
    await assertAtaDeadlineNotExpired(this.lessonAiDataRepository.manager, organizationId, studentId);
    const aiRecord = await this.lessonAiDataRepository.findOne({
      where: { lessonId, organizationId },
    });

    const fullPool = Array.isArray(aiRecord?.quizPool) ? aiRecord.quizPool : [];
    const submittedAnswers = Array.isArray(submitData?.answers) ? submitData.answers : [];

    let score = 0;
    const detailedResults = submittedAnswers.map((sub) => {
      const q = fullPool.find((item: any) => 
        item.id === sub.questionId || 
        item.question === sub.questionText
      );

      const correctIndex = q ? q.correct_index : 0;
      const isCorrect = sub.selectedIndex === correctIndex;
      if (isCorrect) score += 1;

      return {
        questionId: sub.questionId,
        question: q?.question || sub.questionText || '',
        selectedIndex: sub.selectedIndex,
        correctIndex,
        isCorrect,
        explanation: q?.explanation || '',
      };
    });

    const totalQuestions = submittedAnswers.length || 5;
    const percentage = totalQuestions > 0 ? (score / totalQuestions) * 100 : 0;

    const attempt = this.lessonAiAttemptRepository.create({
      organizationId,
      courseId,
      lessonId,
      studentId,
      totalQuestions,
      score,
      percentage,
      answers: detailedResults,
      status: 'COMPLETED',
      completedAt: new Date(),
    });

    await this.lessonAiAttemptRepository.save(attempt);

    return {
      success: true,
      score,
      totalQuestions,
      percentage,
      passed: percentage >= 70,
      attemptId: attempt.id,
      completedAt: attempt.completedAt,
      answers: detailedResults,
    };
  }

  async bulkSyncCourseAiData(courseId: string, organizationId: string) {
    const lessons = await this.lessonRepository.find({
      where: { courseId, organizationId, isDeleted: false },
    });

    const fs = require('fs');
    const path = require('path');
    const possibleBasePaths = [
      path.resolve(process.cwd(), '../frontend_lms/newlms/newlms/public'),
      path.resolve(process.cwd(), 'public'),
      path.resolve(process.cwd(), 'public/uploads/aijsonfiles'),
      path.resolve(process.cwd(), '../public'),
      path.resolve(process.cwd(), '../public/uploads/aijsonfiles'),
      path.resolve(__dirname, '../../../../frontend_lms/newlms/newlms/public'),
      path.resolve(__dirname, '../../../../public'),
      path.resolve(__dirname, '../../../../public/uploads/aijsonfiles'),
      path.resolve(__dirname, '../../../public/uploads/aijsonfiles'),
      path.resolve('/var/www/backend/public/uploads/aijsonfiles'),
      path.resolve('/app/public/uploads/aijsonfiles'),
      path.resolve('/var/www/frontend/public'),
    ];

    let syncedCount = 0;
    const results: any[] = [];

    for (const lesson of lessons) {
      const videoUrl = (lesson.videoUrl || lesson.contentUrl || '').trim();
      let vimeoId = '';
      let hash = '';

      const matchWithSlash = videoUrl.match(/vimeo\.com\/(?:video\/)?(\d+)(?:\/|\?h=)([a-zA-Z0-9]+)/);
      if (matchWithSlash) {
        vimeoId = matchWithSlash[1];
        hash = matchWithSlash[2];
      } else {
        const matchOnlyNum = videoUrl.match(/(\d{6,})/);
        if (matchOnlyNum) vimeoId = matchOnlyNum[1];
        const matchHashParam = videoUrl.match(/[?&]h=([a-zA-Z0-9]+)/);
        if (matchHashParam) hash = matchHashParam[1];
      }

      if (!vimeoId) continue;

      let matchedFilePath: string | null = null;
      for (const basePath of possibleBasePaths) {
        if (!fs.existsSync(basePath)) continue;

        const courseDir = path.join(basePath, courseId);
        if (fs.existsSync(courseDir)) {
          const files = fs.readdirSync(courseDir);
          if (hash) {
            const found = files.find((f: string) => f.includes(vimeoId) && f.includes(hash) && f.endsWith('.json'));
            if (found) { matchedFilePath = path.join(courseDir, found); break; }
          }
          const found = files.find((f: string) => f.includes(vimeoId) && f.endsWith('.json'));
          if (found) { matchedFilePath = path.join(courseDir, found); break; }
        }

        const allDirs = fs.readdirSync(basePath);
        for (const d of allDirs) {
          const fullDir = path.join(basePath, d);
          if (fs.statSync(fullDir).isDirectory()) {
            const subFiles = fs.readdirSync(fullDir);
            if (hash) {
              const found = subFiles.find((f: string) => f.includes(vimeoId) && f.includes(hash) && f.endsWith('.json'));
              if (found) { matchedFilePath = path.join(fullDir, found); break; }
            }
            const found = subFiles.find((f: string) => f.includes(vimeoId) && f.endsWith('.json'));
            if (found) { matchedFilePath = path.join(fullDir, found); break; }
          }
        }
        if (matchedFilePath) break;
      }

      if (matchedFilePath && fs.existsSync(matchedFilePath)) {
        try {
          const fileContent = fs.readFileSync(matchedFilePath, 'utf8');
          const parsed = JSON.parse(fileContent);

          let existing = await this.lessonAiDataRepository.findOne({
            where: { lessonId: lesson.id, organizationId },
          });

          if (!existing) {
            existing = this.lessonAiDataRepository.create({
              organizationId: lesson.organizationId || organizationId,
              courseId,
              lessonId: lesson.id,
              vimeoVideoId: vimeoId,
              summary: parsed.summary || '',
              quizPool: Array.isArray(parsed.quiz_pool) ? parsed.quiz_pool : [],
              backstory: Array.isArray(parsed.backstory) ? parsed.backstory : [],
              keyTakeaways: Array.isArray(parsed.key_takeaways) ? parsed.key_takeaways : [],
            });
          } else {
            existing.summary = parsed.summary || existing.summary;
            existing.quizPool = Array.isArray(parsed.quiz_pool) ? parsed.quiz_pool : existing.quizPool;
            existing.backstory = Array.isArray(parsed.backstory) ? parsed.backstory : existing.backstory;
            existing.keyTakeaways = Array.isArray(parsed.key_takeaways) ? parsed.key_takeaways : existing.keyTakeaways;
            existing.vimeoVideoId = vimeoId;
          }

          await this.lessonAiDataRepository.save(existing);
          syncedCount++;
          results.push({ lessonTitle: lesson.title, file: path.basename(matchedFilePath), status: 'SYNCED' });
        } catch (err: any) {
          results.push({ lessonTitle: lesson.title, error: err.message, status: 'ERROR' });
        }
      }
    }

    return {
      success: true,
      totalLessons: lessons.length,
      syncedCount,
      results,
    };
  }
}
