// Admin visibility + manual trigger for the cloud database backup.
const express = require('express');
const { requireAuth, requireRole } = require('../auth');
const backup = require('../backup');

const router = express.Router();
router.use(requireAuth, requireRole('admin', 'ai-admin'));

router.get('/status', (_req, res) => res.json({ ok: true, backup: backup.status() }));

router.post('/run', async (_req, res) => {
  const result = await backup.runNow();
  res.status(result.ok === false ? 503 : 200).json({ ok: result.ok !== false, result, backup: backup.status() });
});

router.get('/restore-points', async (_req, res) => {
  try { res.json({ ok: true, points: await backup.restorePoints() }); }
  catch (e) { res.status(503).json({ ok: false, error: e.message }); }
});

router.post('/verify', async (_req, res) => {
  const result = await backup.verifyNow();
  res.status(result.ok ? 200 : 503).json({ ok: result.ok, result, backup: backup.status() });
});

module.exports = router;
