// /api/state/college — shared college records (students, faculty, parents, fees, holidays, ...)
// stored in SQLite so every portal sees the same data and it survives restarts / backups.
//  - GET: any signed-in user. Staff get everything; students/parents get public collections
//    plus only their own rows.
//  - PUT: staff only, optimistic locking via baseVersion (409 on conflict).
const express = require('express');
const { db } = require('../db');
const { requireAuth, requireRole } = require('../auth');
const audit = require('../audit');

db.exec(`CREATE TABLE IF NOT EXISTS college_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  doc TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by TEXT
)`);

const STAFF = new Set(['faculty', 'admin', 'ai-admin']);
const PUBLIC_KEYS = ['holidays', 'announcements', 'semesters', 'documentCatalog'];
const STAFF_KEYS = ['students', 'faculty', 'parents', 'fees', 'documentRequests', 'midExams', 'adminFinance', 'attendanceLastSynced'];
const ALL_KEYS = new Set([...PUBLIC_KEYS, ...STAFF_KEYS]);
const MAX_BYTES = 4 * 1024 * 1024;

function readRow() {
  return db.prepare('SELECT doc, version, updated_at FROM college_state WHERE id=1').get();
}

function viewFor(user, doc) {
  if (STAFF.has(user.role)) return doc;
  const out = {};
  for (const k of PUBLIC_KEYS) if (doc[k] !== undefined) out[k] = doc[k];
  const students = Array.isArray(doc.students) ? doc.students : [];
  const email = String(user.email || '').toLowerCase();
  if (user.role === 'student') {
    out.students = students.filter(s => s.email && String(s.email).toLowerCase() === email);
  } else if (user.role === 'parent' && user.linkedStudentId) {
    out.students = students.filter(s => s.id === user.linkedStudentId);
    out.parents = (doc.parents || []).filter(p => p.email && String(p.email).toLowerCase() === email);
  }
  return out;
}

const router = express.Router();
router.use(requireAuth);

router.get('/college', (req, res) => {
  const row = readRow();
  if (!row) return res.json({ ok: true, version: 0, empty: true, data: {} });
  let doc = {};
  try { doc = JSON.parse(row.doc); } catch { /* corrupted: treat as empty */ }
  res.json({ ok: true, version: row.version, updatedAt: row.updated_at, data: viewFor(req.user, doc) });
});

router.put('/college', requireRole('faculty', 'admin', 'ai-admin'), (req, res) => {
  const data = req.body?.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return res.status(400).json({ ok: false, error: 'data object required' });
  }
  const clean = {};
  for (const k of Object.keys(data)) if (ALL_KEYS.has(k)) clean[k] = data[k];
  const json = JSON.stringify(clean);
  if (Buffer.byteLength(json) > MAX_BYTES) return res.status(413).json({ ok: false, error: 'College data too large' });

  const row = readRow();
  const current = row ? row.version : 0;
  const base = Number(req.body?.baseVersion ?? 0);
  if (base !== current) {
    return res.status(409).json({ ok: false, error: 'Data changed elsewhere; reload and retry.', version: current });
  }
  // Only admins may remove whole collections; faculty keep what they did not send.
  let merged = clean;
  if (row && req.user.role === 'faculty') {
    try { merged = { ...JSON.parse(row.doc), ...clean }; } catch { /* keep clean */ }
  }
  const next = current + 1;
  db.prepare(`INSERT INTO college_state (id, doc, version, updated_by) VALUES (1, ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET doc=excluded.doc, version=excluded.version, updated_at=datetime('now'), updated_by=excluded.updated_by`)
    .run(JSON.stringify(merged), next, req.user.id);
  audit.record(req.user.id, 'update', 'college_state', String(next));
  res.json({ ok: true, version: next });
});

module.exports = router;
