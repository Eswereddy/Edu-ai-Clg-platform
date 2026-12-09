// /api/admin/clinic/* — campus clinic visit log (admin / ai-admin only), stored in SQLite.
const express = require('express');
const { db } = require('../db');
const { requireAuth, requireRole } = require('../auth');
const audit = require('../audit');
const { encrypt, decrypt } = require('../crypto');

db.exec(`CREATE TABLE IF NOT EXISTS clinic_visits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  visit_date TEXT NOT NULL,
  student TEXT NOT NULL,
  reason TEXT NOT NULL,
  action TEXT,
  follow_up INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_clinic_visits_date ON clinic_visits(visit_date);`);

const router = express.Router();
router.use(requireAuth, requireRole('admin', 'ai-admin'));

// student / reason / action are health data: encrypted at rest, decrypted only for admins here.
const map = r => ({ id: r.id, date: r.visit_date, student: decrypt(r.student), reason: decrypt(r.reason), action: decrypt(r.action) || '', followUp: !!r.follow_up });

router.get('/', (req, res) => {
  audit.record(req.user.id, 'read', 'clinic_visit', 'list');
  const rows = db.prepare('SELECT * FROM clinic_visits ORDER BY visit_date DESC, id DESC LIMIT 500').all();
  res.json({ ok: true, visits: rows.map(map) });
});

router.post('/', (req, res) => {
  const student = String(req.body?.student || '').trim().slice(0, 120);
  const reason = String(req.body?.reason || '').trim().slice(0, 300);
  const action = String(req.body?.action || '').trim().slice(0, 1000);
  if (!student || !reason) return res.status(400).json({ ok: false, error: 'Student and reason are required.' });
  const date = new Date().toISOString().slice(0, 10);
  const info = db.prepare('INSERT INTO clinic_visits (visit_date, student, reason, action, follow_up, created_by) VALUES (?,?,?,?,?,?)')
    .run(date, encrypt(student), encrypt(reason), encrypt(action) || '', req.body?.followUp ? 1 : 0, req.user.id);
  audit.record(req.user.id, 'create', 'clinic_visit', String(info.lastInsertRowid));
  res.status(201).json({ ok: true, visit: map(db.prepare('SELECT * FROM clinic_visits WHERE id=?').get(info.lastInsertRowid)) });
});

router.patch('/:id/resolve', (req, res) => {
  const r = db.prepare('UPDATE clinic_visits SET follow_up=0 WHERE id=?').run(Number(req.params.id));
  if (!r.changes) return res.status(404).json({ ok: false, error: 'Visit not found' });
  audit.record(req.user.id, 'update', 'clinic_visit', req.params.id);
  res.json({ ok: true });
});

module.exports = router;
