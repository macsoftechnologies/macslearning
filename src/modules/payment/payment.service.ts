import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Payment } from './entities/payment.entity';
import PDFDocument = require('pdfkit');
import * as fs from 'fs';
import * as path from 'path';
import { PaginationQueryDto } from '../../common/dto/pagination.dto';
import { createPaginatedResponse } from '../../common/utils/pagination.util';
import { User } from '../users/entities/user.entity';
import { Course } from '../courses/entities/course.entity';
import { Program } from '../programs/entities/program.entity';
import { Region } from '../regions/entities/region.entity';
import { encryptSecret, decryptSecret } from '../../common/utils/crypto.util';
import { verifyStripeWebhookSignature } from '../../common/utils/stripe.util';
import { logStudentActivity } from '../../common/utils/activity-log.util';

@Injectable()
export class PaymentService {
  constructor(
    @InjectRepository(Payment) private paymentRepository: Repository<Payment>,
  ) {}

  async getPaymentConfig(organizationId: string) {
    const rows = await this.paymentRepository.manager.query(
      `SELECT paymentConfig FROM organizations WHERE id = ? LIMIT 1`,
      [organizationId],
    );
    let cfg = rows?.[0]?.paymentConfig;
    if (typeof cfg === 'string') {
      try { cfg = JSON.parse(cfg); } catch { cfg = {}; }
    }
    cfg = cfg || {};
    return {
      provider: cfg.provider || 'DUMMY',
      stripePublishableKey: cfg.stripePublishableKey || '',
      hasStripeSecretKey: !!cfg.stripeSecretKeyEncrypted,
      hasStripeWebhookSecret: !!cfg.stripeWebhookSecretEncrypted,
      isTestOrganization: !!cfg.isTestOrganization,
    };
  }

  async updatePaymentConfig(
    organizationId: string,
    body: {
      provider?: 'STRIPE' | 'DUMMY';
      stripePublishableKey?: string;
      stripeSecretKey?: string;
      stripeWebhookSecret?: string;
      isTestOrganization?: boolean;
    },
  ) {
    const rows = await this.paymentRepository.manager.query(
      `SELECT paymentConfig FROM organizations WHERE id = ? LIMIT 1`,
      [organizationId],
    );
    let existing = rows?.[0]?.paymentConfig;
    if (typeof existing === 'string') {
      try { existing = JSON.parse(existing); } catch { existing = {}; }
    }
    existing = existing || {};

    const nextConfig: any = {
      ...existing,
      provider: body.provider || existing.provider || 'DUMMY',
      stripePublishableKey:
        body.stripePublishableKey !== undefined
          ? body.stripePublishableKey.trim()
          : existing.stripePublishableKey || '',
      isTestOrganization:
        body.isTestOrganization !== undefined
          ? !!body.isTestOrganization
          : !!existing.isTestOrganization,
    };

    if (body.stripeSecretKey && body.stripeSecretKey.trim()) {
      nextConfig.stripeSecretKeyEncrypted = encryptSecret(body.stripeSecretKey.trim());
    }
    if (body.stripeWebhookSecret && body.stripeWebhookSecret.trim()) {
      nextConfig.stripeWebhookSecretEncrypted = encryptSecret(body.stripeWebhookSecret.trim());
    }

    await this.paymentRepository.manager.query(
      `UPDATE organizations SET paymentConfig = ? WHERE id = ?`,
      [JSON.stringify(nextConfig), organizationId],
    );

    return this.getPaymentConfig(organizationId);
  }

