// Every official PDF (report card, hall ticket) is registered so it can be verified later by its code.
exports.up = (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS issued_documents (
      code TEXT PRIMARY KEY,
      doc_type TEXT NOT NULL,
      student_id TEXT NOT NULL,
      issued_by TEXT,
      content_hash TEXT NOT NULL,
      issued_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_issued_student ON issued_documents(student_id, doc_type);
  `);
};
