// Semester close-out: a closed semester is locked for marks changes; summaries are snapshotted at close.
exports.up = (db) => {
  const cols = db.prepare('PRAGMA table_info(semesters)').all().map((c) => c.name);
  if (cols.length) {
    if (!cols.includes('status')) db.exec("ALTER TABLE semesters ADD COLUMN status TEXT NOT NULL DEFAULT 'open'");
    if (!cols.includes('closed_at')) db.exec('ALTER TABLE semesters ADD COLUMN closed_at TEXT');
    if (!cols.includes('closed_by')) db.exec('ALTER TABLE semesters ADD COLUMN closed_by TEXT');
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS semester_summaries (
      semester_id TEXT NOT NULL REFERENCES semesters(id) ON DELETE CASCADE,
      student_id TEXT NOT NULL,
      sgpa REAL,
      credits REAL NOT NULL DEFAULT 0,
      backlogs INTEGER NOT NULL DEFAULT 0,
      attendance_pct REAL,
      standing TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (semester_id, student_id)
    );
    CREATE TABLE IF NOT EXISTS semester_reopen_log (
      id TEXT PRIMARY KEY,
      semester_id TEXT NOT NULL,
      reopened_by TEXT NOT NULL,
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
};