  async handleStripeWebhook(rawBody: Buffer | string, signatureHeader: string) {
    let event: any;
    try {
      const text = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
      event = JSON.parse(text);
    } catch {
      throw new BadRequestException('Invalid webhook payload');
    }

    if (event?.type !== 'checkout.session.completed' && event?.type !== 'checkout.session.expired') {
      return { received: true, ignored: true };
    }

    const session = event.data?.object;
    const sessionId = session?.id;
    const organizationId = session?.metadata?.organizationId;
    if (!sessionId || !organizationId) {
      throw new BadRequestException('Missing session or organization metadata');
    }

    const orgRows = await this.paymentRepository.manager.query(
      `SELECT paymentConfig FROM organizations WHERE id = ? LIMIT 1`,
      [organizationId],
    );
    let cfg = orgRows?.[0]?.paymentConfig;
    if (typeof cfg === 'string') {
      try { cfg = JSON.parse(cfg); } catch { cfg = {}; }
    }
    const webhookSecret = decryptSecret(cfg?.stripeWebhookSecretEncrypted);
    if (!webhookSecret || !verifyStripeWebhookSignature(rawBody, signatureHeader, webhookSecret)) {
      throw new BadRequestException('Invalid Stripe webhook signature');
    }

    if (event.type === 'checkout.session.expired') {
      await this.paymentRepository.manager.transaction(async (tx) => {
        const payments = await tx.query(
          `SELECT id FROM payments WHERE stripeSessionId = ? AND organizationId = ? AND status = 'PENDING'`,
          [sessionId, organizationId],
        );
        if (payments.length > 0) {
          const paymentIds = payments.map((p: any) => p.id);
          await tx.query(
            `UPDATE payments SET status = 'FAILED' WHERE id IN (?)`,
            [paymentIds],
          );
          await tx.query(
            `DELETE FROM enrollments WHERE paymentId IN (?) AND organizationId = ? AND paymentStatus = 'PENDING'`,
            [paymentIds, organizationId],
          );
        }
      });
      return { received: true, expired: true, sessionId };
    }

    const paymentIntentId = session.payment_intent || null;
    const completedPayments: any[] = [];
    await this.paymentRepository.manager.transaction(async (tx) => {
      const payments = await tx.query(
        `SELECT id, studentId, courseId, programId, amount, currency FROM payments WHERE stripeSessionId = ? AND organizationId = ?`,
        [sessionId, organizationId],
      );
      if (payments.length > 0) {
        completedPayments.push(...payments);
        const paymentIds = payments.map((p: any) => p.id);
        await tx.query(
          `UPDATE payments SET status = 'COMPLETED', isPaid = 1, paidAt = ?, stripePaymentIntentId = ? WHERE id IN (?)`,
          [new Date(), paymentIntentId, paymentIds],
        );
        const updateRes: any = await tx.query(
          `UPDATE enrollments SET paymentStatus = 'PAID' WHERE paymentId IN (?) AND organizationId = ?`,
          [paymentIds, organizationId],
        );

        // Race-condition guard: if the student clicked Buy again before this webhook arrived and
        // the old PENDING enrollment was replaced/deleted, ensure ACTIVE PAID access is granted.
        if (!updateRes?.affectedRows || updateRes.affectedRows < payments.length) {
          const { v4: uuidv4 } = require('uuid');
          for (const p of payments) {
            if (!p.courseId) continue;
            const existing = await tx.query(
              `SELECT id, paymentStatus FROM enrollments WHERE organizationId = ? AND studentId = ? AND courseId = ? AND status = 'ACTIVE' LIMIT 1`,
              [organizationId, p.studentId, p.courseId],
            );
            if (existing.length > 0) {
              if (existing[0].paymentStatus !== 'PAID') {
                await tx.query(
                  `UPDATE enrollments SET paymentStatus = 'PAID', paymentId = ? WHERE id = ?`,
                  [p.id, existing[0].id],
                );
              }
            } else {
              await tx.query(
                `INSERT INTO enrollments (id, organizationId, studentId, courseId, programId, status, paymentStatus, source, paymentModel, paymentId, createdAt, updatedAt)
                 VALUES (?, ?, ?, ?, ?, 'ACTIVE', 'PAID', 'SELF_ENROLL', 'PAY_PER_COURSE', ?, NOW(), NOW())`,
                [uuidv4(), organizationId, p.studentId, p.courseId, p.programId || null, p.id],
              );
            }
          }
        }
      }
    });

    // A11: Log completed Stripe payments in student_activity_log
    for (const p of completedPayments) {
      await logStudentActivity(
        this.paymentRepository.manager,
        organizationId,
        p.studentId,
        'PAYMENT',
        `Paid ${p.currency || 'USD'} ${p.amount || 0} via Stripe`,
        { paymentId: p.id, courseId: p.courseId, programId: p.programId, sessionId },
        p.studentId,
      );
    }

    return { received: true, sessionId };
  }

