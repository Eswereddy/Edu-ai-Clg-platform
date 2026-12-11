// /api/onboarding — admin bulk onboarding + the public "set your password" link.
const express = require('express');
const rateLimit = require('express-rate-limit');
const { requireAuth, requireRole } = require('../auth');
const audit = require('../audit');
const ob = require('../onboarding');
const { sendEmail, isConfigured } = require('../email');

const router = express.Router();
const admin = [requireAuth, requireRole('admin', 'ai-admin')];
const fail = (res, e) => res.status(e.status || 500).json({ ok: false, error: e.status ? e.message : 'Something went wrong' });

const acceptLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false,
  message: { ok: false, error: 'Too many attempts — please wait and try again.' } });

router.post('/preview', ...admin, (req, res) => {
  try {
    const rows = ob.check(req.body?.rows);
    res.json({ ok: true, valid: rows.filter((r) => !r.problems.length).length, invalid: rows.filter((r) => r.problems.length).length, rows });
  } catch (e) { fail(res, e); }
});

router.post('/import', ...admin, async (req, res) => {
  try {
    const base = ob.baseOf(req);
    const results = ob.importRows(req.body?.rows, req.user.id);
    const wantEmail = req.body?.sendEmails === true && isConfigured();
    for (const r of results) {
      if (!r.ok) continue;
      r.setupLink = ob.link(base, r.setupToken); delete r.setupToken;
      if (r.parent) { r.parent.setupLink = ob.link(base, r.parent.setupToken); delete r.parent.setupToken; }
      if (wantEmail) {
        const mail = (to, name, l) => sendEmail(to, 'Set up your college account', `<p>Hello ${String(name).replace(/[<>&]/g, '')},</p><p>Your college account is ready. Choose your password here (link valid for 7 days):</p><p><a href="${l}">${l}</a></p>`);
        r.emailed = (await mail(r.email, r.name, r.setupLink)).ok;
        if (r.parent) r.parent.emailed = (await mail(r.parent.email, 'parent', r.parent.setupLink)).ok;
      }
    }
    audit.record(req.user.id, 'bulk_onboard', 'users', null, { created: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length });
    res.status(201).json({ ok: true, emailConfigured: isConfigured(), created: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results });
  } catch (e) { fail(res, e); }
});

router.post('/resend/:userId', ...admin, (req, res) => {
  try {
    const token = ob.resend(req.params.userId, req.user.id);
    audit.record(req.user.id, 'resend_setup_link', 'users', req.params.userId);
    res.json({ ok: true, setupLink: ob.link(ob.baseOf(req), token) });
  } catch (e) { fail(res, e); }
});

router.post('/accept', acceptLimiter, async (req, res) => {
  try { res.json({ ok: true, ...(await ob.acceptSetup(req.body?.token, req.body?.password)) }); } catch (e) { fail(res, e); }
});

module.exports = router;
