// WhatsApp: number ownership verification (OTP) and admin-configurable automations.
exports.up = (db) => {
  const cols = db.prepare("PRAGMA table_info(wa_contacts)").all().map((c) => c.name);
  if (cols.length && !cols.includes('verified_at')) db.exec('ALTER TABLE wa_contacts ADD COLUMN verified_at TEXT');
  db.exec(`
    CREATE TABLE IF NOT EXISTS wa_otps (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      code_hash TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      used INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_wa_otps_user ON wa_otps(user_id, created_at);
    CREATE TABLE IF NOT EXISTS wa_automation (
      key TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0,
      config TEXT NOT NULL DEFAULT '{}',
      last_run_at TEXT,
      last_result TEXT
    );
  `);
};
