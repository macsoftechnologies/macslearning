import {
  BadRequestException,
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Body,
  UseGuards,
  Request,
  UseInterceptors,
  UploadedFile,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { diskStorage } from 'multer';
import { extname } from 'path';
import { ContentService } from './content.service';
import { EnrollmentService } from '../enrollment/enrollment.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import {
  CreateModuleDto,
  CreateLessonDto,
  UpdateModuleDto,
  UpdateLessonDto,
} from './dto/content.dto';

const UPLOAD_MAX_SIZE_BYTES =
  (Number(process.env.UPLOAD_MAX_SIZE_MB) || 10) * 1024 * 1024;

@Controller('courses/:courseId/content')
@UseGuards(JwtAuthGuard, RolesGuard)
export class ContentController {
  constructor(
    private readonly contentService: ContentService,
    private readonly enrollmentService: EnrollmentService,
  ) {}

  @Post('modules')
  @Roles('ORG_USER', 'FACULTY')
  async createModule(
    @Request() req: any,
    @Param('courseId') courseId: string,
    @Body() moduleData: CreateModuleDto,
  ) {
    return this.contentService.createModule(
      req.user.organizationId,
      courseId,
      moduleData,
    );
  }

  @Get('modules')
  @Roles('ORG_USER', 'FACULTY', 'STUDENT')
  async getModules(@Request() req: any, @Param('courseId') courseId: string) {
    // Purposefully skipping enrollment check here so students can view the curriculum outline (module titles)
    return this.contentService.getModules(courseId, req.user.organizationId, req.user.userType);
  }

