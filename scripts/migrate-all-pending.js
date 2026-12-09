require('dotenv').config();
const mysql = require('mysql2/promise');

async function addColumnIfMissing(conn, table, column, definition) {
  const [cols] = await conn.query(`DESCRIBE ${table}`);
  if (!cols.some((c) => c.Field === column)) {
    await conn.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    console.log(`Added ${table}.${column}`);
  }
}

async function appendEnumValueIfMissing(conn, table, column, newValue) {
  const [rows] = await conn.query(`SHOW COLUMNS FROM ${table} WHERE Field = ?`, [column]);
  const col = rows?.[0];
  if (!col) return;

  const typeStr = col.Type || '';
  if (!typeStr.toLowerCase().startsWith('enum(')) return;

  const matches = [...typeStr.matchAll(/'((?:[^'\\]|\\.)*)'/g)].map((m) => m[1]);
  if (matches.includes(newValue)) return;

  const updatedValues = [...matches, newValue].map((v) => `'${v.replace(/'/g, "\\'")}'`).join(',');
  const nullableSql = col.Null === 'YES' ? 'NULL' : 'NOT NULL';
  const defaultSql =
    col.Default !== null && col.Default !== undefined
      ? `DEFAULT '${String(col.Default).replace(/'/g, "\\'")}'`
      : col.Null === 'YES'
        ? 'DEFAULT NULL'
        : '';

  await conn.query(
    `ALTER TABLE ${table} MODIFY COLUMN ${column} ENUM(${updatedValues}) ${nullableSql} ${defaultSql}`,
  );
  console.log(`Appended '${newValue}' to ${table}.${column} (preserved: ${matches.join(', ')})`);
}

