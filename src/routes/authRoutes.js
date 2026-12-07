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

module.exports = router;
