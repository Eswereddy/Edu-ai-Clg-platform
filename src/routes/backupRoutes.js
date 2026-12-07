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

module.exports = router;
