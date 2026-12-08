// Versioned schema + data migrations.
//
// Tables are still created idempotently by their modules (CREATE TABLE IF NOT EXISTS), which is the
// "baseline" (migration 1). Everything that changes an existing schema or rewrites existing data lives
// in src/migrations/NNN_name.js as { version, name, up(db) } and is applied exactly once, in order,
// inside a transaction. The applied list (with checksums) is stored in schema_migrations and mirrored
// in PRAGMA user_version so tooling and backups can tell which schema a snapshot has.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { db } = require('./db');

db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  checksum TEXT NOT NULL,
  applied_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);

function loadMigrations(dir = path.join(__dirname, 'migrations')) {
  return fs.readdirSync(dir).filter((f) => /^\d+_.+\.js$/.test(f)).sort().map((f) => {
    const m = require(path.join(dir, f));
    return { version: Number(f.split('_')[0]), name: f.replace(/\.js$/, ''), up: m.up, source: m.up.toString() };
  });
}

const sum = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);

function status(migrations = loadMigrations()) {
  const applied = new Map(db.prepare('SELECT * FROM schema_migrations').all().map((r) => [r.version, r]));
  return migrations.map((m) => {
    const a = applied.get(m.version);
    return { version: m.version, name: m.name, applied: !!a, appliedAt: a?.applied_at || null, modified: a ? a.checksum !== sum(m.source) : false };
  });
}

function migrate({ migrations = loadMigrations(), log = console.log } = {}) {
  const applied = new Set(db.prepare('SELECT version FROM schema_migrations').all().map((r) => r.version));
  const ran = [];
  for (const m of migrations) {
    if (applied.has(m.version)) continue;
    db.exec('BEGIN');
    try {
      m.up(db);
      db.prepare('INSERT INTO schema_migrations (version, name, checksum) VALUES (?,?,?)').run(m.version, m.name, sum(m.source));
      db.exec('COMMIT');
      ran.push(m.name);
      log(`[migrate] applied ${m.name}`);
    } catch (e) {
      db.exec('ROLLBACK');
      throw new Error(`Migration ${m.name} failed and was rolled back: ${e.message}`);
    }
  }
  const latest = db.prepare('SELECT MAX(version) v FROM schema_migrations').get().v || 0;
  db.exec(`PRAGMA user_version = ${Number(latest)}`);
  return { ran, version: latest };
}

function currentVersion() {
  return db.prepare('SELECT MAX(version) v FROM schema_migrations').get().v || 0;
}

module.exports = { migrate, status, currentVersion, loadMigrations };

if (require.main === module) {
  require('dotenv').config();
  const s = status();
  console.table(s);
  if (process.argv.includes('--apply')) console.log(migrate());
}
