// Enterprise database layer: migrations, field encryption, tamper-evident audit,
// point-in-time backups with verification, data export and erasure.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const zlib = require('node:zlib');

const TEST_DB = path.join(__dirname, '.test-enterprise.db');
for (const f of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`]) if (fs.existsSync(f)) fs.rmSync(f);
process.env.DB_PATH = TEST_DB;
process.env.JWT_SECRET = 'test-secret-enterprise';
process.env.DATA_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
process.env.PORT = '0';
process.env.ADMIN_EMAILS = 'boss@ent.t';
process.env.REGISTER_MAX_PER_HOUR = '1000';

const crypto = require('../src/crypto');
const { start } = require('../src/server');
const { db } = require('../src/db');
const audit = require('../src/audit');
const backup = require('../src/backup');
const migrations = require('../src/migrations');

let server; let baseUrl;
test.before(async () => {
  server = start();
  await new Promise((r) => server.once('listening', r));
  baseUrl = `http://localhost:${server.address().port}`;
});
test.after(async () => {
  await new Promise((r) => server.close(r));
  for (const f of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`]) if (fs.existsSync(f)) fs.rmSync(f);
});

async function api(method, p, { token, body } = {}) {
  const res = await fetch(baseUrl + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}
async function signup(role, email) {
  await api('POST', '/api/auth/register', { body: { name: email.split('@')[0], email, password: 'pass1234', role } });
  const l = await api('POST', '/api/auth/login', { body: { email, password: 'pass1234' } });
  return { token: l.json.token, id: l.json.user?.id };
}

test('migrations are applied once, in order, and recorded', () => {
  const s = migrations.status();
  assert.ok(s.length >= 3 && s.every((m) => m.applied && !m.modified));
  assert.equal(migrations.migrate().ran.length, 0, 'second run is a no-op');
  assert.equal(Object.values(db.prepare('PRAGMA user_version').get())[0], migrations.currentVersion());
});

test('a failing migration is rolled back and leaves nothing half-applied', () => {
  const bad = [{ version: 999, name: '999_bad', source: 'x', up: (d) => { d.exec('CREATE TABLE half_done (x)'); throw new Error('boom'); } }];
  assert.throws(() => migrations.migrate({ migrations: bad, log: () => {} }), /rolled back/);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='half_done'").get(), undefined);
});

test('field encryption round-trips, is randomised, tamper-proof and supports key rotation', () => {
  const c = crypto.encrypt('1234567890');
  assert.ok(c.startsWith('enc:v1:') && !c.includes('1234567890'));
  assert.notEqual(crypto.encrypt('1234567890'), c, 'random IV each time');
  assert.equal(crypto.decrypt(c), '1234567890');
  assert.equal(crypto.decrypt('legacy plaintext'), 'legacy plaintext');
  assert.throws(() => crypto.decrypt(c.slice(0, -3) + 'AAA'));
  const oldEnv = { DATA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64') };
  const newEnv = { DATA_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString('base64'), DATA_ENCRYPTION_KEY_PREVIOUS: oldEnv.DATA_ENCRYPTION_KEY };
  assert.equal(crypto.decrypt(crypto.encrypt('rotate me', oldEnv), newEnv), 'rotate me');
  assert.throws(() => crypto.decrypt(crypto.encrypt('x', oldEnv), { DATA_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64') }));
});

test('clinic and bank data are encrypted at rest but readable through the API', async () => {
  const admin = await signup('admin', 'boss@ent.t');
  const made = await api('POST', '/api/admin/clinic', { token: admin.token, body: { student: 'Ravi Kumar', reason: 'Migraine', action: 'Rest' } });
  assert.equal(made.status, 201);
  const raw = db.prepare('SELECT student, reason, action FROM clinic_visits').get();
  assert.ok(raw.student.startsWith('enc:v1:') && raw.reason.startsWith('enc:v1:'));
  assert.ok(!JSON.stringify(raw).includes('Migraine'));
  const list = await api('GET', '/api/admin/clinic', { token: admin.token });
  assert.equal(list.json.visits[0].reason, 'Migraine');

  const payroll = require('../src/payrollTax');
  payroll.upsertBankDetails({ userId: admin.id, bankName: 'SBI', accountNumber: '123456789012', ifsc: 'SBIN0001', pan: 'ABCDE1234F' });
  const stored = db.prepare('SELECT account_number, pan FROM staff_bank_details WHERE user_id=?').get(admin.id);
  assert.ok(stored.account_number.startsWith('enc:v1:') && stored.pan.startsWith('enc:v1:'));
  assert.equal(payroll.getBankDetails(admin.id).account_number, '123456789012');
});

test('legacy plaintext rows are encrypted by the data migration', () => {
  db.prepare("INSERT INTO clinic_visits (visit_date, student, reason, action, follow_up) VALUES ('2026-01-01','Old Student','Old reason','',0)").run();
  db.exec("DELETE FROM schema_migrations WHERE version = 2");
  assert.equal(migrations.migrate({ log: () => {} }).ran.length, 1);
  const row = db.prepare("SELECT student FROM clinic_visits WHERE visit_date='2026-01-01'").get();
  assert.ok(row.student.startsWith('enc:v1:'));
  assert.equal(crypto.decrypt(row.student), 'Old Student');
});

test('audit trail is hash-chained, records IP, and detects tampering', async () => {
  const admin = await signup('admin', 'boss@ent.t');
  await api('GET', '/api/admin/clinic', { token: admin.token });
  const ok = await api('GET', '/api/admin/audit/verify', { token: admin.token });
  assert.equal(ok.json.chain.ok, true);
  assert.ok(ok.json.chain.checked >= 2);
  const ev = (await api('GET', '/api/admin/audit?entity=clinic_visit&action=read', { token: admin.token })).json.events;
  assert.ok(ev.length >= 1 && ev[0].ip_address, 'read access is logged with client IP');

  db.prepare("UPDATE audit_log SET action='tampered' WHERE rowid = (SELECT rowid FROM audit_log WHERE hash IS NOT NULL ORDER BY rowid LIMIT 1 OFFSET 1)").run();
  const bad = audit.verifyChain();
  assert.equal(bad.ok, false);
  assert.ok(bad.brokenAtId);
});

test('data export returns my data (decrypted, no secrets) and admin erasure anonymises an account', async () => {
  const admin = await signup('admin', 'boss@ent.t');
  const stu = await signup('student', 'leaver@ent.t');
  await api('PUT', '/api/me/space', { token: stu.token, body: { space: { tasks: [{ text: 'secret todo' }] } } });
  const exp = await api('GET', '/api/me/export', { token: stu.token });
  assert.equal(exp.status, 200);
  assert.equal(exp.json.account.email, 'leaver@ent.t');
  assert.ok(JSON.stringify(exp.json.data).includes('secret todo'));
  assert.ok(!JSON.stringify(exp.json).includes('password_hash'));
  assert.equal((await api('GET', '/api/me/export')).status, 401);

  assert.equal((await api('POST', `/api/admin/system/users/${stu.id}/erase`, { token: stu.token })).status, 403);
  assert.equal((await api('POST', `/api/admin/system/users/${admin.id}/erase`, { token: admin.token })).status, 400);
  const er = await api('POST', `/api/admin/system/users/${stu.id}/erase`, { token: admin.token });
  assert.equal(er.status, 200);
  const row = db.prepare('SELECT name, email FROM users WHERE id=?').get(stu.id);
  assert.equal(row.name, 'Deleted user');
  assert.ok(row.email.endsWith('@erased.invalid'));
  assert.equal(db.prepare('SELECT COUNT(*) c FROM user_space WHERE user_id=?').get(stu.id).c, 0);
  assert.equal((await api('POST', '/api/auth/login', { body: { email: 'leaver@ent.t', password: 'pass1234' } })).status, 401);
});

function memoryStorage() {
  const objects = new Map();
  return {
    objects,
    async put(k, b) { objects.set(k, Buffer.from(b)); },
    async get(k) { return objects.get(k) || null; },
    async list(prefix) { return [...objects.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key, size: objects.get(key).length })); },
    async del(k) { objects.delete(k); },
  };
}

test('backups: integrity-checked snapshots, restore points, verification and point-in-time restore', async () => {
  const storage = memoryStorage();
  const cfg = { prefix: 'ent', enabled: true, snapshotMin: 0.0001 };
  Object.assign(backup.state, { lastSha: null, uploadsPaused: false, lastSnapshotAt: 0 });
  const r1 = await backup.runBackup({ db, storage, cfg, force: true });
  assert.equal(r1.ok, true);
  const t1 = new Date();
  await new Promise((r) => setTimeout(r, 30));
  db.prepare("INSERT INTO holidays (id, name, holiday_date) VALUES ('pit-1','After snapshot','2026-12-25')").run();
  Object.assign(backup.state, { lastSnapshotAt: 0 });
  assert.equal((await backup.runBackup({ db, storage, cfg, force: true })).ok, true);

  const points = await backup.listRestorePoints({ storage, cfg });
  assert.ok(points.length >= 2);
  assert.equal(points[0].integrity, 'ok');
  assert.ok(points[0].tables.users >= 1);

  const v = await backup.verifyLatest({ storage, cfg, db });
  assert.equal(v.ok, true);
  assert.match(v.detail, /restorable/);

  const target = path.join(os.tmpdir(), `pit-${Date.now()}.db`);
  const res = await backup.restoreAt({ storage, cfg, at: t1.toISOString(), target });
  assert.ok(new Date(res.restoredFrom) <= t1);
  const { DatabaseSync } = require('node:sqlite');
  const old = new DatabaseSync(target, { readOnly: true });
  assert.equal(old.prepare("SELECT COUNT(*) c FROM holidays WHERE id='pit-1'").get().c, 0, 'older snapshot predates the change');
  old.close(); fs.rmSync(target, { force: true });
  await assert.rejects(backup.restoreAt({ storage, cfg, at: '2000-01-01T00:00:00Z', target }), /no restore point/);

  // a corrupted remote backup is detected
  storage.objects.set('ent/latest.db.gz', zlib.gzipSync(Buffer.from('SQLite format 3\0' + 'garbage'.repeat(200))));
  assert.equal((await backup.verifyLatest({ storage, cfg, db })).ok, false);
});

test('retention keeps recent snapshots densely and thins out old ones', () => {
  const now = new Date('2026-12-08T12:00:00Z');
  const stamp = (iso) => new Date(iso).toISOString().replace(/[:.]/g, '-');
  const all = [];
  for (let m = 0; m < 120; m += 10) all.push(stamp(new Date(now - m * 60e3).toISOString())); // 2h dense
  for (let h = 7; h < 40; h++) all.push(stamp(new Date(now - h * 3600e3 - 5 * 60e3).toISOString()));
  all.push(stamp('2026-11-20T10:00:00Z'), stamp('2026-11-20T18:00:00Z'), stamp('2025-02-01T00:00:00Z'));
  const del = backup.selectForDeletion(all, now);
  assert.ok(!del.includes(all[0]), 'newest is kept');
  assert.ok(del.includes(stamp('2026-11-20T10:00:00Z')) !== del.includes(stamp('2026-11-20T18:00:00Z')), 'one per day kept');
  assert.ok(del.includes(stamp('2025-02-01T00:00:00Z')), 'older than ~13 months is dropped');
});
