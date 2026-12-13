// /api/branding — public read (the app and landing page theme themselves from it); admin write.
const express = require('express');
const { requireAuth, requireRole } = require('../auth');
const audit = require('../audit');
const branding = require('../branding');

const router = express.Router();
router.get('/', (_req, res) => { res.setHeader('Cache-Control', 'no-cache'); res.json({ ok: true, branding: branding.get() }); });
router.get('/logo', (_req, res) => {
  const l = branding.logo(); if (!l) return res.status(404).end();
  res.setHeader('Content-Type', l.type); res.setHeader('Cache-Control', 'public, max-age=3600'); res.setHeader('X-Content-Type-Options', 'nosniff');
  res.send(l.buffer);
});
router.put('/', requireAuth, requireRole('admin', 'ai-admin'), (req, res) => {
  try {
    const b = branding.update(req.body, req.user.id);
    audit.record(req.user.id, 'update', 'branding', null, { name: b.name, color: b.color, logo: b.hasLogo });
    res.json({ ok: true, branding: b });
  } catch (e) { res.status(e.status || 500).json({ ok: false, error: e.status ? e.message : 'Could not save branding' }); }
});
module.exports = router;
