import { ForbiddenException } from '@nestjs/common';
import { EntityManager } from 'typeorm';

/**
 * S1: Enforces the ATA program deadline.
 * For ATA students (ataStatus === 'ATA'), if today is past the program enrollment's
 * expectedGraduationDate, blocks any write action while leaving viewing allowed.
 * NON-ATA students are not affected.
 */
export async function assertAtaDeadlineNotExpired(
  manager: EntityManager,
  organizationId: string,
  studentId: string,
  programId?: string | null,
): Promise<void> {
  if (!studentId || !organizationId) return;

  const userRows = await manager.query(
    `SELECT ataStatus, programId FROM users WHERE id = ? AND organizationId = ? AND isDeleted = 0 LIMIT 1`,
    [studentId, organizationId],
  );
  const student = userRows?.[0];
  if (!student || student.ataStatus !== 'ATA') return;

  const effectiveProgramId = programId || student.programId;
  let progEnrolls: any[] = [];
  if (effectiveProgramId) {
    progEnrolls = await manager.query(
      `SELECT expectedGraduationDate FROM enrollments
       WHERE organizationId = ? AND studentId = ? AND programId = ? AND courseId IS NULL
         AND status IN ('ACTIVE', 'COMPLETED')
       ORDER BY createdAt ASC LIMIT 1`,
      [organizationId, studentId, effectiveProgramId],
    );
  }
  if (!progEnrolls.length) {
    progEnrolls = await manager.query(
      `SELECT expectedGraduationDate FROM enrollments
       WHERE organizationId = ? AND studentId = ? AND courseId IS NULL
         AND status IN ('ACTIVE', 'COMPLETED')
       ORDER BY createdAt ASC LIMIT 1`,
      [organizationId, studentId],
    );
  }

  const expectedGrad = progEnrolls?.[0]?.expectedGraduationDate;
  if (!expectedGrad) return;

  const deadline = new Date(expectedGrad);
  if (Number.isNaN(deadline.getTime())) return;
  deadline.setHours(23, 59, 59, 999);

  if (new Date() > deadline) {
    throw new ForbiddenException(
      'Your program period has ended; you can view but not submit',
    );
  }
}
