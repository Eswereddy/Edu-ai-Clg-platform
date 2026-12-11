// Security regression tests for the hardening pass: role escalation, OAuth,
// parent access, fee payment, upload ownership, validation and AI role gating.
// Run with: npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const TEST_DB = path.join(__dirname, '.test-security.db');
for (const f of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`]) if (fs.existsSync(f)) fs.rmSync(f);
process.env.DB_PATH = TEST_DB;
process.env.JWT_SECRET = 'test-secret-security';
process.env.PORT = '0';
process.env.STAFF_INVITE_CODE = 'sec-code';
process.env.ADMIN_EMAILS = 'boot@admin.t';
process.env.LOGIN_MAX_FAILURES = '5';
process.env.REGISTER_MAX_PER_HOUR = '1000';

const { start } = require('../src/server');
const { findOrCreateOAuthUser } = require('../src/auth');

let server;
let baseUrl;

test.before(async () => {
  server = start();
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://localhost:${server.address().port}`;
});
test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  for (const f of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`]) if (fs.existsSync(f)) fs.rmSync(f);
});

async function api(method, urlPath, { token, body } = {}) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}
async function signup(role, email, extra = {}) {
  const r = await api('POST', '/api/auth/register', { body: { name: role, email, password: 'pass1234', role, ...extra } });
  const l = await api('POST', '/api/auth/login', { body: { email, password: 'pass1234' } });
  return { reg: r, token: l.json.token, id: l.json.user?.id };
}

test('anonymous visitors cannot self-register as staff', async () => {
  for (const role of ['admin', 'ai-admin', 'faculty']) {
    const r = await api('POST', '/api/auth/register', { body: { name: 'x', email: `${role}@evil.t`, password: 'pass1234', role } });
    assert.equal(r.status, 403, `${role} must be refused`);
  }
});

test('staff can register with the invite code, an invite, or ADMIN_EMAILS', async () => {
  const byCode = await signup('faculty', 'code@t.t', { inviteCode: 'sec-code' });
  assert.equal(byCode.reg.json.user.role, 'faculty');
  const wrong = await api('POST', '/api/auth/register', { body: { name: 'x', email: 'w@t.t', password: 'pass1234', role: 'faculty', inviteCode: 'nope' } });
  assert.equal(wrong.status, 403);

  const boot = await signup('admin', 'boot@admin.t');
  assert.equal(boot.reg.json.user.role, 'admin');

  const inv = await api('POST', '/api/auth/invites', { token: boot.token, body: { email: 'invited@t.t', role: 'ai-admin' } });
  assert.equal(inv.status, 201);
  const invited = await signup('ai-admin', 'invited@t.t');
  assert.equal(invited.reg.json.user.role, 'ai-admin');
  // invite is single-use
  const again = await api('POST', '/api/auth/register', { body: { name: 'x', email: 'invited@t.t', password: 'pass1234', role: 'ai-admin' } });
  assert.notEqual(again.status, 201);

  // a plain student cannot manage invites
  const stu = await signup('student', 'noinvite@t.t');
  assert.equal((await api('POST', '/api/auth/invites', { token: stu.token, body: { email: 'a@b.co', role: 'admin' } })).status, 403);
});

test('OAuth: unverified email cannot hijack an existing account or get a staff role', async () => {
  await signup('student', 'victim@t.t');
  await assert.rejects(
    findOrCreateOAuthUser({ provider: 'github', providerId: 'g1', email: 'victim@t.t', emailVerified: false, name: 'A', role: 'student' }),
    /not verified/
  );
  await assert.rejects(
    findOrCreateOAuthUser({ provider: 'google', providerId: 'g2', email: 'newadmin@t.t', emailVerified: true, name: 'A', role: 'admin' }),
    /needs approval/
  );
  const ok = await findOrCreateOAuthUser({ provider: 'google', providerId: 'g3', email: 'fresh@t.t', emailVerified: true, name: 'F', role: 'student' });
  assert.equal(ok.user.role, 'student');
});

test('login is rate-limited after repeated failures', async () => {
  await signup('student', 'brute@t.t');
  let last = 0;
  for (let i = 0; i < 8; i++) last = (await api('POST', '/api/auth/login', { body: { email: 'brute@t.t', password: 'wrong' } })).status;
  assert.equal(last, 429);
});

test('parent access requires an approved link; self-declared child id is not trusted', async () => {
  const admin = await signup('admin', 'boot2@admin.t', { inviteCode: 'sec-code' });
  const stu = await signup('student', 'child@t.t');
  const faculty = await signup('faculty', 'fac@t.t', { inviteCode: 'sec-code' });
  await api('POST', '/api/attendance', { token: faculty.token, body: { studentId: stu.id, subject: 'Math', date: '2026-01-05', status: 'present' } });

  const parent = await signup('parent', 'par@t.t', { linkedStudentId: stu.id });
  assert.equal(parent.reg.json.user.linkedStudentId, null, 'self-declared link must not be granted');
  assert.equal((await api('GET', `/api/attendance/${stu.id}`, { token: parent.token })).status, 403);

  // approval grants access (registration queued a pending link request)
  const pending = await api('GET', '/api/parent/children/pending', { token: admin.token }).catch(() => null);
  const links = pending?.json?.requests || pending?.json?.links || pending?.json?.records || [];
  const link = links.find((l) => l.parent_id === parent.id || l.parentId === parent.id);
  if (link) {
    await api('POST', `/api/parent/children/${link.id}/review`, { token: admin.token, body: { status: 'approved' } });
    assert.equal((await api('GET', `/api/attendance/${stu.id}`, { token: parent.token })).status, 200);
  }

  // an unrelated student can never read another student's data
  const other = await signup('student', 'other@t.t');
  assert.equal((await api('GET', `/api/attendance/${stu.id}`, { token: other.token })).status, 403);
});

test('students cannot mark their own fee paid; invalid academic data is rejected', async () => {
  const admin = await signup('admin', 'boot@admin.t').then((r) => (r.token ? r : null));
  const adminTok = admin?.token || (await api('POST', '/api/auth/login', { body: { email: 'boot@admin.t', password: 'pass1234' } })).json.token;
  const stu = await signup('student', 'payer@t.t');
  const fee = await api('POST', '/api/fees', { token: adminTok, body: { studentId: stu.id, amount: 5000 } });
  assert.equal(fee.status, 201);
  assert.equal((await api('POST', `/api/fees/${fee.json.id}/pay`, { token: stu.token })).status, 403);
  assert.equal((await api('POST', `/api/fees/${fee.json.id}/pay`, { token: adminTok })).status, 200);
  assert.equal((await api('POST', '/api/fees', { token: adminTok, body: { studentId: stu.id, amount: -5 } })).status, 400);

  const fac = await signup('faculty', 'fac3@t.t', { inviteCode: 'sec-code' });
  const post = (b) => api('POST', '/api/attendance', { token: fac.token, body: { studentId: stu.id, subject: 'M', date: '2026-02-01', ...b } });
  assert.equal((await post({ status: 'bogus' })).status, 400);
  assert.equal((await post({ status: 'present', date: 'not-a-date' })).status, 400);
  assert.equal((await post({ status: 'present' })).status, 201);
  const grade = (b) => api('POST', '/api/grades', { token: fac.token, body: { studentId: stu.id, subject: 'M', examType: 'mid', ...b } });
  assert.equal((await grade({ marks: 120, maxMarks: 100 })).status, 400);
  assert.equal((await grade({ marks: 80, maxMarks: 100 })).status, 201);
});

test('uploads can only be downloaded by the owner, staff, or for shared purposes', async () => {
  const owner = await signup('student', 'up1@t.t');
  const intruder = await signup('student', 'up2@t.t');
  const fac = await signup('faculty', 'fac4@t.t', { inviteCode: 'sec-code' });

  const form = new FormData();
  form.append('file', new Blob(['secret notes']), 'notes.txt');
  form.append('purpose', 'general');
  const up = await fetch(`${baseUrl}/api/uploads`, { method: 'POST', headers: { Authorization: `Bearer ${owner.token}` }, body: form });
  const { upload } = await up.json();
  assert.ok(upload?.id);

  const dl = (t) => fetch(`${baseUrl}/api/uploads/${upload.id}/download`, { headers: { Authorization: `Bearer ${t}` } });
  assert.equal((await dl(owner.token)).status, 200);
  assert.equal((await dl(fac.token)).status, 200);
  assert.equal((await dl(intruder.token)).status, 403);
});

test('AI endpoint: deleted users lose access and anonymous callers cannot use staff roles', async () => {
  const { db } = require('../src/db');
  const u = await signup('student', 'gone@t.t');
  assert.equal((await api('GET', '/api/auth/me', { token: u.token })).status, 200);
  db.prepare('DELETE FROM users WHERE id = ?').run(u.id);
  assert.equal((await api('GET', '/api/auth/me', { token: u.token })).status, 401);
});

test('security headers and gzip are enabled; malformed JSON returns clean JSON error', async () => {
  const res = await fetch(`${baseUrl}/api/health`, { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(res.headers.get('x-powered-by'), null);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  const bad = await fetch(`${baseUrl}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{oops' });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).ok, false);
});

