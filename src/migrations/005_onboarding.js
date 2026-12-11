// Bulk onboarding: student enrollment details (roll no, department, year, section) and
// one-time set-password invite tokens (only a hash of the token is stored).
exports.up = (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS student_enrollment (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      roll_no TEXT UNIQUE,
      department TEXT,
      year INTEGER,
      section TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_enroll_class ON student_enrollment(department, year, section);
    CREATE TABLE IF NOT EXISTS onboarding_tokens (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL,
      used_at TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_onb_user ON onboarding_tokens(user_id);
  `);
};
