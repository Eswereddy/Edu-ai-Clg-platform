// Staff entry of the college's real records: class roster, bulk attendance, bulk marks, fee ledger.
// Everything here writes to the same tables that students, parents, reports and the WhatsApp bot read.
const express = require('express');
const { db } = require('../db');
const { uid, requireAuth, requireRole } = require('../auth');
const audit = require('../audit');
const v = require('../validate');

const router = express.Router();
const staff = [requireAuth, requireRole('faculty', 'admin', 'ai-admin')];
const adminOnly = [requireAuth, requireRole('admin', 'ai-admin')];
const STATUSES = ['present', 'absent', 'late'];
const MAX_ROWS = 500;

const wrap = (fn) => (req, res) => {
  try { fn(req, res); } catch (e) { res.status(e.status || 500).json({ ok: false, error: e.status ? e.message : 'Something went wrong' }); }
};
const studentIds = (rows) => {
  if (!Array.isArray(rows) || !rows.length) throw v.bad('records must be a non-empty list');
  if (rows.length > MAX_ROWS) throw v.bad(`At most ${MAX_ROWS} records per save`);
  const ids = [...new Set(rows.map((r) => String(r?.studentId || '')))];
  if (ids.length !== rows.length) throw v.bad('Each student can appear only once');
  const found = db.prepare(`SELECT id FROM users WHERE role='student' AND id IN (${ids.map(() => '?').join(',')})`).all(...ids).map((r) => r.id);
  const missing = ids.filter((i) => !found.includes(i));
  if (missing.length) throw v.bad(`Unknown student id: ${missing[0]}`, 404);
};
// Faculty teaching assignments narrow what a faculty member can see and change.
// A faculty member with NO assignments yet is unrestricted (so nothing breaks before an admin sets them up);
// admins are never restricted. Empty year/section on an assignment means "all".
function scopeFor(user) {
  if (user.role !== 'faculty') return null;
  const rows = db.prepare('SELECT department, year, section FROM class_assignments WHERE faculty_id = ?').all(user.id);
  return rows.length ? rows : null;
}
function scopeSql(scope, alias = 'e') {
  if (!scope) return { sql: '', args: [] };
  const parts = []; const args = [];
  for (const a of scope) {
    let p = `${alias}.department = ?`; args.push(a.department);
    if (a.year != null) { p += ` AND ${alias}.year = ?`; args.push(a.year); }
    if (a.section) { p += ` AND ${alias}.section = ?`; args.push(a.section); }
    parts.push(`(${p})`);
  }
  return { sql: ` AND (${parts.join(' OR ')})`, args };
}
function requireInScope(user, ids) {
  const scope = scopeFor(user); if (!scope) return;
  const sc = scopeSql(scope);
  const ok = new Set(db.prepare(`SELECT e.user_id FROM student_enrollment e WHERE e.user_id IN (${ids.map(() => '?').join(',')})${sc.sql}`).all(...ids, ...sc.args).map((r) => r.user_id));
  const out = ids.find((i) => !ok.has(i));
  if (out) throw v.bad('One or more students are outside your assigned classes', 403);
}
const tx = (fn) => { db.exec('BEGIN'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };

router.get('/roster', ...staff, wrap((req, res) => {
  const q = `%${String(req.query.q || '').trim().toLowerCase()}%`;
  const where = ["u.role='student'", '(lower(u.name) LIKE ? OR lower(u.email) LIKE ? OR lower(COALESCE(e.roll_no, \'\')) LIKE ?)']; const args = [q, q, q];
  if (req.query.department) { where.push('e.department = ?'); args.push(String(req.query.department)); }
  if (req.query.year) { where.push('e.year = ?'); args.push(Number(req.query.year)); }
  if (req.query.section) { where.push('e.section = ?'); args.push(String(req.query.section)); }
  const sc = scopeSql(scopeFor(req.user)); args.push(...sc.args);
  const rows = db.prepare(`SELECT u.id, u.name, u.email, e.roll_no AS rollNo, e.department, e.year, e.section
    FROM users u LEFT JOIN student_enrollment e ON e.user_id = u.id WHERE ${where.join(' AND ')}${sc.sql} ORDER BY COALESCE(e.roll_no, u.name), u.name LIMIT 1000`).all(...args);
  res.json({ ok: true, students: rows });
}));

// Existing marks for one subject/day so the sheet can be pre-filled and edited.
router.get('/attendance', ...staff, wrap((req, res) => {
  const subject = v.text(req.query.subject, 'subject', { max: 120, required: true });
  const date = v.isoDate(req.query.date, 'date');
  const sc = scopeSql(scopeFor(req.user));
  const rows = sc.sql
    ? db.prepare(`SELECT a.student_id AS studentId, a.status FROM attendance a JOIN student_enrollment e ON e.user_id = a.student_id WHERE a.subject=? AND a.date=?${sc.sql}`).all(subject, date, ...sc.args)
    : db.prepare('SELECT student_id AS studentId, status FROM attendance WHERE subject=? AND date=?').all(subject, date);
  res.json({ ok: true, records: rows });
}));

router.post('/attendance', ...staff, wrap((req, res) => {
  const subject = v.text(req.body?.subject, 'subject', { max: 120, required: true });
  const date = v.isoDate(req.body?.date, 'date');
  if (date > new Date(Date.now() + 86400000).toISOString().slice(0, 10)) throw v.bad('Attendance cannot be marked for a future date');
  const records = req.body?.records;
  studentIds(records);
  requireInScope(req.user, records.map((r) => r.studentId));
  for (const r of records) v.oneOf(r.status, 'status', STATUSES);
  const find = db.prepare('SELECT id FROM attendance WHERE student_id=? AND subject=? AND date=? ORDER BY created_at LIMIT 1');
  const upd = db.prepare('UPDATE attendance SET status=?, marked_by=? WHERE id=?');
  const ins = db.prepare('INSERT INTO attendance (id, student_id, subject, date, status, marked_by) VALUES (?,?,?,?,?,?)');
  let created = 0; let updated = 0;
  tx(() => {
    for (const r of records) {
      const ex = find.get(r.studentId, subject, date);
      if (ex) { upd.run(r.status, req.user.id, ex.id); updated += 1; }
      else { ins.run(uid(), r.studentId, subject, date, r.status, req.user.id); created += 1; }
    }
  });
  audit.record(req.user.id, 'bulk-attendance', 'attendance', `${subject}@${date}`, { created, updated });
  res.json({ ok: true, created, updated });
}));

router.post('/grades', ...staff, wrap((req, res) => {
  const subject = v.text(req.body?.subject, 'subject', { max: 120, required: true });
  const examType = v.text(req.body?.examType, 'examType', { max: 60, required: true });
  const term = v.text(req.body?.term, 'term', { max: 60 }) || null;
  const maxMarks = v.num(req.body?.maxMarks, 'maxMarks', { min: 1, max: 1000 });
  const records = req.body?.records;
  studentIds(records);
  requireInScope(req.user, records.map((r) => r.studentId));
  for (const r of records) v.num(r.marks, 'marks', { min: 0, max: maxMarks });
  const find = db.prepare('SELECT id FROM grades WHERE student_id=? AND subject=? AND exam_type=? AND IFNULL(term,\'\')=IFNULL(?,\'\') LIMIT 1');
  const upd = db.prepare('UPDATE grades SET marks=?, max_marks=? WHERE id=?');
  const ins = db.prepare('INSERT INTO grades (id, student_id, subject, exam_type, marks, max_marks, term) VALUES (?,?,?,?,?,?,?)');
  let created = 0; let updated = 0;
  tx(() => {
    for (const r of records) {
      const ex = find.get(r.studentId, subject, examType, term);
      if (ex) { upd.run(Number(r.marks), maxMarks, ex.id); updated += 1; }
      else { ins.run(uid(), r.studentId, subject, examType, Number(r.marks), maxMarks, term); created += 1; }
    }
  });
  audit.record(req.user.id, 'bulk-grades', 'grades', `${subject}/${examType}`, { created, updated });
  res.json({ ok: true, created, updated });
}));

// Fee ledger for the admin: every fee with the student's name, filterable.
router.get('/fees', ...adminOnly, wrap((req, res) => {
  const status = req.query.status ? v.oneOf(String(req.query.status), 'status', ['pending', 'paid', 'overdue']) : null;
  const q = `%${String(req.query.q || '').trim().toLowerCase()}%`;
  const today = new Date().toISOString().slice(0, 10);
  let rows = db.prepare('SELECT f.id, f.student_id AS studentId, u.name, f.amount, f.status, f.due_date AS dueDate, f.paid_at AS paidAt FROM fees f JOIN users u ON u.id=f.student_id WHERE lower(u.name) LIKE ? ORDER BY f.due_date ASC LIMIT 1000').all(q)
    .map((f) => ({ ...f, status: f.status === 'pending' && f.dueDate && f.dueDate < today ? 'overdue' : f.status }));
  if (status) rows = rows.filter((f) => f.status === status);
  const sum = (l) => l.reduce((a, f) => a + f.amount, 0);
  res.json({ ok: true, fees: rows, totals: { due: sum(rows.filter((f) => f.status !== 'paid')), paid: sum(rows.filter((f) => f.status === 'paid')) } });
}));

// ---- Class assignments (admin sets who teaches what; faculty can read their own) ----
router.get('/assignments', ...staff, wrap((req, res) => {
  const mine = req.user.role === 'faculty';
  const rows = db.prepare(`SELECT c.id, c.faculty_id AS facultyId, u.name AS facultyName, c.department, c.year, c.section, c.subject
    FROM class_assignments c JOIN users u ON u.id = c.faculty_id ${mine ? 'WHERE c.faculty_id = ?' : ''} ORDER BY u.name, c.department, c.year, c.section`).all(...(mine ? [req.user.id] : []));
  const faculty = mine ? [] : db.prepare("SELECT id, name, email FROM users WHERE role='faculty' ORDER BY name").all();
  const unassigned = faculty.filter((f) => !rows.some((r) => r.facultyId === f.id)).map((f) => f.id);
  res.json({ ok: true, assignments: rows, faculty, unassignedFacultyIds: unassigned });
}));
router.post('/assignments', ...adminOnly, wrap((req, res) => {
  const facultyId = v.text(req.body?.facultyId, 'facultyId', { max: 80, required: true });
  const f = db.prepare("SELECT id FROM users WHERE id=? AND role='faculty'").get(facultyId);
  if (!f) throw v.bad('Faculty member not found', 404);
  const department = v.text(req.body?.department, 'department', { max: 60, required: true });
  const year = req.body?.year === '' || req.body?.year == null ? null : v.num(req.body.year, 'year', { min: 1, max: 6 });
  const section = v.text(req.body?.section, 'section', { max: 20 }) || null;
  const subject = v.text(req.body?.subject, 'subject', { max: 120 }) || null;
  const dup = db.prepare('SELECT 1 FROM class_assignments WHERE faculty_id=? AND department=? AND IFNULL(year,0)=IFNULL(?,0) AND IFNULL(section,\'\')=IFNULL(?,\'\') AND IFNULL(subject,\'\')=IFNULL(?,\'\')').get(facultyId, department, year, section, subject);
  if (dup) throw Object.assign(v.bad('This assignment already exists'), { status: 409 });
  const id = uid();
  db.prepare('INSERT INTO class_assignments (id, faculty_id, department, year, section, subject, created_by) VALUES (?,?,?,?,?,?,?)').run(id, facultyId, department, year, section, subject, req.user.id);
  audit.record(req.user.id, 'assign-class', 'class_assignments', id, { facultyId, department, year, section });
  res.status(201).json({ ok: true, id });
}));
router.delete('/assignments/:id', ...adminOnly, wrap((req, res) => {
  const r = db.prepare('DELETE FROM class_assignments WHERE id=?').run(req.params.id);
  if (!r.changes) throw v.bad('Assignment not found', 404);
  audit.record(req.user.id, 'unassign-class', 'class_assignments', req.params.id);
  res.json({ ok: true });
}));

module.exports = router;
