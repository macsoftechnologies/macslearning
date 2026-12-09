/**
 * Read-only report script for X2:
 * Lists enrollments where source = 'ADMIN_ENROLL', paymentStatus = 'PAID', and paymentId IS NULL
 * so Admin can review any free enrollments created previously.
 *
 * Usage: node scripts/report-free-admin-enrollments.js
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

  const [rows] = await conn.execute(
    `SELECT e.id AS enrollmentId, e.organizationId, o.name AS orgName,
            e.studentId, u.fullName AS studentName, u.email AS studentEmail,
            e.programId, p.name AS programName, e.courseId, c.title AS courseTitle,
            e.batchId, e.status, e.paymentStatus, e.source, e.createdAt
     FROM enrollments e
     LEFT JOIN organizations o ON o.id = e.organizationId
     LEFT JOIN users u ON u.id = e.studentId
     LEFT JOIN programs p ON p.id = e.programId
     LEFT JOIN courses c ON c.id = e.courseId
     WHERE e.source = 'ADMIN_ENROLL'
       AND e.paymentStatus = 'PAID'
       AND e.paymentId IS NULL
     ORDER BY e.createdAt DESC`,
  );

  console.log(`Found ${rows.length} ADMIN_ENROLL PAID enrollments without paymentId:`);
  console.table(rows);
  await conn.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
