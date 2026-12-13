// Requests from the public landing page ("Request a demo").
exports.up = (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS demo_requests (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      organisation TEXT,
      email TEXT,
      phone TEXT,
      students INTEGER,
      message TEXT,
      status TEXT NOT NULL DEFAULT 'new',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
};
