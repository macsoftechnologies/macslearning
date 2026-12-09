/**
 * Read-only report script for S2:
 * Lists students who have more than one program enrollment (courseId IS NULL).
 * Keep the earliest as the real one when reviewing.
 *
 * Usage: node scripts/report-duplicate-program-enrollments.js
 */
const mysql = require('mysql2/promise');

async function main() {
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USERNAME || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_DATABASE || 'cotr_lms',
  });

  const [dups] = await conn.execute(
    `SELECT e.studentId, u.fullName, u.email, e.programId, p.name AS programName,
            COUNT(*) AS totalProgramEnrollments,
            MIN(e.createdAt) AS earliestCreatedAt,
            MAX(e.createdAt) AS latestCreatedAt
     FROM enrollments e
     LEFT JOIN users u ON u.id = e.studentId
     LEFT JOIN programs p ON p.id = e.programId
     WHERE e.courseId IS NULL
     GROUP BY e.studentId, u.fullName, u.email, e.programId, p.name
     HAVING COUNT(*) > 1
     ORDER BY totalProgramEnrollments DESC`,
  );

  console.log(`Found ${dups.length} student+program pairs with duplicate program enrollments:`);
  console.table(dups);
  await conn.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