  async getAllPayments(organizationId: string, queryDto: PaginationQueryDto) {
    const { page = 1, limit = 10, search, regionId } = queryDto;
    const skip = (page - 1) * limit;

    const queryBuilder = this.paymentRepository
      .createQueryBuilder('payment')
      .leftJoin(User, 'student', 'student.id = payment.studentId')
      .leftJoin(Region, 'region', 'region.id = student.regionId')
      .leftJoin(Course, 'course', 'course.id = payment.courseId')
      .leftJoin(Program, 'program', 'program.id = payment.programId')
      .where('payment.organizationId = :organizationId', { organizationId })
      .select([
        'payment.*',
        'student.id as student_id',
        'student.fullName as student_fullName',
        'student.email as student_email',
        'student.regionId as student_regionId',
        'region.name as student_regionName',
        'course.id as course_id',
        'course.title as course_title',
        'program.id as program_id',
        'program.name as program_name',
      ]);

    if (regionId) {
      queryBuilder.andWhere('student.regionId = :regionId', { regionId });
    }

    if (search) {
      queryBuilder.andWhere(
        '(payment.invoiceNumber LIKE :search OR payment.dummyPaymentId LIKE :search OR student.fullName LIKE :search OR student.email LIKE :search)',
        { search: `%${search}%` },
      );
    }

    const dataRaw = await queryBuilder
      .orderBy('payment.createdAt', 'DESC')
      .skip(skip)
      .take(limit)
      .getRawMany();
    const totalItems = await queryBuilder.getCount();

    const mappedData = dataRaw.map((d) => ({
      ...d,
      studentId: {
        _id: d.student_id,
        id: d.student_id,
        fullName: d.student_fullName,
        email: d.student_email,
        regionId: d.student_regionId,
        regionName: d.student_regionName,
      },
      regionName: d.student_regionName,
      courseId: { _id: d.course_id, id: d.course_id, title: d.course_title },
      programId: { _id: d.program_id, id: d.program_id, name: d.program_name },
    }));

    return createPaginatedResponse(mappedData, totalItems, page, limit);
  }

  async getSuperAdminPayments(queryDto: PaginationQueryDto) {
    const { page = 1, limit = 10, search } = queryDto;
    const skip = (page - 1) * limit;

    const queryBuilder = this.paymentRepository
      .createQueryBuilder('payment')
      .leftJoin(User, 'student', 'student.id = payment.studentId')
      .leftJoin(Course, 'course', 'course.id = payment.courseId')
      .leftJoin(Program, 'program', 'program.id = payment.programId')
      .select([
        'payment.*',
        'student.id as student_id',
        'student.fullName as student_fullName',
        'student.email as student_email',
        'course.id as course_id',
        'course.title as course_title',
        'program.id as program_id',
        'program.name as program_name',
      ]);

    if (search) {
      queryBuilder.andWhere(
        '(payment.invoiceNumber LIKE :search OR payment.dummyPaymentId LIKE :search)',
        { search: `%${search}%` },
      );
    }

    const dataRaw = await queryBuilder
      .orderBy('payment.createdAt', 'DESC')
      .skip(skip)
      .take(limit)
      .getRawMany();
    const totalItems = await queryBuilder.getCount();

    const mappedData = dataRaw.map((d) => ({
      ...d,
      studentId: {
        _id: d.student_id,
        id: d.student_id,
        fullName: d.student_fullName,
        email: d.student_email,
      },
      courseId: { _id: d.course_id, id: d.course_id, title: d.course_title },
      programId: { _id: d.program_id, id: d.program_id, name: d.program_name },
    }));

    return createPaginatedResponse(mappedData, totalItems, page, limit);
  }

  async getMyPayments(
    organizationId: string,
    studentId: string,
    queryDto: PaginationQueryDto,
  ) {
    const { page = 1, limit = 10, search } = queryDto;
    const skip = (page - 1) * limit;

    const queryBuilder = this.paymentRepository
      .createQueryBuilder('payment')
      .leftJoin(Course, 'course', 'course.id = payment.courseId')
      .leftJoin(Program, 'program', 'program.id = payment.programId')
      .where('payment.organizationId = :organizationId', { organizationId })
      .andWhere('payment.studentId = :studentId', { studentId })
      .select([
        'payment.*',
        'course.id as course_id',
        'course.title as course_title',
        'program.id as program_id',
        'program.name as program_name',
      ]);

    if (search) {
      queryBuilder.andWhere(
        '(payment.invoiceNumber LIKE :search OR payment.dummyPaymentId LIKE :search)',
        { search: `%${search}%` },
      );
    }

    const dataRaw = await queryBuilder
      .orderBy('payment.createdAt', 'DESC')
      .skip(skip)
      .take(limit)
      .getRawMany();
    const totalItems = await queryBuilder.getCount();

    const mappedData = dataRaw.map((d) => ({
      ...d,
      courseId: { _id: d.course_id, id: d.course_id, title: d.course_title },
      programId: { _id: d.program_id, id: d.program_id, name: d.program_name },
    }));

    return createPaginatedResponse(mappedData, totalItems, page, limit);
  }