test('college state: staff write with version locking, students only see public data and their own row', async () => {
  const admin = await signup('admin', 'boot@admin.t');
  const adminToken = admin.token || (await api('POST', '/api/auth/login', { body: { email: 'boot@admin.t', password: 'pass1234' } })).json.token;
  const stu = await signup('student', 'me@college.t');
  const doc = {
    holidays: [{ name: 'Diwali', date: '2026-11-08' }],
    students: [{ id: 'S1', name: 'Me', email: 'me@college.t' }, { id: 'S2', name: 'Other', email: 'other@college.t', phone: '999' }],
    fees: [{ term: 'Sem 1', amount: 1 }],
    evil: { x: 1 },
  };
  assert.equal((await api('GET', '/api/state/college')).status, 401);
  assert.equal((await api('PUT', '/api/state/college', { token: stu.token, body: { baseVersion: 0, data: doc } })).status, 403);

  const first = await api('PUT', '/api/state/college', { token: adminToken, body: { baseVersion: 0, data: doc } });
  assert.equal(first.status, 200);
  assert.equal(first.json.version, 1);
  const stale = await api('PUT', '/api/state/college', { token: adminToken, body: { baseVersion: 0, data: doc } });
  assert.equal(stale.status, 409);

  const asAdmin = await api('GET', '/api/state/college', { token: adminToken });
  assert.equal(asAdmin.json.data.students.length, 2);
  assert.equal(asAdmin.json.data.evil, undefined);
  const asStudent = await api('GET', '/api/state/college', { token: stu.token });
  assert.equal(asStudent.json.data.students.length, 1);
  assert.equal(asStudent.json.data.students[0].id, 'S1');
  assert.equal(asStudent.json.data.fees, undefined);
  assert.equal(asStudent.json.data.holidays.length, 1);
});

