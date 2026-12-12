// /api/admin/system — enterprise operations for admins: schema version, audit-chain verification,
// and account erasure (right to be forgotten).
const express = require('express');
const { requireAuth, requireRole } = require('../auth');
const audit = require('../audit');
const migrations = require('../migrations');
const rights = require('../dataRights');
const { db } = require('../db');

const router = express.Router();
router.use(requireAuth, requireRole('admin', 'ai-admin'));

router.get('/schema', (_req, res) => {
  res.json({ ok: true, version: migrations.currentVersion(), migrations: migrations.status() });
});

// Live health numbers for the admin dashboard (latency, error rate, memory, DB size, backup state).
router.get('/metrics', (_req, res) => res.json({ ok: true, metrics: require('../monitor').snapshot() }));

router.get('/audit/verify', (_req, res) => res.json({ ok: true, chain: audit.verifyChain() }));

router.get('/backup-runs', (_req, res) => {
  res.json({ ok: true, runs: db.prepare('SELECT kind, ok, detail, created_at FROM backup_runs ORDER BY id DESC LIMIT 30').all() });
});

router.post('/users/:id/erase', (req, res) => {
  const id = String(req.params.id);
  if (id === req.user.id) return res.status(400).json({ ok: false, error: 'You cannot erase your own account.' });
  const target = db.prepare('SELECT role FROM users WHERE id=?').get(id);
  if (!target) return res.status(404).json({ ok: false, error: 'User not found' });
  if (['admin', 'ai-admin'].includes(target.role) && db.prepare("SELECT COUNT(*) c FROM users WHERE role IN ('admin','ai-admin') AND email NOT LIKE 'deleted-%'").get().c <= 1) {
    return res.status(400).json({ ok: false, error: 'Cannot erase the last admin.' });
  }
  const result = rights.eraseUser(id);
  audit.record(req.user.id, 'erase', 'user', id, { removed: result.removed });
  res.json(result);
});

module.exports = router;
