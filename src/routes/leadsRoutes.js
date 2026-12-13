// /api/leads — public admission enquiry + admin pipeline (CRM).
const express = require('express');
const rateLimit = require('express-rate-limit');
const { requireAuth, requireRole } = require('../auth');
const leads = require('../leads');
const wa = require('../whatsapp');

const router = express.Router();
const wrap = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (e) { res.status(e.status || 500).json({ ok: false, error: e.status ? e.message : 'Request failed' }); if (!e.status) console.error('[leads]', e); }
};

const enquiryLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, limit: Number(process.env.ENQUIRY_MAX_PER_HOUR || 8), standardHeaders: true, legacyHeaders: false,
  message: { ok: false, error: 'Too many enquiries from this network. Please try again later.' },
});

// Public: no login needed. A hidden "website" field catches simple bots.
router.post('/enquiry', enquiryLimiter, wrap(async (req, res) => {
  if (req.body?.website) return res.json({ ok: true }); // honeypot
  const r = await leads.createEnquiry(req.body || {}, { ip: req.ip });
  const college = (process.env.WHATSAPP_COLLEGE_NUMBER || '').replace(/\D/g, '');
  res.status(201).json({ ok: true, message: 'Thank you! Our admissions team will contact you soon.', repeat: r.repeat,
    chatLink: college ? wa.waLink(college, 'Hi, I just submitted an admission enquiry.') : null });
}));

// Public: "Request a demo" from the landing page. Stored, and emailed to SALES_EMAIL (or ALERT_EMAIL) when email is set up.
const demoLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: Number(process.env.ENQUIRY_MAX_PER_HOUR || 8), standardHeaders: true, legacyHeaders: false,
  message: { ok: false, error: 'Too many requests from this network. Please try again later.' } });
router.post('/demo-request', demoLimiter, wrap(async (req, res) => {
  if (req.body?.website) return res.json({ ok: true }); // honeypot
  const { db } = require('../db'); const crypto = require('crypto');
  const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  const name = clip(req.body?.name, 100); const email = clip(req.body?.email, 150); const phone = clip(req.body?.phone, 30);
  if (name.length < 2) return res.status(400).json({ ok: false, error: 'Please enter your name.' });
  if (!email && !phone) return res.status(400).json({ ok: false, error: 'Please enter an email or phone number so we can reach you.' });
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ ok: false, error: 'Enter a valid email.' });
  const students = Number.isFinite(Number(req.body?.students)) && Number(req.body.students) > 0 ? Math.min(Math.floor(Number(req.body.students)), 1000000) : null;
  const row = { id: crypto.randomUUID(), organisation: clip(req.body?.organisation, 150), message: clip(req.body?.message, 1000) };
  db.prepare('INSERT INTO demo_requests (id, name, organisation, email, phone, students, message) VALUES (?,?,?,?,?,?,?)').run(row.id, name, row.organisation || null, email || null, phone || null, students, row.message || null);
  const to = process.env.SALES_EMAIL || process.env.ALERT_EMAIL;
  if (to) {
    try {
      const { sendEmail, isConfigured } = require('../email');
      if (isConfigured()) { const esc = (x) => String(x || '').replace(/[<>&]/g, ''); await sendEmail(to, 'New demo request', `<p><b>${esc(name)}</b> (${esc(row.organisation)})<br>Email: ${esc(email)} · Phone: ${esc(phone)} · Students: ${students || '-'}</p><p>${esc(row.message)}</p>`); }
    } catch (e) { console.error('[demo-request] email failed', e?.message); }
  }
  res.status(201).json({ ok: true, message: 'Thank you! We will contact you shortly to arrange your demo.' });
}));

const admin = [requireAuth, requireRole('admin', 'ai-admin')];
router.get('/demo-requests', ...admin, (_req, res) => res.json({ ok: true, requests: require('../db').db.prepare('SELECT * FROM demo_requests ORDER BY created_at DESC LIMIT 200').all() }));

router.get('/', ...admin, (req, res) => res.json({ ok: true, leads: leads.list({ stage: req.query.stage, q: req.query.q, dueOnly: req.query.due === '1' }), stages: leads.STAGES }));
router.get('/stats', ...admin, (_req, res) => res.json({ ok: true, stats: leads.stats() }));
router.get('/:id', ...admin, (req, res) => {
  const l = leads.detail(req.params.id);
  if (!l) return res.status(404).json({ ok: false, error: 'Lead not found' });
  res.json({ ok: true, lead: l });
});
router.patch('/:id', ...admin, wrap(async (req, res) => res.json({ ok: true, lead: leads.update(req.params.id, req.body || {}, req.user.id) })));

// Message a lead on WhatsApp: sends if they consented (cloud mode) or returns a click-to-chat link for staff.
router.post('/:id/whatsapp', ...admin, wrap(async (req, res) => {
  const l = leads.detail(req.params.id);
  if (!l) return res.status(404).json({ ok: false, error: 'Lead not found' });
  const text = String(req.body?.text || '').trim().slice(0, 1000);
  if (text.length < 2) return res.status(400).json({ ok: false, error: 'Write a message first.' });
  if (wa.getConfig().mode === 'link' || !l.whatsappConsent) {
    return res.json({ ok: true, status: 'link', link: wa.waLink(wa.normalizePhone(l.phone), text) });
  }
  const row = wa.ensureContactForPhone(l.phone, true);
  const r = await wa.sendToContact({ row, text, kind: 'lead-message', createdBy: req.user.id });
  leads.update(l.id, { note: `WhatsApp: ${text.slice(0, 200)}` }, req.user.id);
  res.json({ ok: r.ok, status: r.status, error: r.error });
}));

module.exports = router;
