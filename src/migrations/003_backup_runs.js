// History of backup / verification runs shown in the admin Backup page.
exports.up = (db) => {
  db.exec(`CREATE TABLE IF NOT EXISTS backup_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,            -- snapshot | verify | restore-test
    ok INTEGER NOT NULL,
    detail TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
};
