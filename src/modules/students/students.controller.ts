import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Body,
  UseGuards,
  Request,
  Query,
} from '@nestjs/common';
import { StudentsService } from './students.service';
import { EnrollmentService } from '../enrollment/enrollment.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { UpdateStudentDto, RejectStudentDto } from './dto/students.dto';
import { AuditService } from '../audit/audit.service';
import { PaginationQueryDto } from '../../common/dto/pagination.dto';

@Controller('students')
@UseGuards(JwtAuthGuard, RolesGuard)
export class StudentsController {
  constructor(
    private readonly studentsService: StudentsService,
    private readonly enrollmentService: EnrollmentService,
    private readonly auditService: AuditService,
  ) {}

  @Get('me/journey')
  @Roles('STUDENT')
  async getMyJourney(@Request() req: any) {
    return this.studentsService.getStudentJourney(
      req.user.organizationId,
      req.user.userId,
    );
  }

  @Get(':id/activity')
  @Roles('ORG_USER', 'FACULTY')
  async getStudentActivity(@Request() req: any, @Param('id') studentId: string) {
    return this.studentsService.getStudentJourney(
      req.user.organizationId,
      studentId,
    );
  }

  @Get(':id/enrollments')
  @Roles('ORG_USER', 'FACULTY', 'STUDENT')
  async getStudentEnrollments(
    @Request() req: any,
    @Param('id') studentId: string,
  ) {
    if (req.user.userType === 'STUDENT') {
      studentId = req.user.userId;
    }
    return this.enrollmentService.getStudentEnrollments(
      studentId,
      req.user.organizationId,
    );
  }

  @Get(':id/programs')
  @Roles('ORG_USER', 'FACULTY', 'STUDENT')
  async getStudentPrograms(
    @Request() req: any,
    @Param('id') studentId: string,
  ) {
    if (req.user.userType === 'STUDENT') {
      studentId = req.user.userId;
    }
    return this.enrollmentService.getStudentPrograms(
      studentId,
      req.user.organizationId,
    );
  }

  @Get()
  @Roles('ORG_USER')
  async getAllStudents(
    @Request() req: any,
    @Query() query: PaginationQueryDto,
  ) {
    return this.studentsService.getAllStudents(req.user.organizationId, query);
  }

  @Get('pending')
  @Roles('ORG_USER')
  async getPendingStudents(
    @Request() req: any,
    @Query() query: PaginationQueryDto,
  ) {
    return this.studentsService.getPendingStudents(
      req.user.organizationId,
      query,
    );
  }

  @Get(':id')
  @Roles('ORG_USER')
  async getStudentById(@Request() req: any, @Param('id') studentId: string) {
    return this.studentsService.getStudentById(
      studentId,
      req.user.organizationId,
    );
  }

  @Get(':id/details')
  @Roles('ORG_USER', 'FACULTY')
  async getStudentDetails(@Request() req: any, @Param('id') studentId: string) {
    const facultyId = req.user.userType === 'FACULTY' ? req.user.userId : undefined;
    return this.studentsService.getDetailedStudentById(
      studentId,
      req.user.organizationId,
      facultyId,
    );
  }

  @Patch(':id')
  @Roles('ORG_USER')
  async updateStudent(
    @Request() req: any,
    @Param('id') studentId: string,
    @Body() updateData: UpdateStudentDto,
  ) {
    return this.studentsService.updateStudent(
      studentId,
      req.user.organizationId,
      updateData,
    );
  }

  @Delete(':id')
  @Roles('ORG_USER')
  async deleteStudent(@Request() req: any, @Param('id') studentId: string) {
    return this.studentsService.deleteStudent(
      studentId,
      req.user.organizationId,
    );
  }

  @Patch(':id/schedule-interview')
  @Roles('ORG_USER')
  async scheduleInterview(
    @Request() req: any,
    @Param('id') studentId: string,
    @Body() interviewData: any,
  ) {
    const result = await this.studentsService.scheduleInterview(
      studentId,
      req.user.userId,
      interviewData,
      req.user.organizationId,
    );
    await this.auditService.createLog({
      actorId: req.user.userId,
      organizationId: req.user.organizationId,
      action: 'Student Interview Scheduled',
      targetId: studentId,
      metadata: { interviewData },
    });
    return result;
  }

  @Patch(':id/confirm-interview')
  @Roles('ORG_USER')
  async confirmInterview(
    @Request() req: any,
    @Param('id') studentId: string,
  ) {
    return await this.studentsService.confirmInterview(
      studentId,
      req.user.organizationId,
    );
  }

  @Patch(':id/approve')
  @Roles('ORG_USER')
  async approveStudent(
    @Request() req: any,
    @Param('id') studentId: string,
    @Body() approvalData?: any,
  ) {
    const result = await this.studentsService.approveStudent(
      studentId,
      req.user.userId,
      req.user.organizationId,
      approvalData,
    );
    await this.auditService.createLog({
      actorId: req.user.userId,
      organizationId: req.user.organizationId,
      action: 'Student Approved',
      targetId: result.student.id,
      metadata: { studentId: studentId, approvalData },
    });
    return result;
  }

  @Patch(':id/reject')
  @Roles('ORG_USER')
  async rejectStudent(
    @Request() req: any,
    @Param('id') studentId: string,
    @Body() rejectDto: RejectStudentDto,
  ) {
    const result = await this.studentsService.rejectStudent(
      studentId,
      req.user.userId,
      rejectDto.rejectionReason,
      req.user.organizationId,
    );
    await this.auditService.createLog({
      actorId: req.user.userId,
      organizationId: req.user.organizationId,
      action: 'Student Rejected',
      targetId: result.student.id,
      metadata: {
        studentEmail: result.student.email,
        reason: rejectDto.rejectionReason,
      },
    });
    return result;
  }
}

@Controller('students/public')
export class StudentsPublicController {
  constructor(private readonly studentsService: StudentsService) {}

  @Post('confirm-interview')
  async confirmInterviewByToken(@Body('token') token: string) {
    return this.studentsService.confirmInterviewByToken(token);
  }
}
