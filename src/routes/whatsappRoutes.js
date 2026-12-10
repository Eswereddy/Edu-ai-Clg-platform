// /api/whatsapp — Meta webhook (public, signature-verified) + admin tools + each person's own opt-in.
const express = require('express');
const { requireAuth, requireRole } = require('../auth');
const wa = require('../whatsapp');
const audit = require('../audit');

const router = express.Router();
const wrap = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (e) { res.status(e.status || 500).json({ ok: false, error: e.status ? e.message : 'WhatsApp request failed' }); if (!e.status) console.error('[whatsapp]', e); }
};

// ---- Meta webhook -------------------------------------------------------
router.get('/webhook', (req, res) => {
  const cfg = wa.getConfig();
  if (cfg.verifyToken && req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === cfg.verifyToken) {
    return res.status(200).send(String(req.query['hub.challenge'] || ''));
  }
  res.sendStatus(403);
});

router.post('/webhook', wrap(async (req, res) => {
  const cfg = wa.getConfig();
  if (!wa.verifySignature(req.rawBody || Buffer.from(''), req.get('x-hub-signature-256'), cfg.appSecret)) return res.sendStatus(401);
  res.sendStatus(200); // acknowledge fast; Meta retries on slow replies
  wa.handleWebhookPayload(req.body).catch((e) => console.error('[whatsapp] webhook handling failed:', e.message));
}));

// ---- my own number / consent -------------------------------------------
router.get('/me', requireAuth, (req, res) => {
  const c = wa.getContactByUser(req.user.id);
  res.json({ ok: true, contact: c ? { phone: c.phone, optedIn: c.optedIn } : null, mode: wa.getConfig().mode });
});

router.put('/me', requireAuth, wrap(async (req, res) => {
  const optIn = req.body?.optIn === true;
  // Cloud mode: turning alerts on needs proof the person controls the number (WhatsApp code).
  if (optIn && wa.getConfig().mode === 'cloud') {
    const r = await wa.requestOptIn({ userId: req.user.id, phone: req.body?.phone });
    if (r.verified) return res.json({ ok: true, contact: { phone: r.contact.phone, optedIn: true }, welcome: null });
    return res.json({ ok: true, needsVerification: true, contact: { phone: r.contact.phone, optedIn: false } });
  }
  const c = wa.setContact({ userId: req.user.id, phone: req.body?.phone, optIn });
  let welcome = null;
  if (optIn) welcome = await wa.sendToUser({ userId: req.user.id, text: '✅ EduAI WhatsApp alerts are on. Reply HELP for commands, STOP to turn off.', kind: 'welcome' });
  res.json({ ok: true, contact: { phone: c.phone, optedIn: c.optedIn }, welcome: welcome?.status || null });
}));

router.post('/me/verify', requireAuth, wrap(async (req, res) => {
  const c = wa.confirmOptIn({ userId: req.user.id, code: req.body?.code });
  const welcome = await wa.sendToUser({ userId: req.user.id, text: '✅ EduAI WhatsApp alerts are on. Reply HELP for commands, STOP to turn off.', kind: 'welcome' });
  res.json({ ok: true, contact: { phone: c.phone, optedIn: c.optedIn }, welcome: welcome?.status || null });
}));

// ---- staff tools ----------------------------------------------------------
const staff = [requireAuth, requireRole('admin', 'ai-admin')];

router.get('/status', ...staff, (_req, res) => res.json({ ok: true, status: wa.stats(), lowAttendance: wa.lowAttendance().length }));
router.get('/messages', ...staff, (req, res) => {
  audit.record(req.user.id, 'read', 'whatsapp', 'messages');
  res.json({ ok: true, messages: wa.recentMessages(Number(req.query.limit) || 50) });
});

router.post('/broadcast', ...staff, wrap(async (req, res) => {
  res.json({ ok: true, result: await wa.broadcast({ audience: req.body?.audience, text: req.body?.text, createdBy: req.user.id }) });
}));
router.post('/alerts/attendance', ...staff, wrap(async (req, res) => {
  const threshold = Math.max(1, Math.min(100, Number(req.body?.threshold) || 75));
  const result = await wa.sendAttendanceAlerts({ threshold, createdBy: req.user.id });
  audit.record(req.user.id, 'alerts', 'whatsapp', 'attendance', result);
  res.json({ ok: true, result });
}));
router.post('/alerts/fees', ...staff, wrap(async (req, res) => {
  const result = await wa.sendFeeReminders({ createdBy: req.user.id });
  audit.record(req.user.id, 'alerts', 'whatsapp', 'fees', result);
  res.json({ ok: true, result });
}));

// ---- automation -----------------------------------------------------------
const auto = require('../whatsappAutomation');
router.get('/automation', ...staff, (_req, res) => res.json({ ok: true, mode: wa.getConfig().mode, automations: auto.list() }));
router.put('/automation/:key', ...staff, wrap(async (req, res) => {
  const a = auto.update(req.params.key, { enabled: req.body?.enabled, config: req.body?.config });
  audit.record(req.user.id, 'automation', 'whatsapp', req.params.key, { enabled: a.enabled, config: a.config });
  res.json({ ok: true, automation: a });
}));
router.post('/automation/run-now', ...staff, wrap(async (req, res) => {
  const result = await auto.runDue();
  audit.record(req.user.id, 'automation-run', 'whatsapp', 'run-now', result);
  res.json({ ok: true, result });
}));

module.exports = router;
