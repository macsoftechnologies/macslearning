import { EntityManager } from 'typeorm';
import { v4 as uuidv4 } from 'uuid';

export async function logStudentActivity(
  manager: EntityManager,
  organizationId: string,
  studentId: string,
  activityType: string,
  title: string,
  details?: Record<string, any> | null,
  doneBy?: string | null,
): Promise<void> {
  if (!organizationId || !studentId || !activityType) return;
  try {
    await manager.query(
      `INSERT INTO student_activity_log (id, organizationId, studentId, activityType, title, details, doneBy)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        uuidv4(),
        organizationId,
        studentId,
        activityType,
        title,
        details ? JSON.stringify(details) : null,
        doneBy || null,
      ],
    );
  } catch {
    // Non-blocking audit trail
  }
}