  async generateInvoice(
    organizationId: string,
    userId: string,
    paymentId: string,
    userType: string = 'STUDENT',
  ) {
    const queryBuilder = this.paymentRepository
      .createQueryBuilder('payment')
      .leftJoin(User, 'student', 'student.id = payment.studentId')
      .leftJoin(Course, 'course', 'course.id = payment.courseId')
      .leftJoin(Program, 'program', 'program.id = payment.programId')
      .where('payment.id = :paymentId', { paymentId })
      .andWhere('payment.organizationId = :organizationId', { organizationId })
      .select([
        'payment.*',
        'student.id as student_id',
        'student.fullName as student_fullName',
        'student.email as student_email',
        'course.id as course_id',
        'course.title as course_title',
        'program.id as program_id',
        'program.name as program_name',
      ]);

    if (userType === 'STUDENT') {
      queryBuilder.andWhere('payment.studentId = :userId', { userId });
    }

    const paymentRaw = await queryBuilder.getRawOne();
    if (!paymentRaw) throw new NotFoundException('Payment not found');

    const payment = await this.paymentRepository.findOne({
      where: { id: paymentId, organizationId },
    });
    if (!payment) throw new NotFoundException('Payment not found');

    if (
      payment.invoiceGenerationStatus === 'GENERATED' &&
      payment.invoicePath
    ) {
      return payment;
    }

    const invoiceNumber = `INV-${Date.now()}`;
    const filename = `${invoiceNumber}.pdf`;
    const uploadsDir = path.join(
      process.cwd(),
      'public',
      'uploads',
      'invoices',
    );

    if (!fs.existsSync(uploadsDir)) {
      fs.mkdirSync(uploadsDir, { recursive: true });
    }

    const filePath = path.join(uploadsDir, filename);

    const doc = new PDFDocument({ margin: 50 });
    const stream = fs.createWriteStream(filePath);
    doc.pipe(stream);

    // Invoice Header
    doc.fontSize(25).text('Invoice', { align: 'right' });
    doc
      .fontSize(10)
      .text(`Invoice Number: ${invoiceNumber}`, { align: 'right' });
    doc.text(`Date: ${new Date().toLocaleDateString()}`, { align: 'right' });
    doc.moveDown(2);

    // Bill To
    doc.fontSize(14).text('Bill To:');
    doc.fontSize(10).text(paymentRaw.student_fullName);
    doc.text(paymentRaw.student_email);
    doc.moveDown(2);

    // Item Details
    doc.fontSize(14).text('Item Details:');
    if (paymentRaw.course_title) {
      doc.fontSize(10).text(`Course: ${paymentRaw.course_title}`);
    } else if (paymentRaw.program_name) {
      doc.fontSize(10).text(`Program: ${paymentRaw.program_name}`);
    } else {
      doc.fontSize(10).text('Item: Program / Semester Enrollment');
    }
    doc.text(`Amount: ${payment.currency} ${payment.amount}`);
    doc.moveDown(2);

    // Total
    doc.fontSize(16).text(`Total Paid: ${payment.currency} ${payment.amount}`, {
      align: 'right',
    });
    doc.end();

    await new Promise<void>((resolve, reject) => {
      stream.on('finish', () => resolve());
      stream.on('error', reject);
    });

    const invoicePath = `/uploads/invoices/${filename}`;

    payment.invoiceNumber = invoiceNumber;
    payment.invoicePath = invoicePath;
    payment.invoiceGenerationStatus = 'GENERATED';
    payment.invoiceGeneratedAt = new Date();

    return this.paymentRepository.save(payment);
  }
}