  @Post('modules/:moduleId/lessons')
  @Roles('ORG_USER', 'FACULTY')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: diskStorage({
        destination: './public/uploads',
        filename: (req, file, cb) => {
          const uniqueSuffix =
            Date.now() + '-' + Math.round(Math.random() * 1e9);
          cb(
            null,
            `${file.fieldname}-${uniqueSuffix}${extname(file.originalname)}`,
          );
        },
      }),
      limits: { fileSize: UPLOAD_MAX_SIZE_BYTES },
      fileFilter: (req, file, cb) => {
        const allowed = [
          '.pdf',
          '.doc',
          '.docx',
          '.ppt',
          '.pptx',
          '.xls',
          '.xlsx',
          '.csv',
          '.txt',
          '.zip',
          '.rar',
          '.jpg',
          '.jpeg',
          '.png',
          '.mp4',
          '.webm',
        ];
        const ext = extname(file.originalname).toLowerCase();
        if (!allowed.includes(ext)) {
          return cb(new BadRequestException('Unsupported file type'), false);
        }
        cb(null, true);
      },
    }),
  )
  async createLesson(
    @Request() req: any,
    @Param('courseId') courseId: string,
    @Param('moduleId') moduleId: string,
    @Body() lessonData: CreateLessonDto,
    @UploadedFile() file: Express.Multer.File,
  ) {
    if (file) {
      lessonData.contentUrl = `/uploads/${file.filename}`;
    }
    return this.contentService.createLesson(
      req.user.organizationId,
      courseId,
      moduleId,
      lessonData,
    );
  }

  @Get('modules/:moduleId/lessons')
  @Roles('ORG_USER', 'FACULTY', 'STUDENT')
  async getLessons(
    @Request() req: any,
    @Param('courseId') courseId: string,
    @Param('moduleId') moduleId: string,
  ) {
    if (req.user.userType === 'STUDENT') {
      await this.enrollmentService.verifyActiveEnrollment(
        req.user.organizationId,
        req.user.userId,
        courseId,
      );
    }
    return this.contentService.getLessons(
      courseId,
      moduleId,
      req.user.organizationId,
      req.user.userType,
    );
  }

  @Patch('modules/:moduleId')
  @Roles('ORG_USER', 'FACULTY')
  async updateModule(
    @Request() req: any,
    @Param('courseId') courseId: string,
    @Param('moduleId') moduleId: string,
    @Body() updateData: UpdateModuleDto,
  ) {
    return this.contentService.updateModule(
      req.user.organizationId,
      courseId,
      moduleId,
      updateData,
    );
  }

  @Delete('modules/:moduleId')
  @Roles('ORG_USER', 'FACULTY')
  async deleteModule(
    @Request() req: any,
    @Param('courseId') courseId: string,
    @Param('moduleId') moduleId: string,
  ) {
    return this.contentService.deleteModule(
      req.user.organizationId,
      courseId,
      moduleId,
    );
  }

  @Patch('modules/:moduleId/approve')
  @Roles('ORG_USER')
  async approveModule(
    @Request() req: any,
    @Param('courseId') courseId: string,
    @Param('moduleId') moduleId: string,
  ) {
    return this.contentService.updateModule(
      req.user.organizationId,
      courseId,
      moduleId,
      { contentStatus: 'PUBLISHED' },
    );
  }

  @Patch('modules/:moduleId/reject')
  @Roles('ORG_USER')
  async rejectModule(
    @Request() req: any,
    @Param('courseId') courseId: string,
    @Param('moduleId') moduleId: string,
    @Body('reason') reason: string,
  ) {
    return this.contentService.updateModule(
      req.user.organizationId,
      courseId,
      moduleId,
      { reviewNotes: reason },
    );
  }

  @Patch('modules/:moduleId/lessons/:lessonId')
  @Roles('ORG_USER', 'FACULTY')
  async updateLesson(
    @Request() req: any,
    @Param('courseId') courseId: string,
    @Param('moduleId') moduleId: string,
    @Param('lessonId') lessonId: string,
    @Body() updateData: UpdateLessonDto,
  ) {
    return this.contentService.updateLesson(
      req.user.organizationId,
      courseId,
      moduleId,
      lessonId,
      updateData,
    );
  }

  @Delete('modules/:moduleId/lessons/:lessonId')
  @Roles('ORG_USER', 'FACULTY')
  async deleteLesson(
    @Request() req: any,
    @Param('courseId') courseId: string,
    @Param('moduleId') moduleId: string,
    @Param('lessonId') lessonId: string,
  ) {
    return this.contentService.deleteLesson(
      req.user.organizationId,
      courseId,
      moduleId,
      lessonId,
    );
  }

  @Patch('modules/:moduleId/lessons/:lessonId/approve')
  @Roles('ORG_USER')
  async approveLesson(
    @Request() req: any,
    @Param('courseId') courseId: string,
    @Param('moduleId') moduleId: string,
    @Param('lessonId') lessonId: string,
  ) {
    return this.contentService.updateLesson(
      req.user.organizationId,
      courseId,
      moduleId,
      lessonId,
      { contentStatus: 'PUBLISHED' },
    );
  }

  @Patch('modules/:moduleId/lessons/:lessonId/reject')
  @Roles('ORG_USER')
  async rejectLesson(
    @Request() req: any,
    @Param('courseId') courseId: string,
    @Param('moduleId') moduleId: string,
    @Param('lessonId') lessonId: string,
    @Body('reason') reason: string,
  ) {
    return this.contentService.updateLesson(
      req.user.organizationId,
      courseId,
      moduleId,
      lessonId,
      { reviewNotes: reason },
    );
  }

  @Post('modules/:moduleId/lessons/:lessonId/video-quizzes')
  @Roles('ORG_USER', 'FACULTY')
  async createVideoQuiz(
    @Request() req: any,
    @Param('courseId') courseId: string,
    @Param('lessonId') lessonId: string,
    @Body() quizData: any,
  ) {
    return this.contentService.createVideoQuiz(
      req.user.organizationId,
      courseId,
      lessonId,
      quizData,
    );
  }

  @Get('modules/:moduleId/lessons/:lessonId/video-quizzes')
  @Roles('ORG_USER', 'FACULTY', 'STUDENT')
  async getVideoQuizzes(
    @Request() req: any,
    @Param('courseId') courseId: string,
    @Param('lessonId') lessonId: string,
  ) {
    if (req.user.userType === 'STUDENT') {
      await this.enrollmentService.verifyActiveEnrollment(
        req.user.organizationId,
        req.user.userId,
        courseId,
      );
    }
    return this.contentService.getVideoQuizzes(
      req.user.organizationId,
      courseId,
      lessonId,
    );
  }

  @Delete('modules/:moduleId/lessons/:lessonId/video-quizzes/:quizId')
  @Roles('ORG_USER', 'FACULTY')
  async deleteVideoQuiz(
    @Request() req: any,
    @Param('courseId') courseId: string,
    @Param('lessonId') lessonId: string,
    @Param('quizId') quizId: string,
  ) {
    return this.contentService.deleteVideoQuiz(
      req.user.organizationId,
      courseId,
      lessonId,
      quizId,
    );
  }

  @Post('modules/:moduleId/lessons/:lessonId/video-quizzes/:quizId/answers')
  @Roles('STUDENT')
  async submitVideoQuizAnswer(
    @Request() req: any,
    @Param('courseId') courseId: string,
    @Param('lessonId') lessonId: string,
    @Param('quizId') quizId: string,
    @Body() answer: any,
  ) {
    const studentId = req.user.userId || req.user._id || req.user.id;
    return this.contentService.submitVideoQuizAnswer(
      req.user.organizationId,
      studentId,
      courseId,
      lessonId,
      quizId,
      answer,
    );
  }

  @Get('modules/:moduleId/lessons/:lessonId/video-quizzes/answers')
  @Roles('ORG_USER', 'FACULTY')
  async getVideoQuizAnswers(
    @Request() req: any,
    @Param('courseId') courseId: string,
    @Param('lessonId') lessonId: string,
  ) {
    return this.contentService.getVideoQuizAnswers(
      req.user.organizationId,
      courseId,
      lessonId,
      req.user,
    );
  }

  @Get('modules/:moduleId/lessons/:lessonId/video-quizzes/my-answers')
  @Roles('STUDENT')
  async getMyVideoQuizAnswers(
    @Request() req: any,
    @Param('courseId') courseId: string,
    @Param('lessonId') lessonId: string,
  ) {
    return this.contentService.getMyVideoQuizAnswers(
      req.user.organizationId,
      req.user._id,
      courseId,
      lessonId,
    );
  }

  @Post('video-quizzes/answers/:answerId/grade')
  @Roles('ORG_USER', 'FACULTY')
  async gradeVideoQuizAnswer(
    @Request() req: any,
    @Param('answerId') answerId: string,
    @Body('marks') marks: number,
  ) {
    return this.contentService.gradeVideoQuizAnswer(
      req.user.organizationId,
      req.user._id || req.user.userId,
      answerId,
      marks,
      req.user,
    );
  }
  @Get('lessons/:lessonId/ai-data')
  @Roles('ORG_USER', 'FACULTY', 'STUDENT')
  async getLessonAiData(
    @Request() req: any,
    @Param('courseId') courseId: string,
    @Param('lessonId') lessonId: string,
  ) {
    return this.contentService.getLessonAiData(
      courseId,
      lessonId,
      req.user.organizationId,
      req.user.userId || req.user._id,
    );
  }

  @Post('lessons/:lessonId/ai-quiz/submit')
  @Roles('STUDENT')
  async submitLessonAiQuiz(
    @Request() req: any,
    @Param('courseId') courseId: string,
    @Param('lessonId') lessonId: string,
    @Body() body: any,
  ) {
    return this.contentService.submitLessonAiQuiz(
      courseId,
      lessonId,
      req.user.organizationId,
      req.user.userId || req.user._id,
      body,
    );
  }
  @Post('ai-data/bulk-sync')
  @Roles('ORG_USER', 'SUPER_ADMIN', 'FACULTY')
  async bulkSyncCourseAiData(
    @Request() req: any,
    @Param('courseId') courseId: string,
  ) {
    return this.contentService.bulkSyncCourseAiData(
      courseId,
      req.user.organizationId,
    );
  }
}
