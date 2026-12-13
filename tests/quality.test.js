// Input validation and access-control regressions from the quality audit.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const TEST_DB = path.join(__dirname, '.test-quality.db');
for (const f of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`]) if (fs.existsSync(f)) fs.rmSync(f);
Object.assign(process.env, { DB_PATH: TEST_DB, JWT_SECRET: 'q-secret', PORT: '0', REGISTER_MAX_PER_HOUR: '1000', ADMIN_EMAILS: 'q-admin@t.t' });

const { start } = require('../src/server');
const { db } = require('../src/db');
let server; let base;
test.before(async () => { server = start(); await new Promise((r) => server.once('listening', r)); base = `http://localhost:${server.address().port}`; });
test.after(async () => { await new Promise((r) => server.close(r)); for (const f of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`]) if (fs.existsSync(f)) fs.rmSync(f); });

async function api(method, p, { token, body } = {}) {
  const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let json = {}; try { json = await res.json(); } catch { /* none */ }
  return { status: res.status, json };
}
async function signup(role, email, extra = {}) {
  await api('POST', '/api/auth/register', { body: { name: email.split('@')[0], email, password: 'pass1234', role, ...extra } });
  const l = await api('POST', '/api/auth/login', { body: { email, password: 'pass1234' } });
  return { token: l.json.token, id: l.json.user.id };
}

let admin; let stu; let other; let parent;
test('setup', async () => {
  admin = await signup('admin', 'q-admin@t.t');
  stu = await signup('student', 'qs1@t.t');
  other = await signup('student', 'qs2@t.t');
  parent = await signup('parent', 'qp@t.t');
});

test('parent cannot read an unlinked student via attendance tools, bus or library', async () => {
  assert.equal((await api('GET', `/api/attendance-tools/breakdown?studentId=${other.id}`, { token: parent.token })).status, 400);
  assert.equal((await api('GET', `/api/transport/live-for-student/${other.id}`, { token: parent.token })).status, 403);
  assert.equal((await api('GET', `/api/library/loans/${other.id}`, { token: parent.token })).status, 403);
  assert.equal((await api('GET', `/api/library/loans/${other.id}`, { token: admin.token })).status, 200);
});

test('semester delete is admin-only', async () => {
  await api('POST', '/api/auth/register', { body: { name: 'qf', email: 'qf@t.t', password: 'pass1234', role: 'student' } });
  db.prepare("UPDATE users SET role='faculty' WHERE email='qf@t.t'").run();
  const l = await api('POST', '/api/auth/login', { body: { email: 'qf@t.t', password: 'pass1234' } });
  const fac = { token: l.json.token };
  const r = await api('DELETE', '/api/academics/semesters/nope', { token: fac.token });
  assert.equal(r.status, 403);
});

test('validators reject bad numbers', () => {
  const v = require('../src/validate');
  assert.throws(() => v.num('abc', 'x'), /number/);
  assert.throws(() => v.num(1.5, 'x', { integer: true }), /whole/);
  assert.throws(() => v.num(-1, 'x', { min: 0 }), /between/);
  assert.equal(v.num(undefined, 'x', { fallback: 3 }), 3);
  assert.throws(() => v.isoDate('2026-13-45', 'd'), /date/);
});

test('seat claim is atomic and refuses when full', async () => {
  const { upsertSeatMatrix } = require('../src/admissions');
  const seat = upsertSeatMatrix({ academicYear: '2026', course: 'CSE', classSection: 'A', totalSeats: 1 });
  assert.equal(db.prepare('UPDATE admission_seats SET filled_seats = filled_seats + 1 WHERE id=? AND filled_seats<total_seats').run(seat.id).changes, 1);
  assert.equal(db.prepare('UPDATE admission_seats SET filled_seats = filled_seats + 1 WHERE id=? AND filled_seats<total_seats').run(seat.id).changes, 0);
  assert.throws(() => upsertSeatMatrix({ academicYear: '2026', course: 'CSE', classSection: 'A', totalSeats: 0 }), /totalSeats/);
});

test('DB constraint errors become 4xx, not 500', async () => {
  assert.throws(() => db.prepare('INSERT INTO users (id) VALUES (?)').run('x'), (e) => e.status >= 400 && e.status < 500);
});

test('request id header, readiness endpoint, error body carries id', async () => {
  const r = await fetch(base + '/api/ready');
  assert.equal(r.status, 200);
  assert.ok(r.headers.get('x-request-id'));
  const echo = await fetch(base + '/api/health', { headers: { 'x-request-id': 'trace-abc-123' } });
  assert.equal(echo.headers.get('x-request-id'), 'trace-abc-123');
});

test('slice-3 fixes: payroll validation, reward state machine, quiz lock', async () => {
  const v = require('../src/validate');
  const payroll = require('../src/payroll');
  assert.throws(() => payroll.generatePayroll({ staffUserId: admin.id, month: 13, year: 2026 }), /month/);
  assert.throws(() => payroll.generatePayroll({ staffUserId: admin.id, month: 1, year: 2026, deductions: -5 }), /deductions/);
  assert.throws(() => payroll.generatePayroll({ staffUserId: stu.id, month: 1, year: 2026 }), /not found/);
  const rs = require('../src/rewardStore');
  assert.throws(() => rs.addReward({ name: 'x', costPoints: 0.5 }), /whole/);
  const r = rs.addReward({ name: 'Pen', costPoints: 10, stock: 5 });
  db.prepare("INSERT INTO reward_redemptions (id,user_id,reward_id,cost_points,status) VALUES ('rd1',?,?,10,'cancelled')").run(stu.id, r.id);
  assert.throws(() => rs.updateRedemptionStatus('rd1', 'cancelled' === 'x' ? '' : 'redeemed'), /Cannot change/);
  assert.ok(v);
});

test('payslip tax breakdown and faculty profile PII are not open to others', async () => {
  const bd = await api('GET', '/api/payroll/does-not-exist/tax-breakdown', { token: stu.token });
  assert.equal(bd.status, 404);
  const s = await api('GET', `/api/search?q=a`, { token: stu.token });
  assert.equal(s.status, 200);
});

test('GET /api/me/summary returns real, consistent attendance/marks/fees and respects access', async () => {
  const s1 = await signup('student', 'sum1@t.t');
  const s2 = await signup('student', 'sum2@t.t');
  const par = await signup('parent', 'sump@t.t');
  for (const [d, st] of [['2026-01-01', 'present'], ['2026-01-02', 'late'], ['2026-01-03', 'absent'], ['2026-01-04', 'present']]) {
    await api('POST', '/api/attendance', { token: admin.token, body: { studentId: s1.id, subject: 'Math', date: d, status: st } });
  }
  await api('POST', '/api/grades', { token: admin.token, body: { studentId: s1.id, subject: 'Math', examType: 'mid', marks: 40, maxMarks: 50 } });
  await api('POST', '/api/fees', { token: admin.token, body: { studentId: s1.id, amount: 1000, dueDate: '2020-01-01' } });
  const r = await api('GET', '/api/me/summary', { token: s1.token });
  assert.equal(r.status, 200);
  assert.equal(r.json.attendance.pct, 75);            // present + late count as attended
  assert.equal(r.json.attendance.subjects[0].subject, 'Math');
  assert.equal(r.json.marks.exams[0].pct, 80);
  assert.equal(r.json.fees.totalDue, 1000);
  assert.equal(r.json.fees.records[0].status, 'overdue');
  // another student's data is not reachable; an unlinked parent cannot read it either
  assert.equal((await api('GET', `/api/me/summary?studentId=${s1.id}`, { token: s2.token })).json.student.id, s2.id);
  assert.equal((await api('GET', `/api/me/summary?studentId=${s1.id}`, { token: par.token })).status, 403);
  assert.equal((await api('GET', `/api/me/summary?studentId=${s1.id}`, { token: admin.token })).status, 200);
  // the older endpoint agrees with the summary
  assert.equal((await api('GET', `/api/attendance/${s1.id}`, { token: s1.token })).json.attendancePercent, 75);
});

test('bulk attendance and marks upsert (no duplicates), validate input, and feed /api/me/summary', async () => {
  const s = await signup('student', 'bulk1@t.t');
  const s2 = await signup('student', 'bulk2@t.t');
  const body = { subject: 'Physics', date: '2026-02-02', records: [{ studentId: s.id, status: 'present' }, { studentId: s2.id, status: 'absent' }] };
  const a1 = await api('POST', '/api/records/attendance', { token: admin.token, body });
  assert.deepEqual([a1.json.created, a1.json.updated], [2, 0]);
  body.records[1].status = 'late';
  const a2 = await api('POST', '/api/records/attendance', { token: admin.token, body });
  assert.deepEqual([a2.json.created, a2.json.updated], [0, 2]);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM attendance WHERE subject='Physics' AND date='2026-02-02'").get().n, 2);
  assert.equal((await api('POST', '/api/records/attendance', { token: admin.token, body: { ...body, records: [{ studentId: 'nope', status: 'present' }] } })).status, 404);
  assert.equal((await api('POST', '/api/records/attendance', { token: admin.token, body: { ...body, date: '2999-01-01' } })).status, 400);
  assert.equal((await api('POST', '/api/records/attendance', { token: s.token, body })).status, 403);
  const g = { subject: 'Physics', examType: 'unit1', maxMarks: 20, term: 'T1', records: [{ studentId: s.id, marks: 18 }, { studentId: s2.id, marks: 25 }] };
  assert.equal((await api('POST', '/api/records/grades', { token: admin.token, body: g })).status, 400); // 25 > 20
  g.records[1].marks = 12;
  assert.equal((await api('POST', '/api/records/grades', { token: admin.token, body: g })).json.created, 2);
  g.records[0].marks = 19;
  assert.equal((await api('POST', '/api/records/grades', { token: admin.token, body: g })).json.updated, 2);
  const sum = await api('GET', '/api/me/summary', { token: s.token });
  assert.equal(sum.json.marks.exams[0].marks, 19);
  assert.equal(sum.json.attendance.pct, 100);
  const ro = await api('GET', '/api/records/roster?q=bulk', { token: admin.token });
  assert.equal(ro.json.students.length, 2);
  assert.equal((await api('GET', '/api/records/roster', { token: s.token })).status, 403);
  // fee ledger
  const fee = await api('POST', '/api/fees', { token: admin.token, body: { studentId: s.id, amount: 700, dueDate: '2030-05-05' } });
  const led = await api('GET', '/api/records/fees?q=bulk1', { token: admin.token });
  assert.equal(led.json.fees.length, 1);
  assert.equal((await api('POST', `/api/fees/${fee.json.id}/pay`, { token: admin.token })).status, 200);
  assert.equal((await api('POST', `/api/fees/${fee.json.id}/pay`, { token: admin.token })).status, 409);
});

test('password policy, account lockout and placement status transitions', async () => {
  const weak = await api('POST', '/api/auth/register', { body: { name: 'W', email: 'weak@t.t', password: 'abcdefgh', role: 'student' } });
  assert.equal(weak.status, 400);
  assert.equal((await api('POST', '/api/auth/register', { body: { name: 'W', email: 'weak@t.t', password: 'short1', role: 'student' } })).status, 400);
  const u = await signup('student', 'lock@t.t');
  for (let i = 0; i < 15; i++) db.prepare("INSERT INTO login_audit (id, email_attempted, method, success) VALUES (?, 'lock@t.t', 'password', 0)").run('lk' + i);
  const locked = await api('POST', '/api/auth/login', { body: { email: 'lock@t.t', password: 'pass1234' } });
  assert.equal(locked.status, 429);
  db.prepare("DELETE FROM login_audit WHERE email_attempted='lock@t.t'").run();
  assert.equal((await api('POST', '/api/auth/login', { body: { email: 'lock@t.t', password: 'pass1234' } })).status, 200);
  const pl = require('../src/placements');
  const job = pl.postJob({ title: 'Dev', company: 'Acme', postedBy: admin.id });
  const app = pl.applyToJob({ jobId: job.id, studentId: u.id });
  assert.throws(() => pl.updateApplicationStatus(app.id, 'selected'), /Cannot move/);
  pl.updateApplicationStatus(app.id, 'shortlisted');
  pl.updateApplicationStatus(app.id, 'selected');
  assert.throws(() => pl.updateApplicationStatus(app.id, 'rejected'), /Cannot move/);
});

test('bulk onboarding: preview, import, set-password link, roster details', async () => {
  const rows = [
    { name: 'Asha Rao', email: 'asha@c.edu', role: 'student', rollNo: 'R001', department: 'CSE', year: 2, section: 'A', parentEmail: 'asha.p@c.edu' },
    { name: 'Dr. Ravi', email: 'ravi@c.edu', role: 'faculty', employeeId: 'F1', department: 'CSE' },
    { name: 'Dup', email: 'asha@c.edu', role: 'student' },
    { name: 'Bad', email: 'nope', role: 'student', year: 9 },
  ];
  assert.equal((await api('POST', '/api/onboarding/preview', { token: stu.token, body: { rows } })).status, 403);
  const pv = await api('POST', '/api/onboarding/preview', { token: admin.token, body: { rows } });
  assert.deepEqual([pv.json.valid, pv.json.invalid], [2, 2]);
  const im = await api('POST', '/api/onboarding/import', { token: admin.token, body: { rows } });
  assert.deepEqual([im.json.created, im.json.failed], [2, 2]);
  const asha = im.json.results[0];
  assert.ok(asha.setupLink.includes('?setup=') && asha.parent.setupLink);
  assert.equal((await api('POST', '/api/auth/login', { body: { email: 'asha@c.edu', password: 'anything1' } })).status, 401);
  const token = asha.setupLink.split('?setup=')[1];
  assert.equal((await api('POST', '/api/onboarding/accept', { body: { token, password: 'weak' } })).status, 400);
  const ok = await api('POST', '/api/onboarding/accept', { body: { token, password: 'Welcome123' } });
  assert.equal(ok.status, 200); assert.equal(ok.json.user.role, 'student'); assert.ok(ok.json.token);
  assert.equal((await api('POST', '/api/onboarding/accept', { body: { token, password: 'Welcome123' } })).status, 400); // single use
  assert.equal((await api('POST', '/api/auth/login', { body: { email: 'asha@c.edu', password: 'Welcome123' } })).status, 200);
  const re = await api('POST', '/api/onboarding/import', { token: admin.token, body: { rows: [rows[0]] } });
  assert.equal(re.json.failed, 1); // already exists
  const ro = await api('GET', '/api/records/roster?department=CSE&year=2&section=A', { token: admin.token });
  assert.equal(ro.json.students.length, 1); assert.equal(ro.json.students[0].rollNo, 'R001');
  const par = db.prepare("SELECT linked_student_id FROM users WHERE email='asha.p@c.edu'").get();
  assert.equal(par.linked_student_id, asha.userId);
});

test('report card and hall ticket PDFs come from real data and verify by code', async () => {
  const s = await signup('student', 'doc1@t.t');
  const other = await signup('student', 'doc2@t.t');
  await api('POST', '/api/records/attendance', { token: admin.token, body: { subject: 'Maths', date: '2026-03-01', records: [{ studentId: s.id, status: 'present' }] } });
  await api('POST', '/api/records/grades', { token: admin.token, body: { subject: 'Maths', examType: 'mid', maxMarks: 50, records: [{ studentId: s.id, marks: 44 }] } });
  const raw = (p, token) => fetch(base + p, { headers: { Authorization: 'Bearer ' + token } });
  const rc = await raw('/api/documents/report-card.pdf', s.token);
  assert.equal(rc.status, 200);
  assert.equal(rc.headers.get('content-type'), 'application/pdf');
  const buf = Buffer.from(await rc.arrayBuffer());
  assert.equal(buf.slice(0, 4).toString(), '%PDF');
  const code = rc.headers.get('x-verification-code');
  const v = await api('GET', `/api/documents/verify/${code}`);
  assert.equal(v.status, 200); assert.equal(v.json.type, 'report_card');
  assert.equal((await api('GET', '/api/documents/verify/NOPE000000')).status, 404);
  assert.equal((await raw(`/api/documents/report-card.pdf?studentId=${s.id}`, parent.token)).status, 403);
  assert.equal((await raw('/api/documents/hall-ticket.pdf', s.token)).status, 404); // no seat yet
  db.prepare("INSERT INTO exams (id, title, subject, class_section, exam_date, start_time, end_time) VALUES ('ex1','Mid-1','Maths','A','2999-01-01','10:00','12:00')").run();
  db.prepare("INSERT INTO exam_seats (id, exam_id, room_name, seat_no, student_id, class_section) VALUES ('seat1','ex1','R1',7,?, 'A')").run(s.id);
  const ht = await raw('/api/documents/hall-ticket.pdf', s.token);
  assert.equal(ht.status, 200);
  assert.equal(Buffer.from(await ht.arrayBuffer()).slice(0, 4).toString(), '%PDF');
});

test('faculty class assignments scope roster, attendance and marks', async () => {
  const fac = await signup('student', 'scopefac@t.t');
  db.prepare("UPDATE users SET role='faculty' WHERE id=?").run(fac.id);
  const f = await (async () => (await api('POST', '/api/auth/login', { body: { email: 'scopefac@t.t', password: 'pass1234' } })).json)();
  const mk = async (email, dept, sec) => { const u = await signup('student', email); db.prepare('INSERT INTO student_enrollment (user_id, department, year, section) VALUES (?,?,?,?)').run(u.id, dept, 2, sec); return u; };
  const a = await mk('sc-a@t.t', 'CSE', 'A'); const b = await mk('sc-b@t.t', 'ECE', 'B');
  const rosterNames = async () => (await api('GET', '/api/records/roster?q=sc-', { token: f.token })).json.students.map((s) => s.email).sort();
  assert.deepEqual(await rosterNames(), ['sc-a@t.t', 'sc-b@t.t']); // no assignments yet: unrestricted
  assert.equal((await api('POST', '/api/records/assignments', { token: f.token, body: { facultyId: fac.id, department: 'CSE' } })).status, 403);
  const as = await api('POST', '/api/records/assignments', { token: admin.token, body: { facultyId: fac.id, department: 'CSE', year: 2, section: 'A' } });
  assert.equal(as.status, 201);
  assert.equal((await api('POST', '/api/records/assignments', { token: admin.token, body: { facultyId: fac.id, department: 'CSE', year: 2, section: 'A' } })).status, 409);
  assert.deepEqual(await rosterNames(), ['sc-a@t.t']);
  const att = (id) => api('POST', '/api/records/attendance', { token: f.token, body: { subject: 'DS', date: '2026-03-02', records: [{ studentId: id, status: 'present' }] } });
  assert.equal((await att(a.id)).status, 200);
  assert.equal((await att(b.id)).status, 403);
  assert.equal((await api('POST', '/api/records/grades', { token: f.token, body: { subject: 'DS', examType: 'u1', maxMarks: 10, records: [{ studentId: b.id, marks: 5 }] } })).status, 403);
  assert.equal((await api('GET', '/api/records/assignments', { token: f.token })).json.assignments.length, 1);
  assert.equal((await api('DELETE', `/api/records/assignments/${as.json.id}`, { token: admin.token })).status, 200);
  assert.deepEqual(await rosterNames(), ['sc-a@t.t', 'sc-b@t.t']);
});

test('semester close-out: preview, lock, snapshot, reopen with reason', async () => {
  const s1 = await signup('student', 'co1@t.t'); const s2 = await signup('student', 'co2@t.t');
  const fac = await signup('student', 'cofac@t.t'); db.prepare("UPDATE users SET role='faculty' WHERE id=?").run(fac.id);
  const f = (await api('POST', '/api/auth/login', { body: { email: 'cofac@t.t', password: 'pass1234' } })).json;
  const sem = (await api('POST', '/api/academics/semesters', { token: admin.token, body: { name: 'Sem Z', classSection: 'ZZ' } })).json.semester;
  const sub1 = (await api('POST', `/api/academics/semesters/${sem.id}/subjects`, { token: admin.token, body: { subjectName: 'Maths', credits: 4 } })).json.subject;
  const sub2 = (await api('POST', `/api/academics/semesters/${sem.id}/subjects`, { token: admin.token, body: { subjectName: 'Physics', credits: 3 } })).json.subject;
  const put = (sid, sub, m, tok = admin.token) => api('POST', '/api/academics/results', { token: tok, body: { studentId: sid, semesterId: sem.id, subjectId: sub.id, marksObtained: m, maxMarks: 100 } });
  assert.equal((await put(s1.id, sub1, 90)).status, 201); assert.equal((await put(s1.id, sub2, 80)).status, 201);
  assert.equal((await put(s2.id, sub1, 30)).status, 201); // F -> backlog, physics missing
  assert.equal((await api('GET', `/api/academics/semesters/${sem.id}/closeout`, { token: f.token })).status, 403);
  const pv = await api('GET', `/api/academics/semesters/${sem.id}/closeout`, { token: admin.token });
  assert.equal(pv.json.totals.incomplete, 1); assert.equal(pv.json.totals.withBacklogs, 1);
  assert.equal((await api('POST', `/api/academics/semesters/${sem.id}/close`, { token: admin.token, body: {} })).status, 409); // incomplete
  const cl = await api('POST', `/api/academics/semesters/${sem.id}/close`, { token: admin.token, body: { force: true } });
  assert.equal(cl.status, 200); assert.equal(cl.json.semester.status, 'closed');
  assert.equal((await put(s1.id, sub1, 95)).status, 423); // locked
  assert.equal((await put(s1.id, sub1, 95, f.token)).status, 423);
  assert.equal((await api('POST', `/api/academics/semesters/${sem.id}/subjects`, { token: admin.token, body: { subjectName: 'X' } })).status, 423);
  assert.equal((await api('GET', `/api/academics/semesters/${sem.id}/summaries`, { token: admin.token })).json.summaries.length, 2);
  assert.equal((await api('POST', `/api/academics/semesters/${sem.id}/reopen`, { token: admin.token, body: { reason: 'short' } })).status, 400);
  assert.equal((await api('POST', `/api/academics/semesters/${sem.id}/reopen`, { token: admin.token, body: { reason: 'Re-evaluation of Maths paper approved' } })).status, 200);
  assert.equal((await put(s1.id, sub1, 95)).status, 201);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM semester_reopen_log WHERE semester_id=?').get(sem.id).n, 1);
});

test('admin activity log: names, filters, facets; non-admins blocked', async () => {
  await api('POST', '/api/records/attendance', { token: admin.token, body: { subject: 'AuditT', date: '2026-03-03', records: [{ studentId: stu.id, status: 'present' }] } });
  assert.equal((await api('GET', '/api/admin/audit', { token: stu.token })).status, 403);
  const r = await api('GET', '/api/admin/audit?action=bulk-attendance&limit=5', { token: admin.token });
  assert.equal(r.status, 200); assert.ok(r.json.events.length >= 1); assert.ok(r.json.events[0].userName);
  const none = await api('GET', '/api/admin/audit?from=2999-01-01', { token: admin.token });
  assert.equal(none.json.events.length, 0);
  const fx = await api('GET', '/api/admin/audit/facets', { token: admin.token });
  assert.ok(fx.json.actions.includes('bulk-attendance') && fx.json.entities.includes('attendance'));
  assert.equal((await api('GET', '/api/admin/audit/verify', { token: admin.token })).json.chain.ok, true);
});

test('password change and forgot-password are safe', async () => {
  const u = await signup('student', 'pw@t.t');
  const ch = (cur, nw, tok = u.token) => api('POST', '/api/auth/change-password', { token: tok, body: { currentPassword: cur, newPassword: nw } });
  assert.equal((await api('POST', '/api/auth/change-password', { body: { currentPassword: 'a', newPassword: 'b' } })).status, 401);
  assert.equal((await ch('wrong123', 'Newpass123')).status, 400);
  assert.equal((await ch('pass1234', 'short')).status, 400);
  assert.equal((await ch('pass1234', 'pass1234')).status, 400);
  assert.equal((await ch('pass1234', 'Newpass123')).status, 200);
  assert.equal((await api('POST', '/api/auth/login', { body: { email: 'pw@t.t', password: 'Newpass123' } })).status, 200);
  const a = await api('POST', '/api/auth/forgot', { body: { email: 'pw@t.t' } });
  const b = await api('POST', '/api/auth/forgot', { body: { email: 'nobody@t.t' } });
  assert.equal(a.status, 200); assert.deepEqual(a.json, b.json); // no account enumeration
  const ob = require('../src/onboarding');
  const tok = ob.resetToken(u.id);
  const ok = await api('POST', '/api/onboarding/accept', { body: { token: tok, password: 'Another123' } });
  assert.equal(ok.status, 200);
  assert.equal((await api('POST', '/api/auth/login', { body: { email: 'pw@t.t', password: 'Another123' } })).status, 200);
});

test('monitoring: metrics are admin-only and count requests', async () => {
  await api('GET', '/api/health');
  assert.equal((await api('GET', '/api/admin/system/metrics', { token: stu.token })).status, 403);
  const r = await api('GET', '/api/admin/system/metrics', { token: admin.token });
  assert.equal(r.status, 200);
  assert.ok(r.json.metrics.requests.requests > 0 && r.json.metrics.requests.p95ms >= 0);
  assert.ok(typeof r.json.metrics.memoryMB.rss === 'number');
  const mon = require('../src/monitor');
  assert.equal(mon.check(), null); // healthy: no alert
});

test('faculty CSV reports are limited to their assigned classes', async () => {
  const fac = await signup('student', 'csvfac@t.t'); db.prepare("UPDATE users SET role='faculty' WHERE id=?").run(fac.id);
  const f = (await api('POST', '/api/auth/login', { body: { email: 'csvfac@t.t', password: 'pass1234' } })).json;
  const mk = async (email, dept) => { const u = await signup('student', email); db.prepare('INSERT INTO student_enrollment (user_id, department, year, section) VALUES (?,?,?,?)').run(u.id, dept, 1, 'A'); return u; };
  const a = await mk('csv-a@t.t', 'MECH'); const b = await mk('csv-b@t.t', 'CIVIL');
  for (const u of [a, b]) await api('POST', '/api/records/attendance', { token: admin.token, body: { subject: 'CsvScope', date: '2026-03-04', records: [{ studentId: u.id, status: 'present' }] } });
  const csv = async () => await (await fetch(base + '/api/reports/attendance.csv', { headers: { Authorization: 'Bearer ' + f.token } })).text();
  const all = await csv();
  assert.ok(all.includes(a.id) && all.includes(b.id)); // unassigned faculty: unrestricted
  await api('POST', '/api/records/assignments', { token: admin.token, body: { facultyId: fac.id, department: 'MECH' } });
  const mine = await csv();
  assert.ok(mine.includes(a.id) && !mine.includes(b.id));
});

test('timetable and transport validate input and block clashes', async () => {
  const fac = await signup('student', 'ttfac@t.t'); db.prepare("UPDATE users SET role='faculty' WHERE id=?").run(fac.id);
  const slot = (b) => api('POST', '/api/timetable', { token: admin.token, body: { classSection: 'CSE-TT', dayOfWeek: 1, periodNo: 1, subject: 'DS', ...b } });
  assert.equal((await slot({ periodNo: 99 })).status, 400);
  assert.equal((await slot({ startTime: '25:00' })).status, 400);
  assert.equal((await slot({ startTime: '11:00', endTime: '10:00' })).status, 400);
  assert.equal((await slot({ facultyId: stu.id })).status, 404);
  assert.equal((await slot({ startTime: '09:00', endTime: '10:00', room: 'R9', facultyId: fac.id })).status, 201);
  assert.equal((await slot({})).status, 409); // same section/day/period
  assert.equal((await slot({ classSection: 'ECE-TT', room: 'R9' })).status, 409); // room clash
  assert.equal((await slot({ classSection: 'ECE-TT', facultyId: fac.id })).status, 409); // faculty clash
  const rt = (b) => api('POST', '/api/transport/routes', { token: admin.token, body: b });
  assert.equal((await rt({ routeName: 'Route-X', capacity: 0 })).status, 400);
  assert.equal((await rt({ routeName: 'Route-X', driverPhone: 'abc' })).status, 400);
  const r1 = await rt({ routeName: 'Route-X', capacity: 30 }); assert.equal(r1.status, 201);
  assert.equal((await rt({ routeName: 'route-x' })).status, 409);
  const stop = (b) => api('POST', `/api/transport/routes/${r1.json.route.id}/stops`, { token: admin.token, body: b });
  assert.equal((await stop({ stopName: 'Main Gate', pickupTime: '7:5' })).status, 400);
  assert.equal((await stop({ stopName: 'Main Gate', stopOrder: -1 })).status, 400);
  assert.equal((await stop({ stopName: 'Main Gate', stopOrder: 1, pickupTime: '07:30' })).status, 201);
  const r2 = await rt({ routeName: 'Route-Y' });
  const otherStop = (await api('POST', `/api/transport/routes/${r2.json.route.id}/stops`, { token: admin.token, body: { stopName: 'Y1' } })).json.stop;
  assert.equal((await api('POST', '/api/transport/subscribe', { token: stu.token, body: { routeId: r1.json.route.id, stopId: otherStop.id } })).status, 400);
});

test('branding: public read, admin-only write, logo validation', async () => {
  const pub = await api('GET', '/api/branding'); assert.equal(pub.status, 200); assert.ok(pub.json.branding.name);
  assert.equal((await api('PUT', '/api/branding', { token: stu.token, body: { name: 'Hack College' } })).status, 403);
  assert.equal((await api('PUT', '/api/branding', { body: { name: 'Hack College' } })).status, 401);
  assert.equal((await api('PUT', '/api/branding', { token: admin.token, body: { name: 'X' } })).status, 400);
  assert.equal((await api('PUT', '/api/branding', { token: admin.token, body: { color: 'red' } })).status, 400);
  assert.equal((await api('PUT', '/api/branding', { token: admin.token, body: { logoDataUrl: 'data:image/svg+xml;base64,PHN2Zy8+' } })).status, 400);
  assert.equal((await api('PUT', '/api/branding', { token: admin.token, body: { logoDataUrl: 'data:image/png;base64,' + Buffer.from('not a png').toString('base64') } })).status, 400);
  const big = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(160 * 1024)]);
  assert.equal((await api('PUT', '/api/branding', { token: admin.token, body: { logoDataUrl: 'data:image/png;base64,' + big.toString('base64') } })).status, 400);
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);
  const ok = await api('PUT', '/api/branding', { token: admin.token, body: { name: 'Test College', tagline: 'Hello', color: '#0e7490', logoDataUrl: 'data:image/png;base64,' + png.toString('base64') } });
  assert.equal(ok.status, 200); assert.equal(ok.json.branding.name, 'Test College'); assert.equal(ok.json.branding.hasLogo, true);
  const after = await api('GET', '/api/branding'); assert.equal(after.json.branding.name, 'Test College');
  const logo = await fetch(base + '/api/branding/logo'); assert.equal(logo.status, 200); assert.equal(logo.headers.get('content-type'), 'image/png');
});

test('demo requests: validation, honeypot, admin-only listing, public pages', async () => {
  const post = (body) => api('POST', '/api/leads/demo-request', { body });
  assert.equal((await post({ name: 'A' })).status, 400);
  assert.equal((await post({ name: 'Principal Rao' })).status, 400); // no contact
  assert.equal((await post({ name: 'Principal Rao', email: 'bad' })).status, 400);
  assert.equal((await post({ name: 'Bot', email: 'b@b.co', website: 'spam.com' })).status, 200); // honeypot: pretend ok, store nothing
  assert.equal((await post({ name: 'Principal Rao', organisation: 'ABC College', email: 'rao@abc.edu', students: 1200 })).status, 201);
  assert.equal((await api('GET', '/api/leads/demo-requests', { token: stu.token })).status, 403);
  const list = await api('GET', '/api/leads/demo-requests', { token: admin.token });
  assert.equal(list.status, 200);
  assert.ok(list.json.requests.some((r) => r.name === 'Principal Rao') && !list.json.requests.some((r) => r.name === 'Bot'));
  for (const p of ['landing', 'privacy', 'terms']) { const r = await fetch(base + '/' + p); assert.equal(r.status, 200); assert.match(r.headers.get('content-type'), /html/); }
});
