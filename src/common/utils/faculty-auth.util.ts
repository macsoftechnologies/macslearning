import { ForbiddenException } from '@nestjs/common';
import { EntityManager } from 'typeorm';

function parseIdArray(val: any): string[] {
  if (!val) return [];
  if (Array.isArray(val)) return val.map(String);
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return val.split(',').map((s) => s.trim()).filter(Boolean);
    }
  }
  return [];
}

/**
 * Ensures a FACULTY user is assigned to the given course (via user.assignedCourses or course.instructorIds).
 * Admin roles (ORG_USER, SUPER_ADMIN) are always permitted.
 */
export async function assertFacultyCanGradeCourse(
  manager: EntityManager,
  organizationId: string,
  user: { userType?: string; userId?: string; id?: string; _id?: string },
  courseId: string,
): Promise<void> {
  if (!user || user.userType !== 'FACULTY') return;

  const facultyId = String(user.userId || user.id || user._id || '');
  if (!facultyId || !courseId) {
    throw new ForbiddenException('You are not assigned to grade this course');
  }

  const [userRows, courseRows] = await Promise.all([
    manager.query(
      `SELECT assignedCourses FROM users WHERE id = ? AND organizationId = ? AND isDeleted = 0 LIMIT 1`,
      [facultyId, organizationId],
    ),
    manager.query(
      `SELECT instructorIds FROM courses WHERE id = ? AND organizationId = ? AND isDeleted = 0 LIMIT 1`,
      [courseId, organizationId],
    ),
  ]);

  const assignedCourses = parseIdArray(userRows?.[0]?.assignedCourses);
  const instructorIds = parseIdArray(courseRows?.[0]?.instructorIds);

  const isAssigned =
    assignedCourses.includes(String(courseId)) ||
    instructorIds.includes(facultyId);

  if (!isAssigned) {
    throw new ForbiddenException('You are not assigned to grade this course');
  }
}

/**
 * Ensures a FACULTY user is assigned to evaluate a D.Min submission.
 * Checks record.courseId if present, otherwise checks if faculty teaches any course in record.programId.
 */
export async function assertFacultyCanEvaluateDMin(
  manager: EntityManager,
  organizationId: string,
  user: { userType?: string; userId?: string; id?: string; _id?: string },
  record: { courseId?: string | null; programId?: string | null },
): Promise<void> {
  if (!user || user.userType !== 'FACULTY') return;

  if (record.courseId) {
    return assertFacultyCanGradeCourse(manager, organizationId, user, record.courseId);
  }

  const facultyId = String(user.userId || user.id || user._id || '');
  if (!facultyId || !record.programId) {
    throw new ForbiddenException('You are not assigned to evaluate this thesis');
  }

  const [userRows, progCourses] = await Promise.all([
    manager.query(
      `SELECT assignedCourses FROM users WHERE id = ? AND organizationId = ? AND isDeleted = 0 LIMIT 1`,
      [facultyId, organizationId],
    ),
    manager.query(
      `SELECT DISTINCT c.id, c.instructorIds
       FROM courses c
       LEFT JOIN program_course_mappings pcm ON pcm.courseId = c.id
       WHERE c.organizationId = ? AND c.isDeleted = 0 AND (c.programId = ? OR pcm.programId = ?)`,
      [organizationId, record.programId, record.programId],
    ),
  ]);

  const assignedCourses = new Set(parseIdArray(userRows?.[0]?.assignedCourses));
  const isAssigned = (progCourses || []).some((c: any) => {
    if (assignedCourses.has(String(c.id))) return true;
    const instructors = parseIdArray(c.instructorIds);
    return instructors.includes(facultyId);
  });

  if (!isAssigned) {
    throw new ForbiddenException('You are not assigned to evaluate theses for this program');
  }
}