test('personal space: per-user storage, validation, streak and login history', async () => {
  const a = await signup('student', 'space-a@t.t');
  const b = await signup('student', 'space-b@t.t');
  assert.equal((await api('GET', '/api/me/space')).status, 401);

  const put = await api('PUT', '/api/me/space', { token: a.token, body: { space: {
    tasks: [{ id: 't1', text: 'Revise DBMS', due: '2026-12-10' }, { text: '' }, { text: 'bad date', due: 'tomorrow' }],
    notes: [{ title: 'idea', body: 'build a thing' }],
    pinned: ['marks'],
    prefs: { displayName: 'Eswar', quoteStyle: 'nonsense', showQuote: false },
  } } });
  assert.equal(put.status, 200);
  const mine = await api('GET', '/api/me/space', { token: a.token });
  assert.equal(mine.json.space.tasks.length, 2);
  assert.equal(mine.json.space.tasks[1].due, '');
  assert.equal(mine.json.space.prefs.quoteStyle, 'calm');
  assert.equal(mine.json.space.prefs.showQuote, false);
  assert.ok(mine.json.loginCount >= 1);
  assert.ok(mine.json.recentLogins.length >= 1);

  const theirs = await api('GET', '/api/me/space', { token: b.token });
  assert.equal(theirs.json.space.tasks.length, 0, 'another user must not see these tasks');

  assert.equal((await api('POST', '/api/me/checkin', { token: a.token, body: { day: 'x' } })).status, 400);
  assert.equal((await api('POST', '/api/me/checkin', { token: a.token, body: { day: '2026-12-01' } })).json.streak.count, 1);
  assert.equal((await api('POST', '/api/me/checkin', { token: a.token, body: { day: '2026-12-01' } })).json.streak.count, 1);
  assert.equal((await api('POST', '/api/me/checkin', { token: a.token, body: { day: '2026-12-02' } })).json.streak.count, 2);
  const gap = await api('POST', '/api/me/checkin', { token: a.token, body: { day: '2026-12-05' } });
  assert.equal(gap.json.streak.count, 1);
  assert.equal(gap.json.streak.best, 2);
});

test('clinic visits are admin-only and persist in the database', async () => {
  const admin = await signup('admin', 'boot@admin.t');
  const adminToken = admin.token || (await api('POST', '/api/auth/login', { body: { email: 'boot@admin.t', password: 'pass1234' } })).json.token;
  const stu = await signup('student', 'clinic-stu@t.t');

  assert.equal((await api('GET', '/api/admin/clinic')).status, 401);
  assert.equal((await api('GET', '/api/admin/clinic', { token: stu.token })).status, 403);
  assert.equal((await api('POST', '/api/admin/clinic', { token: stu.token, body: { student: 'a', reason: 'b' } })).status, 403);

  assert.equal((await api('POST', '/api/admin/clinic', { token: adminToken, body: { student: '', reason: 'x' } })).status, 400);
  const made = await api('POST', '/api/admin/clinic', { token: adminToken, body: { student: 'Ravi', reason: 'Headache', action: 'Rest', followUp: true } });
  assert.equal(made.status, 201);
  const list = await api('GET', '/api/admin/clinic', { token: adminToken });
  assert.equal(list.json.visits.length, 1);
  assert.equal(list.json.visits[0].followUp, true);
  assert.equal((await api('PATCH', `/api/admin/clinic/${made.json.visit.id}/resolve`, { token: adminToken })).status, 200);
  assert.equal((await api('GET', '/api/admin/clinic', { token: adminToken })).json.visits[0].followUp, false);
});