async function main() {
  const dbName = process.env.DB_DATABASE || process.env.DB_NAME || 'cotr_lms';
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USERNAME || process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: dbName,
  });
  console.log(`Connected to database: ${dbName}`);

  // Phase 3 & 6 & 5 (N1/L1)
  await addColumnIfMissing(conn, 'organizations', 'paymentConfig', 'JSON NULL');
  await conn.query('ALTER TABLE payments MODIFY COLUMN dummyPaymentId VARCHAR(255) NULL');
  await addColumnIfMissing(conn, 'payments', 'stripeSessionId', 'VARCHAR(255) NULL');
  await addColumnIfMissing(conn, 'payments', 'stripePaymentIntentId', 'VARCHAR(255) NULL');
  await appendEnumValueIfMissing(conn, 'attempts', 'status', 'AWAITING_GRADING');
  await appendEnumValueIfMissing(conn, 'users', 'interviewStatus', 'CONFIRMED');

  // Phase 4: Semesters, Rollover & Retakes
  await addColumnIfMissing(conn, 'semesters', 'semesterNumber', 'INT NULL');
  await addColumnIfMissing(conn, 'semesters', 'closedAt', 'DATETIME NULL');
  await addColumnIfMissing(conn, 'semesters', 'closedBy', 'VARCHAR(255) NULL');
  await addColumnIfMissing(conn, 'attempts', 'cycleRound', 'INT NOT NULL DEFAULT 1');
  await addColumnIfMissing(conn, 'offline_grades', 'cycleRound', 'INT NOT NULL DEFAULT 1');

  await conn.query(`
    CREATE TABLE IF NOT EXISTS student_semester_history (
      id VARCHAR(36) PRIMARY KEY,
      organizationId VARCHAR(255) NOT NULL,
      studentId VARCHAR(255) NOT NULL,
      programId VARCHAR(255) NOT NULL,
      semesterId VARCHAR(255) NOT NULL,
      cycleRound INT NOT NULL DEFAULT 1,
      semesterNumber INT NOT NULL DEFAULT 1,
      passedCourseIds LONGTEXT NULL,
      failedCourseIds LONGTEXT NULL,
      notTakenCourseIds LONGTEXT NULL,
      closedAt DATETIME NOT NULL,
      closedBy VARCHAR(255) NULL,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_ssh_student_prog (organizationId, studentId, programId)
    )
  `);

  await conn.query(`
    CREATE TABLE IF NOT EXISTS attempt_grants (
      id VARCHAR(36) PRIMARY KEY,
      organizationId VARCHAR(255) NOT NULL,
      studentId VARCHAR(255) NOT NULL,
      examId VARCHAR(255) NOT NULL,
      grantedBy VARCHAR(255) NOT NULL,
      reason VARCHAR(500) NULL,
      cycleRound INT NOT NULL DEFAULT 1,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_ag_lookup (organizationId, studentId, examId, cycleRound)
    )
  `);

  // Backfill semesters.semesterNumber per program where NULL
  const [semsToFill] = await conn.query(
    `SELECT id, organizationId, programId, name, term FROM semesters WHERE semesterNumber IS NULL ORDER BY createdAt ASC`,
  );
  const byProg = new Map();
  for (const s of semsToFill) {
    const k = `${s.organizationId}:${s.programId || ''}`;
    if (!byProg.has(k)) byProg.set(k, []);
    byProg.get(k).push(s);
  }
  let semFilled = 0;
  for (const list of byProg.values()) {
    list.sort((a, b) => {
      const nA = parseInt(String(a.name || a.term || '').replace(/\D/g, ''), 10) || 999;
      const nB = parseInt(String(b.name || b.term || '').replace(/\D/g, ''), 10) || 999;
      return nA - nB;
    });
    for (let i = 0; i < list.length; i++) {
      await conn.query(`UPDATE semesters SET semesterNumber = ? WHERE id = ?`, [i + 1, list[i].id]);
      semFilled++;
    }
  }
  if (semFilled > 0) console.log(`Backfilled semesters.semesterNumber rows: ${semFilled}`);

  // Phase 7 & M5: D.Min & Program Type (EXAM_BASED vs THESIS_BASED)
  await addColumnIfMissing(conn, 'programs', 'programType', "VARCHAR(50) NOT NULL DEFAULT 'EXAM_BASED'");
  await addColumnIfMissing(conn, 'programs', 'requiredModules', 'INT NULL');
  await conn.query(`UPDATE programs SET programType = 'EXAM_BASED' WHERE programType = 'COURSE_BASED'`);
  const [dminRes] = await conn.query(
    `UPDATE programs SET programType = 'THESIS_BASED' WHERE (name LIKE '%Doctor of Ministry%' OR name LIKE '%D.Min%' OR name LIKE '%DMin%') AND programType != 'THESIS_BASED'`,
  );
  if (dminRes.affectedRows > 0) console.log(`Backfilled D.Min programType rows: ${dminRes.affectedRows}`);

  // Phase 8: Discussions, Zoom, Activity Log
  await addColumnIfMissing(conn, 'threads', 'videoTimeSeconds', 'INT NULL');
  await addColumnIfMissing(conn, 'threads', 'isPrivate', 'TINYINT(1) NOT NULL DEFAULT 0');
  await addColumnIfMissing(conn, 'threads', 'isAnnouncement', 'TINYINT(1) NOT NULL DEFAULT 0');
  await addColumnIfMissing(conn, 'threads', 'isPinned', 'TINYINT(1) NOT NULL DEFAULT 0');
  await addColumnIfMissing(conn, 'threads', 'isLocked', 'TINYINT(1) NOT NULL DEFAULT 0');
  await addColumnIfMissing(conn, 'threads', 'isHidden', 'TINYINT(1) NOT NULL DEFAULT 0');
  await addColumnIfMissing(conn, 'subject_live_sessions', 'zoomMeetingId', 'VARCHAR(120) NULL');
  await addColumnIfMissing(conn, 'subject_live_sessions', 'zoomHostUrl', 'TEXT NULL');

  await conn.query(`
    CREATE TABLE IF NOT EXISTS student_activity_log (
      id VARCHAR(36) PRIMARY KEY,
      organizationId VARCHAR(255) NOT NULL,
      studentId VARCHAR(255) NOT NULL,
      activityType VARCHAR(100) NOT NULL,
      title VARCHAR(255) NOT NULL,
      details TEXT NULL,
      doneBy VARCHAR(255) NULL,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_sal_student (organizationId, studentId, createdAt)
    )
  `);
  // M4: Ensure exact columns exist even if table was previously created with different column names
  await addColumnIfMissing(conn, 'student_activity_log', 'activityType', "VARCHAR(100) NOT NULL DEFAULT ''");
  await addColumnIfMissing(conn, 'student_activity_log', 'title', "VARCHAR(255) NOT NULL DEFAULT ''");
  await addColumnIfMissing(conn, 'student_activity_log', 'details', 'TEXT NULL');
  await addColumnIfMissing(conn, 'student_activity_log', 'doneBy', 'VARCHAR(255) NULL');

  // Phase 9: region_configs.regionId
  await addColumnIfMissing(conn, 'region_configs', 'regionId', 'VARCHAR(255) NULL');
  const [rcRes] = await conn.query(`
    UPDATE region_configs rc
    JOIN regions r ON LOWER(TRIM(r.name)) = LOWER(TRIM(rc.regionName))
    SET rc.regionId = r.id
    WHERE rc.regionId IS NULL OR rc.regionId = ''
  `);
  if (rcRes.affectedRows > 0) console.log(`Backfilled region_configs.regionId rows: ${rcRes.affectedRows}`);

  console.log(`All migrations verified/applied on ${dbName}.`);
  await conn.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
