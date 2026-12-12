// Tamper-evident audit trail. Every event stores the client IP/user agent and a SHA-256 hash that
// chains to the previous event, so editing or deleting a past row is detectable (verifyChain()).
// Fully additive: record()/recent() keep their original signatures.

const { db } = require('./db');
const crypto = require('crypto');
const requestContext = require('./requestContext');

db.exec(`
CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  action TEXT NOT NULL,
  entity TEXT NOT NULL,
  entity_id TEXT,
  meta_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_log(entity, entity_id);
CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_log(user_id);
`);
for (const [col, type] of [['ip_address', 'TEXT'], ['user_agent', 'TEXT'], ['prev_hash', 'TEXT'], ['hash', 'TEXT']]) {
  const has = db.prepare('PRAGMA table_info(audit_log)').all().some((c) => c.name === col);
  if (!has) db.exec(`ALTER TABLE audit_log ADD COLUMN ${col} ${type}`);
}

const insertStmt = db.prepare(
  'INSERT INTO audit_log (id, user_id, action, entity, entity_id, meta_json, created_at, ip_address, user_agent, prev_hash, hash) VALUES (?,?,?,?,?,?,?,?,?,?,?)'
);
const lastHashStmt = db.prepare('SELECT hash FROM audit_log WHERE hash IS NOT NULL ORDER BY rowid DESC LIMIT 1');

function digest(prev, f) {
  return crypto.createHash('sha256')
    .update(JSON.stringify([prev || '', f.id, f.user_id || null, f.action, f.entity, f.entity_id || null, f.meta_json || null, f.created_at, f.ip_address || null]))
    .digest('hex');
}

/** Record an audit event. Never throws — logging must not break the request. */
function record(userId, action, entity, entityId, meta) {
  try {
    const ctx = requestContext.get();
    const row = {
      id: crypto.randomUUID(),
      user_id: userId || null,
      action: String(action),
      entity: String(entity),
      entity_id: entityId != null ? String(entityId) : null,
      meta_json: meta ? JSON.stringify(meta) : null,
      created_at: new Date().toISOString().replace('T', ' ').slice(0, 19),
      ip_address: ctx.ip || null,
      user_agent: ctx.ua || null,
    };
    const prev = lastHashStmt.get()?.hash || null;
    const hash = digest(prev, row);
    insertStmt.run(row.id, row.user_id, row.action, row.entity, row.entity_id, row.meta_json, row.created_at, row.ip_address, row.user_agent, prev, hash);
  } catch (e) {
    console.error('[audit] failed to record event', e?.message || e);
  }
}

function recent({ entity, userId, action, limit = 100, from, to } = {}) {
  const cap = Math.max(1, Math.min(500, Number(limit) || 100));
  let sql = 'SELECT id, user_id, action, entity, entity_id, meta_json, created_at, ip_address, user_agent FROM audit_log WHERE 1=1';
  const params = [];
  if (entity) { sql += ' AND entity = ?'; params.push(entity); }
  if (userId) { sql += ' AND user_id = ?'; params.push(userId); }
  if (action) { sql += ' AND action = ?'; params.push(action); }
  if (from) { sql += ' AND created_at >= ?'; params.push(String(from)); }
  if (to) { sql += ' AND created_at < datetime(?, \'+1 day\')'; params.push(String(to)); }
  sql += ' ORDER BY rowid DESC LIMIT ?';
  params.push(cap);
  return db.prepare(sql).all(...params).map((r) => ({ ...r, meta: r.meta_json ? JSON.parse(r.meta_json) : null }));
}

/** Re-computes the whole hash chain. Rows written before the chain existed (hash NULL) are skipped. */
function verifyChain() {
  const rows = db.prepare('SELECT * FROM audit_log WHERE hash IS NOT NULL ORDER BY rowid ASC').all();
  let prev = null;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if ((r.prev_hash || null) !== prev || digest(prev, r) !== r.hash) {
      return { ok: false, checked: i, brokenAtId: r.id, brokenAt: r.created_at };
    }
    prev = r.hash;
  }
  return { ok: true, checked: rows.length, head: prev };
}

module.exports = { record, recent, verifyChain };
