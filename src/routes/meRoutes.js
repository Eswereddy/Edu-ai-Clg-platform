// /api/me/* — everything that belongs to one signed-in person: their own workspace
// (tasks, notes, pinned pages, display preferences), a daily check-in streak and
// their recent sign-ins. Each user can only ever read/write their own row.
const express = require('express');
const { db } = require('../db');
const { requireAuth } = require('../auth');
const rights = require('../dataRights');
const audit = require('../audit');

db.exec(`CREATE TABLE IF NOT EXISTS user_space (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  data TEXT NOT NULL DEFAULT '{}',
  streak_count INTEGER NOT NULL DEFAULT 0,
  streak_day TEXT,
  best_streak INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);

const MAX_BYTES = 256 * 1024;
const router = express.Router();
router.use(requireAuth);

const str = (v, n) => String(v ?? '').trim().slice(0, n);

function sanitizeSpace(input) {
  const s = input && typeof input === 'object' ? input : {};
  const tasks = (Array.isArray(s.tasks) ? s.tasks : []).slice(0, 200).map(t => ({
    id: str(t.id, 40) || String(Date.now()),
    text: str(t.text, 300),
    done: !!t.done,
    due: /^\d{4}-\d{2}-\d{2}$/.test(String(t.due || '')) ? t.due : '',
  })).filter(t => t.text);
  const notes = (Array.isArray(s.notes) ? s.notes : []).slice(0, 100).map(n => ({
    id: str(n.id, 40) || String(Date.now()),
    title: str(n.title, 120),
    body: str(n.body, 4000),
    at: str(n.at, 40),
  })).filter(n => n.title || n.body);
  const pinned = (Array.isArray(s.pinned) ? s.pinned : []).slice(0, 12).map(p => str(p, 60)).filter(Boolean);
  const p = s.prefs && typeof s.prefs === 'object' ? s.prefs : {};
  const prefs = {
    displayName: str(p.displayName, 60),
    startPage: str(p.startPage, 60),
    showQuote: p.showQuote !== false,
    quoteStyle: ['calm', 'energetic', 'wisdom'].includes(p.quoteStyle) ? p.quoteStyle : 'calm',
    favoriteQuotes: (Array.isArray(p.favoriteQuotes) ? p.favoriteQuotes : []).slice(0, 30).map(q => str(q, 300)).filter(Boolean),
  };
  return { tasks, notes, pinned, prefs };
}

function loadRow(userId) {
  return db.prepare('SELECT * FROM user_space WHERE user_id=?').get(userId);
}

router.get('/space', (req, res) => {
  const row = loadRow(req.user.id);
  let space = {};
  try { space = row ? JSON.parse(row.data) : {}; } catch { space = {}; }
  const logins = db.prepare(
    "SELECT method, ip_address, created_at FROM login_audit WHERE user_id=? AND success=1 ORDER BY created_at DESC LIMIT 11"
  ).all(req.user.id);
  res.json({
    ok: true,
    space: sanitizeSpace(space),
    streak: { count: row?.streak_count || 0, best: row?.best_streak || 0, day: row?.streak_day || null },
    // logins[0] is the current session; the one after it is "last time you were here"
    lastLogin: logins[1]?.created_at || null,
    recentLogins: logins.slice(0, 10),
    loginCount: db.prepare('SELECT COUNT(*) c FROM login_audit WHERE user_id=? AND success=1').get(req.user.id).c,
  });
});

router.put('/space', (req, res) => {
  const clean = sanitizeSpace(req.body?.space);
  const json = JSON.stringify(clean);
  if (Buffer.byteLength(json) > MAX_BYTES) return res.status(413).json({ ok: false, error: 'Workspace too large' });
  db.prepare(`INSERT INTO user_space (user_id, data) VALUES (?, ?)
              ON CONFLICT(user_id) DO UPDATE SET data=excluded.data, updated_at=datetime('now')`).run(req.user.id, json);
  res.json({ ok: true, space: clean });
});

// Daily check-in: the browser sends its own local calendar day so the streak follows the person's timezone.
router.post('/checkin', (req, res) => {
  const day = String(req.body?.day || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return res.status(400).json({ ok: false, error: 'day (YYYY-MM-DD) required' });
  const row = loadRow(req.user.id);
  let count = row?.streak_count || 0;
  const last = row?.streak_day || null;
  if (last !== day) {
    const prev = new Date(day + 'T00:00:00Z'); prev.setUTCDate(prev.getUTCDate() - 1);
    count = last === prev.toISOString().slice(0, 10) ? count + 1 : 1;
  }
  const best = Math.max(row?.best_streak || 0, count);
  db.prepare(`INSERT INTO user_space (user_id, streak_count, streak_day, best_streak) VALUES (?,?,?,?)
              ON CONFLICT(user_id) DO UPDATE SET streak_count=excluded.streak_count, streak_day=excluded.streak_day,
              best_streak=excluded.best_streak, updated_at=datetime('now')`).run(req.user.id, count, day, best);
  res.json({ ok: true, streak: { count, best, day } });
});

// My referral code / share link (growth: students bring friends to the admissions desk).
router.get('/referral', (req, res) => {
  const code = require('../leads').referralCodeFor(req.user.id);
  const base = (process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
  const link = `${base}/enquiry.html?ref=${code}`;
  const text = `Hi! I study at our college and love it. Check admissions here: ${link}`;
  res.json({ ok: true, code, link, whatsappShare: `https://wa.me/?text=${encodeURIComponent(text)}` });
});

// Download everything stored about me (portable JSON).
// Real attendance, marks (SGPA/CGPA) and fees for a student. Students see themselves; a parent sees a linked
// child (?studentId=, or automatically when they have exactly one); staff can pass any ?studentId.
router.get('/summary', (req, res) => {
  const { canAccessStudent } = require('../auth');
  const summary = require('../studentSummary');
  let id = req.query.studentId ? String(req.query.studentId) : null;
  let children;
  if (req.user.role === 'student') id = req.user.id;
  else if (req.user.role === 'parent') {
    children = require('../parentChildren').resolveChildrenIds(req.user).map((cid) => db.prepare('SELECT id, name FROM users WHERE id=?').get(cid)).filter(Boolean);
    if (!id && children.length) id = children[0].id;
  }
  if (!id) return res.status(400).json({ ok: false, error: 'studentId is required' });
  if (!canAccessStudent(req.user, id)) return res.status(403).json({ ok: false, error: 'Not authorized for this student' });
  const data = summary.summaryFor(id);
  if (!data) return res.status(404).json({ ok: false, error: 'Student not found' });
  res.json({ ok: true, ...data, children });
});

router.get('/export', (req, res) => {
  const out = rights.exportUser(req.user.id);
  if (!out) return res.status(404).json({ ok: false, error: 'Account not found' });
  audit.record(req.user.id, 'export', 'user', req.user.id);
  res.setHeader('Content-Disposition', 'attachment; filename="my-eduai-data.json"');
  res.json({ ok: true, ...out });
});

module.exports = router;
