// Bulk onboarding of students, faculty and parents from an admin-supplied list.
// Accounts are created up front with an unusable password; each person gets a one-time link
// to choose their own password. Preview never writes; import is per-row, so one bad row never blocks the rest.
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { db } = require('./db');
const auth = require('./auth');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const MAX_ROWS = 500;
const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const bad = (m, s = 400) => Object.assign(new Error(m), { status: s });
const clean = (x, n = 120) => String(x == null ? '' : x).trim().slice(0, n);
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');

function normalise(r) {
  const role = clean(r.role || 'student', 20).toLowerCase();
  const year = r.year === '' || r.year == null ? null : Number(r.year);
  return {
    name: clean(r.name), email: clean(r.email, 200).toLowerCase(), role,
    rollNo: clean(r.rollNo, 40) || null, department: clean(r.department, 60) || null,
    year, section: clean(r.section, 20) || null, employeeId: clean(r.employeeId, 40) || null,
    parentEmail: clean(r.parentEmail, 200).toLowerCase() || null,
  };
}

function check(rows) {
  if (!Array.isArray(rows) || !rows.length) throw bad('rows must be a non-empty list');
  if (rows.length > MAX_ROWS) throw bad(`At most ${MAX_ROWS} rows per import`);
  const seenEmail = new Set(); const seenRoll = new Set();
  return rows.map((raw, i) => {
    const r = normalise(raw || {}); const problems = [];
    if (!r.name) problems.push('name missing');
    if (!EMAIL_RE.test(r.email)) problems.push('invalid email');
    if (!['student', 'faculty'].includes(r.role)) problems.push('role must be student or faculty');
    if (r.year !== null && !(Number.isInteger(r.year) && r.year >= 1 && r.year <= 6)) problems.push('year must be 1-6');
    if (r.parentEmail && !EMAIL_RE.test(r.parentEmail)) problems.push('invalid parent email');
    if (r.role === 'faculty' && r.parentEmail) problems.push('parentEmail only applies to students');
    if (seenEmail.has(r.email)) problems.push('duplicate email in file'); seenEmail.add(r.email);
    if (r.rollNo) { if (seenRoll.has(r.rollNo.toLowerCase())) problems.push('duplicate roll no in file'); seenRoll.add(r.rollNo.toLowerCase()); }
    if (!problems.length) {
      if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(r.email)) problems.push('account already exists');
      if (r.rollNo && db.prepare('SELECT 1 FROM student_enrollment WHERE roll_no = ?').get(r.rollNo)) problems.push('roll no already used');
      if (r.role === 'faculty' && r.employeeId && db.prepare('SELECT 1 FROM faculty_profiles WHERE employee_id = ?').get(r.employeeId)) problems.push('employee id already used');
    }
    return { row: i + 1, ...r, problems };
  });
}

function newToken(userId, createdBy) {
  const token = crypto.randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO onboarding_tokens (token_hash, user_id, expires_at, created_by) VALUES (?, ?, ?, ?)')
    .run(sha(token), userId, Date.now() + TOKEN_TTL_MS, createdBy || null);
  return token;
}
const unusablePw = () => bcrypt.hashSync(crypto.randomBytes(24).toString('hex'), 8);
const baseOf = (req) => (process.env.PUBLIC_BASE_URL || process.env.APP_BASE_URL || `${req.get('x-forwarded-proto') || req.protocol}://${req.get('x-forwarded-host') || req.get('host')}`).trim().replace(/\/+$/, '');
const link = (base, token) => `${base}/?setup=${token}`;

function importRows(rows, actorId) {
  const checked = check(rows);
  return checked.map((c) => {
    if (c.problems.length) return { row: c.row, email: c.email, ok: false, error: c.problems.join('; ') };
    try {
      const out = { row: c.row, email: c.email, name: c.name, role: c.role, ok: true };
      db.exec('BEGIN');
      try {
        const id = auth.uid();
        db.prepare('INSERT INTO users (id, name, email, password_hash, role) VALUES (?, ?, ?, ?, ?)').run(id, c.name, c.email, unusablePw(), c.role);
        if (c.role === 'student') {
          db.prepare('INSERT INTO student_enrollment (user_id, roll_no, department, year, section) VALUES (?, ?, ?, ?, ?)').run(id, c.rollNo, c.department, c.year, c.section);
        } else {
          db.prepare('INSERT INTO faculty_profiles (user_id, employee_id, department) VALUES (?, ?, ?)').run(id, c.employeeId, c.department);
        }
        out.userId = id; out.setupToken = newToken(id, actorId);
        if (c.parentEmail) {
          const ex = db.prepare('SELECT id, role, linked_student_id FROM users WHERE email = ?').get(c.parentEmail);
          if (!ex) {
            const pid = auth.uid();
            db.prepare('INSERT INTO users (id, name, email, password_hash, role, linked_student_id) VALUES (?, ?, ?, ?, ?, ?)')
              .run(pid, `Parent of ${c.name}`.slice(0, 120), c.parentEmail, unusablePw(), 'parent', id);
            out.parent = { email: c.parentEmail, userId: pid, setupToken: newToken(pid, actorId) };
          } else out.parentNote = ex.role === 'parent' ? 'parent account already exists (not re-linked)' : 'parent email belongs to a non-parent account — skipped';
        }
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      return out;
    } catch (e) { return { row: c.row, email: c.email, ok: false, error: e.message }; }
  });
}

// Public: exchange a valid, unused token for a chosen password and sign the person in.
async function acceptSetup(token, password) {
  const t = String(token || '');
  const row = db.prepare('SELECT * FROM onboarding_tokens WHERE token_hash = ?').get(sha(t));
  if (!row || row.used_at || row.expires_at < Date.now()) throw bad('This setup link is invalid or has expired. Ask your college admin to resend it.', 400);
  const pw = String(password || '');
  if (pw.length < 8 || pw.length > 200 || !/[A-Za-z]/.test(pw) || !/\d/.test(pw)) throw bad('Password must be at least 8 characters and include a letter and a number');
  const hash = await bcrypt.hash(pw, 10);
  const claimed = db.prepare("UPDATE onboarding_tokens SET used_at = datetime('now') WHERE token_hash = ? AND used_at IS NULL").run(sha(t));
  if (!claimed.changes) throw bad('This setup link has already been used.');
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, row.user_id);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(row.user_id);
  return { token: auth.issueToken ? auth.issueToken(user) : null, user: { id: user.id, name: user.name, email: user.email, role: user.role } };
}

// Self-service reset: one-hour token, replaces any unused ones.
function resetToken(userId) {
  db.prepare("UPDATE onboarding_tokens SET used_at = datetime('now') WHERE user_id = ? AND used_at IS NULL").run(userId);
  const token = crypto.randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO onboarding_tokens (token_hash, user_id, expires_at, created_by) VALUES (?, ?, ?, ?)').run(sha(token), userId, Date.now() + 60 * 60 * 1000, 'self-reset');
  return token;
}

function resend(userId, actorId) {
  const u = db.prepare('SELECT id, role FROM users WHERE id = ?').get(userId);
  if (!u) throw bad('User not found', 404);
  if (!['student', 'faculty', 'parent'].includes(u.role)) throw bad('Only student, faculty and parent accounts can be re-invited');
  db.prepare("UPDATE onboarding_tokens SET used_at = datetime('now') WHERE user_id = ? AND used_at IS NULL").run(userId);
  return newToken(userId, actorId);
}

module.exports = { check, importRows, acceptSetup, resetToken, resend, link, baseOf, MAX_ROWS };
