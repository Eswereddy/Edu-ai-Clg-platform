const express = require('express');
const rateLimit = require('express-rate-limit');
const { registerUser, loginUser, requireAuth, requireRole, attachUserIfPresent, createInvite, listInvites, deleteInvite } = require('../auth');
const memory = require('../memory');

const router = express.Router();

// Brute-force protection. Failed logins are counted per IP+email so one
// attacker can't lock out a whole college behind a shared NAT, and
// successful logins don't consume the budget.
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: Number(process.env.LOGIN_MAX_FAILURES || 10),
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => `${req.ip}|${String(req.body?.email || '').trim().toLowerCase()}`,
  message: { ok: false, error: 'Too many failed login attempts — please wait 15 minutes and try again.' },
});
const registerLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: Number(process.env.REGISTER_MAX_PER_HOUR || 100),
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: 'Too many sign-ups from this network — please try again later.' },
});

router.post('/register', registerLimiter, attachUserIfPresent, async (req, res) => {
  try {
    const user = await registerUser({ ...(req.body || {}), actor: req.user });
    res.status(201).json({ ok: true, user });
  } catch (error) {
    res.status(error.status || 500).json({ ok: false, error: error.message || 'Registration failed' });
  }
});

router.post('/login', loginLimiter, async (req, res) => {
  try {
    const result = await loginUser(req.body || {});
    res.json({ ok: true, ...result });
  } catch (error) {
    res.status(error.status || 500).json({ ok: false, error: error.message || 'Login failed' });
  }
});

// --- Staff invites (admin only): approve an email for faculty/admin/ai-admin ---
router.get('/invites', requireAuth, requireRole('admin', 'ai-admin'), (_req, res) => {
  res.json({ ok: true, invites: listInvites() });
});
router.post('/invites', requireAuth, requireRole('admin', 'ai-admin'), (req, res) => {
  try {
    res.status(201).json({ ok: true, invite: createInvite({ email: req.body?.email, role: req.body?.role, createdBy: req.user.id }) });
  } catch (error) {
    res.status(error.status || 500).json({ ok: false, error: error.message });
  }
});
router.delete('/invites/:email', requireAuth, requireRole('admin', 'ai-admin'), (req, res) => {
  deleteInvite(req.params.email);
  res.json({ ok: true });
});

router.get('/me', requireAuth, (req, res) => {
  res.json({ ok: true, user: req.user });
});

// --- Memory controls (per logged-in user) ---
router.get('/memory', requireAuth, (req, res) => {
  const role = String(req.query.role || req.user.role);
  res.json({ ok: true, history: memory.getHistory(req.user.id, role), facts: memory.getFacts(req.user.id) });
});

router.delete('/memory', requireAuth, (req, res) => {
  const role = String(req.query.role || req.user.role);
  memory.clearMemory(req.user.id, role);
  res.json({ ok: true });
});

router.post('/memory/facts', requireAuth, (req, res) => {
  const fact = String(req.body?.fact || '').trim();
  if (!fact) return res.status(400).json({ ok: false, error: '"fact" is required' });
  res.status(201).json({ ok: true, fact: memory.addFact(req.user.id, fact) });
});

router.delete('/memory/facts/:id', requireAuth, (req, res) => {
  memory.deleteFact(req.user.id, req.params.id);
  res.json({ ok: true });
});

// ---- Password recovery & change ----
// Forgot password: always answers the same way (no account enumeration). If the account exists and email
// is configured, a one-hour single-use link is emailed; the link opens the "set your password" screen.
const forgotLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, limit: Number(process.env.FORGOT_MAX_PER_HOUR || 5), standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => `${req.ip}|${String(req.body?.email || '').trim().toLowerCase()}`,
  message: { ok: false, error: 'Too many reset requests — please try again later.' },
});
router.post('/forgot', forgotLimiter, async (req, res) => {
  const generic = { ok: true, message: 'If an account exists for that email, a reset link has been sent. Links expire in 1 hour.' };
  try {
    const { db } = require('../db');
    const ob = require('../onboarding');
    const { sendEmail, isConfigured } = require('../email');
    const email = String(req.body?.email || '').trim().toLowerCase();
    const u = email && db.prepare('SELECT id, name, role FROM users WHERE email = ?').get(email);
    if (u && isConfigured()) {
      const token = ob.resetToken(u.id);
      const link = ob.link(ob.baseOf(req), token);
      await sendEmail(email, 'Reset your college account password', `<p>Hello ${String(u.name || '').replace(/[<>&]/g, '')},</p><p>Use this link to choose a new password (valid for 1 hour, one use):</p><p><a href="${link}">${link}</a></p><p>If you didn't ask for this, you can ignore this email.</p>`);
    }
  } catch (e) { console.error('[auth] forgot failed', e?.message || e); }
  res.json(generic);
});

router.post('/change-password', requireAuth, async (req, res) => {
  try {
    const { db } = require('../db');
    const bcrypt = require('bcryptjs');
    const cur = String(req.body?.currentPassword || ''); const next = String(req.body?.newPassword || '');
    const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
    if (!row || !(await bcrypt.compare(cur, row.password_hash))) return res.status(400).json({ ok: false, error: 'Current password is incorrect' });
    if (next.length < 8 || next.length > 200 || !/[A-Za-z]/.test(next) || !/\d/.test(next)) return res.status(400).json({ ok: false, error: 'New password must be at least 8 characters and include a letter and a number' });
    if (next === cur) return res.status(400).json({ ok: false, error: 'New password must be different from the current one' });
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await bcrypt.hash(next, 10), req.user.id);
    require('../audit').record(req.user.id, 'change_password', 'users', req.user.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, error: 'Could not change password' }); }
});

module.exports = router;
