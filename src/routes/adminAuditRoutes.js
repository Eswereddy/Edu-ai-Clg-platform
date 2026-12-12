// /api/admin/audit — query the platform's audit trail. The underlying
// audit.recent() function (src/audit.js) already existed and was
// already called internally by many routes to *record* events; it just
// had no route exposing it for *reading*. This is that route — no
// change to audit.js itself. Admin-portal only.
const express = require('express');
const { requireAuth, requireRole } = require('../auth');
const audit = require('../audit');

const router = express.Router();
router.use(requireAuth, requireRole('admin', 'ai-admin'));

router.get('/', (req, res) => {
  const { entity, userId, action, limit, from, to } = req.query;
  const { db } = require('../db');
  const names = new Map(db.prepare('SELECT id, name, email, role FROM users').all().map((u) => [u.id, u]));
  const events = audit.recent({ entity, userId, action, limit, from, to }).map((e) => ({ ...e, userName: names.get(e.user_id)?.name || null, userRole: names.get(e.user_id)?.role || null }));
  res.json({ ok: true, events });
});

// Distinct actions/entities so the dashboard can offer filters.
router.get('/facets', (_req, res) => {
  const { db } = require('../db');
  res.json({
    ok: true,
    actions: db.prepare('SELECT DISTINCT action FROM audit_log ORDER BY action').all().map((r) => r.action),
    entities: db.prepare('SELECT DISTINCT entity FROM audit_log ORDER BY entity').all().map((r) => r.entity),
  });
});

// Re-computes the hash chain: proves no past event was edited or removed.
router.get('/verify', (_req, res) => {
  res.json({ ok: true, chain: audit.verifyChain() });
});

module.exports = router;
