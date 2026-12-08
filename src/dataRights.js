// Data-subject rights: export everything stored about one account, and erase (anonymise) an account.
const crypto = require('crypto');
const { db } = require('./db');
const { decrypt, isEncrypted } = require('./crypto');

const SKIP_EXPORT = new Set(['audit_log', 'schema_migrations', 'backup_runs']);
const SECRET_COL = /password|hash|token|secret/i;

function ownedTables() {
  const out = [];
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) {
    const cols = db.prepare(`PRAGMA table_info("${name}")`).all().map((c) => c.name);
    if (cols.includes('user_id')) out.push({ name, cols });
  }
  return out;
}

function exportUser(userId) {
  const u = db.prepare('SELECT id, name, email, role, linked_student_id, created_at FROM users WHERE id=?').get(userId);
  if (!u) return null;
  const data = {};
  for (const { name, cols } of ownedTables()) {
    if (SKIP_EXPORT.has(name)) continue;
    const keep = cols.filter((c) => !SECRET_COL.test(c));
    const rows = db.prepare(`SELECT ${keep.map((c) => `"${c}"`).join(', ')} FROM "${name}" WHERE user_id = ?`).all(userId);
    if (rows.length) data[name] = rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, isEncrypted(v) ? decrypt(v) : v])));
  }
  const events = db.prepare('SELECT action, entity, entity_id, created_at, ip_address FROM audit_log WHERE user_id=? ORDER BY rowid DESC LIMIT 500').all(userId);
  return { exportedAt: new Date().toISOString(), account: u, data, activity: events };
}

/** Anonymises the account and deletes the person's own rows. Audit history is kept (it never contains secrets). */
function eraseUser(userId) {
  const u = db.prepare('SELECT id, role FROM users WHERE id=?').get(userId);
  if (!u) return null;
  const removed = {};
  db.exec('BEGIN');
  try {
    for (const { name } of ownedTables()) {
      if (name === 'login_audit' || SKIP_EXPORT.has(name)) continue;
      const r = db.prepare(`DELETE FROM "${name}" WHERE user_id = ?`).run(userId);
      if (r.changes) removed[name] = r.changes;
    }
    db.prepare('UPDATE login_audit SET email_attempted=NULL, ip_address=NULL, user_agent=NULL WHERE user_id=?').run(userId);
    db.prepare('UPDATE users SET name=?, email=?, password_hash=?, linked_student_id=NULL WHERE id=?')
      .run('Deleted user', `deleted-${userId}@erased.invalid`, `!erased:${crypto.randomBytes(16).toString('hex')}`, userId);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return { ok: true, removed };
}

module.exports = { exportUser, eraseUser };
