// Which classes a faculty member teaches. department is required; year/section left empty = all.
exports.up = (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS class_assignments (
      id TEXT PRIMARY KEY,
      faculty_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      department TEXT NOT NULL,
      year INTEGER,
      section TEXT,
      subject TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(faculty_id, department, year, section, subject)
    );
    CREATE INDEX IF NOT EXISTS idx_class_assign_fac ON class_assignments(faculty_id);
  `);
};
