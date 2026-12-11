// /api/documents — report card + hall ticket PDFs from real data, and public verification.
const express = require('express');
const rateLimit = require('express-rate-limit');
const { requireAuth, canAccessStudent } = require('../auth');
const audit = require('../audit');
const docs = require('../reportDocs');

const router = express.Router();
const verifyLimiter = rateLimit({ windowMs: 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false, message: { ok: false, error: 'Too many requests — slow down.' } });

router.get('/verify/:code', verifyLimiter, (req, res) => {
  const r = docs.verify(req.params.code);
  if (!r) return res.status(404).json({ ok: false, valid: false, error: 'No document found for this code' });
  res.json({ ok: true, ...r });
});

function target(req) {
  const sid = req.user.role === 'student' ? req.user.id : String(req.query.studentId || '');
  if (!sid) { const e = new Error('studentId is required'); e.status = 400; throw e; }
  if (!canAccessStudent(req.user, sid)) { const e = new Error('Not authorized'); e.status = 403; throw e; }
  return sid;
}
const send = (kind, fn) => async (req, res) => {
  try {
    const sid = target(req);
    const out = await fn(sid, req.user.id);
    audit.record(req.user.id, 'issue_document', kind, sid, { code: out.code });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`);
    res.setHeader('X-Verification-Code', out.code);
    res.send(out.buffer);
  } catch (e) { res.status(e.status || 500).json({ ok: false, error: e.status ? e.message : 'Could not generate the document' }); }
};
router.get('/report-card.pdf', requireAuth, send('report_card', docs.reportCard));
router.get('/hall-ticket.pdf', requireAuth, send('hall_ticket', docs.hallTicket));

module.exports = router;
