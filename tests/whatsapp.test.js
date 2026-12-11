// WhatsApp (mock Meta API), consent, webhook signature, parent bot, admission leads, referrals.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');

const TEST_DB = path.join(__dirname, '.test-whatsapp.db');
for (const f of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`]) if (fs.existsSync(f)) fs.rmSync(f);
Object.assign(process.env, {
  DB_PATH: TEST_DB, JWT_SECRET: 'wa-test-secret', PORT: '0', REGISTER_MAX_PER_HOUR: '1000', ENQUIRY_MAX_PER_HOUR: '1000',
  DATA_ENCRYPTION_KEY: Buffer.alloc(32, 5).toString('base64'),
  ADMIN_EMAILS: 'wa-admin@t.t', WHATSAPP_VERIFY_TOKEN: 'verify-me', WHATSAPP_APP_SECRET: 'app-secret', PUBLIC_BASE_URL: 'https://college.test',
});
delete process.env.WHATSAPP_TOKEN; delete process.env.WHATSAPP_PHONE_NUMBER_ID;

const { start } = require('../src/server');
const { db } = require('../src/db');
const wa = require('../src/whatsapp');

let server; let base;
test.before(async () => { server = start(); await new Promise((r) => server.once('listening', r)); base = `http://localhost:${server.address().port}`; });
test.after(async () => { await new Promise((r) => server.close(r)); for (const f of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`]) if (fs.existsSync(f)) fs.rmSync(f); });

async function api(method, p, { token, body, headers, raw } = {}) {
  const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(headers || {}) }, body: raw ?? (body ? JSON.stringify(body) : undefined) });
  const text = await res.text();
  let json = {}; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json, text };
}
async function signup(role, email, extra = {}) {
  await api('POST', '/api/auth/register', { body: { name: email.split('@')[0], email, password: 'pass1234', role, ...extra } });
  const l = await api('POST', '/api/auth/login', { body: { email, password: 'pass1234' } });
  return { token: l.json.token, id: l.json.user.id };
}
function signed(body) { return { 'X-Hub-Signature-256': 'sha256=' + crypto.createHmac('sha256', 'app-secret').update(body).digest('hex') }; }
const inbound = (from, text) => JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ from, id: 'wamid.' + Math.random(), type: 'text', text: { body: text } }] } }] }] });

let admin; let student; let parent;
test('setup users, linked child, attendance and fees', async () => {
  admin = await signup('admin', 'wa-admin@t.t');
  student = await signup('student', 'ravi@t.t');
  parent = await signup('parent', 'ravi-parent@t.t', { linkedStudentId: student.id });
  db.prepare('UPDATE users SET linked_student_id=? WHERE id=?').run(student.id, parent.id);
  const ins = db.prepare('INSERT INTO attendance (id, student_id, subject, date, status) VALUES (?,?,?,?,?)');
  for (let i = 0; i < 10; i++) ins.run('a' + i, student.id, 'DBMS', `2026-12-0${(i % 9) + 1}`, i < 6 ? 'present' : 'absent');
  db.prepare("INSERT INTO fees (id, student_id, amount, status, due_date) VALUES ('f1', ?, 45000, 'pending', '2026-12-30')").run(student.id);
  db.prepare("INSERT INTO grades (id, student_id, subject, exam_type, marks, max_marks) VALUES ('g1', ?, 'DBMS', 'Mid-1', 22, 30)").run(student.id);
  assert.ok(admin.token && parent.token);
});

test('phone numbers: validated, encrypted at rest, unique, consent required', async () => {
  assert.equal(wa.normalizePhone('98765 43210'), '919876543210');
  assert.throws(() => wa.normalizePhone('123'));
  assert.equal((await api('PUT', '/api/whatsapp/me', { token: parent.token, body: { phone: 'abc', optIn: true } })).status, 400);
  const ok = await api('PUT', '/api/whatsapp/me', { token: parent.token, body: { phone: '98765 43210', optIn: true } });
  db.prepare("UPDATE wa_contacts SET verified_at=datetime('now') WHERE user_id=?").run(parent.id); // as if the OTP step was completed
  assert.equal(ok.status, 200);
  assert.equal(ok.json.contact.optedIn, true);
  const raw = db.prepare('SELECT phone_enc FROM wa_contacts WHERE user_id=?').get(parent.id).phone_enc;
  assert.ok(raw.startsWith('enc:v1:') && !raw.includes('9876543210'));
  assert.equal((await api('PUT', '/api/whatsapp/me', { token: student.token, body: { phone: '9876543210', optIn: true } })).status, 409, 'same number cannot be claimed by another account');
  await api('PUT', '/api/whatsapp/me', { token: student.token, body: { phone: '90000 11111', optIn: false } });
  assert.equal((await wa.sendToUser({ userId: student.id, text: 'hi' })).status, 'not-opted-in');
});

test('link mode (no credentials) prepares wa.me links; cloud mode calls the Graph API with a template fallback', async () => {
  const link = await wa.sendToUser({ userId: parent.id, text: 'Hello & welcome' });
  assert.equal(link.status, 'link');
  assert.match(link.link, /^https:\/\/wa\.me\/919876543210\?text=Hello%20%26%20welcome$/);

  Object.assign(process.env, { WHATSAPP_TOKEN: 'tok', WHATSAPP_PHONE_NUMBER_ID: '555', WHATSAPP_TEMPLATE_NAME: 'college_update' });
  const calls = [];
  wa.setTransport(async (url, opts) => {
    const body = JSON.parse(opts.body); calls.push({ url, auth: opts.headers.Authorization, body });
    if (body.type === 'text') return { ok: false, json: async () => ({ error: { code: 131047, message: 'Re-engagement message' } }) };
    return { ok: true, json: async () => ({ messages: [{ id: 'wamid.OK' }] }) };
  });
  const sent = await wa.sendToUser({ userId: parent.id, text: 'Fee due' });
  assert.equal(sent.status, 'sent');
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /graph\.facebook\.com\/v\d+\.\d+\/555\/messages/);
  assert.equal(calls[0].auth, 'Bearer tok');
  assert.equal(calls[1].body.type, 'template');
  assert.equal(calls[1].body.to, '919876543210');

  wa.setTransport(async () => ({ ok: false, json: async () => ({ error: { code: 190, message: 'Invalid token' } }) }));
  const bad = await wa.sendToUser({ userId: parent.id, text: 'x' });
  assert.equal(bad.status, 'failed');
  assert.ok(db.prepare("SELECT 1 FROM wa_messages WHERE status='failed'").get());
});

test('webhook: verification handshake, signature required, parent bot answers only for linked data', async () => {
  assert.equal((await api('GET', '/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=1234')).text, '1234');
  assert.equal((await api('GET', '/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1')).status, 403);

  const body = inbound('919876543210', 'attendance');
  assert.equal((await api('POST', '/api/whatsapp/webhook', { raw: body })).status, 401, 'unsigned request rejected');
  assert.equal((await api('POST', '/api/whatsapp/webhook', { raw: body, headers: { 'X-Hub-Signature-256': 'sha256=deadbeef' } })).status, 401);

  const sentBodies = [];
  wa.setTransport(async (_u, opts) => { sentBodies.push(JSON.parse(opts.body).text?.body); return { ok: true, json: async () => ({ messages: [{ id: 'm1' }] }) }; });
  assert.equal((await api('POST', '/api/whatsapp/webhook', { raw: body, headers: signed(body) })).status, 200);
  await new Promise((r) => setTimeout(r, 150));
  assert.match(sentBodies[0], /ravi: 60% attendance/);

  for (const [word, re] of [['fees', /₹45000 due 2026-12-30/], ['marks', /DBMS \(Mid-1\): 22\/30/]]) {
    const b = inbound('919876543210', word);
    await api('POST', '/api/whatsapp/webhook', { raw: b, headers: signed(b) });
    await new Promise((r) => setTimeout(r, 100));
    assert.match(sentBodies.at(-1), re);
  }

  // unknown number gets nothing
  const before = sentBodies.length;
  const u = inbound('919999900000', 'attendance');
  await api('POST', '/api/whatsapp/webhook', { raw: u, headers: signed(u) });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(sentBodies.length, before);

  // STOP opts out, and then nothing more is sent
  const stop = inbound('919876543210', 'STOP');
  await api('POST', '/api/whatsapp/webhook', { raw: stop, headers: signed(stop) });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(db.prepare('SELECT opted_in FROM wa_contacts WHERE user_id=?').get(parent.id).opted_in, 0);
  assert.equal((await wa.sendToUser({ userId: parent.id, text: 'no' })).status, 'not-opted-in');
});

test('admin alerts and broadcasts reach only opted-in people; students cannot use staff tools', async () => {
  wa.setContact({ userId: parent.id, phone: '98765 43210', optIn: true });
  db.prepare("UPDATE wa_contacts SET verified_at=datetime('now') WHERE user_id=?").run(parent.id); // as if the OTP step was completed
  const out = [];
  wa.setTransport(async (_u, opts) => { out.push(JSON.parse(opts.body).text.body); return { ok: true, json: async () => ({ messages: [{ id: 'x' }] }) }; });

  assert.equal((await api('POST', '/api/whatsapp/broadcast', { token: student.token, body: { audience: 'parents', text: 'hello' } })).status, 403);
  assert.equal((await api('POST', '/api/whatsapp/broadcast', { token: admin.token, body: { audience: 'nobody', text: 'hello' } })).status, 400);

  const a = await api('POST', '/api/whatsapp/alerts/attendance', { token: admin.token, body: { threshold: 75 } });
  assert.equal(a.json.result.students, 1);
  assert.equal(a.json.result.sent, 1);
  assert.match(out.at(-1), /ravi's attendance is 60%/);

  const f = await api('POST', '/api/whatsapp/alerts/fees', { token: admin.token });
  assert.equal(f.json.result.fees, 1);
  assert.equal(f.json.result.sent, 1, 'student has not opted in, parent has');

  const b = await api('POST', '/api/whatsapp/broadcast', { token: admin.token, body: { audience: 'parents', text: 'Holiday tomorrow' } });
  assert.equal(b.json.result.recipients, 1);
  const log = await api('GET', '/api/whatsapp/messages', { token: admin.token });
  assert.ok(log.json.messages.some((m) => m.body.includes('Holiday tomorrow')));
  const raw = db.prepare('SELECT body_enc FROM wa_messages ORDER BY rowid DESC LIMIT 1').get().body_enc;
  assert.ok(raw.startsWith('enc:v1:'), 'message bodies are encrypted at rest');
});

test('admission enquiry: public, validated, de-duplicated, spam-guarded, referral-tracked', async () => {
  wa.setTransport(async () => ({ ok: true, json: async () => ({ messages: [{ id: 'ack' }] }) }));
  const ref = await api('GET', '/api/me/referral', { token: student.token });
  assert.match(ref.json.code, /^[0-9A-F]{8}$/);
  assert.match(ref.json.link, /https:\/\/college\.test\/enquiry\.html\?ref=/);
  assert.match(ref.json.whatsappShare, /^https:\/\/wa\.me\/\?text=/);

  assert.equal((await api('POST', '/api/leads/enquiry', { body: { name: 'A', phone: '123' } })).status, 400);
  assert.equal((await api('POST', '/api/leads/enquiry', { body: { website: 'http://spam', name: 'Bot Bot', phone: '9123456789' } })).status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM leads').get().c, 0, 'honeypot creates nothing');

  const r1 = await api('POST', '/api/leads/enquiry', { body: { name: 'Sita Devi', phone: '91234 56789', course: 'B.Tech CSE', city: 'Kurnool', whatsappConsent: true, ref: ref.json.code, source: 'website' } });
  assert.equal(r1.status, 201);
  const r2 = await api('POST', '/api/leads/enquiry', { body: { name: 'Sita Devi', phone: '9123456789', message: 'Hostel available?' } });
  assert.equal(r2.json.repeat, true);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM leads').get().c, 1);
  assert.ok(db.prepare('SELECT phone_enc FROM leads').get().phone_enc.startsWith('enc:v1:'));

  assert.equal((await api('GET', '/api/leads', { token: student.token })).status, 403);
  assert.equal((await api('GET', '/api/leads')).status, 401);
  const list = await api('GET', '/api/leads', { token: admin.token });
  assert.equal(list.json.leads.length, 1);
  assert.equal(list.json.leads[0].source, 'referral');
  assert.equal(list.json.leads[0].phone, '919123456789');
  const id = list.json.leads[0].id;

  assert.equal((await api('PATCH', `/api/leads/${id}`, { token: admin.token, body: { stage: 'flying' } })).status, 400);
  const up = await api('PATCH', `/api/leads/${id}`, { token: admin.token, body: { stage: 'contacted', nextFollowup: '2020-01-01', note: 'Called, will visit' } });
  assert.equal(up.json.lead.stage, 'contacted');
  assert.ok(up.json.lead.activities.some((a) => a.kind === 'stage'));
  const stats = (await api('GET', '/api/leads/stats', { token: admin.token })).json.stats;
  assert.equal(stats.total, 1);
  assert.equal(stats.byStage.contacted, 1);
  assert.equal(stats.followupsDue, 1);
  assert.equal(stats.topReferrers[0].name, 'ravi');

  const msg = await api('POST', `/api/leads/${id}/whatsapp`, { token: admin.token, body: { text: 'Visit us on Saturday' } });
  assert.equal(msg.json.status, 'sent');
});


test('cloud mode: opt-in requires a WhatsApp code; wrong/expired codes fail; unverified numbers get nothing', async () => {
  Object.assign(process.env, { WHATSAPP_TOKEN: 'tok', WHATSAPP_PHONE_NUMBER_ID: '555' });
  const sent = [];
  wa.setTransport(async (_u, opts) => { sent.push(JSON.parse(opts.body)); return { ok: true, json: async () => ({ messages: [{ id: 'm' + sent.length }] }) }; });
  db.prepare('DELETE FROM wa_contacts WHERE user_id=?').run(student.id);
  const r = await api('PUT', '/api/whatsapp/me', { token: student.token, body: { phone: '90000 22222', optIn: true } });
  assert.equal(r.json.needsVerification, true);
  assert.equal(db.prepare('SELECT opted_in FROM wa_contacts WHERE user_id=?').get(student.id).opted_in, 0);
  const code = /code is (\d{6})/.exec(sent[0].text.body)[1];
  // unverified contact cannot be messaged
  assert.equal((await wa.sendToUser({ userId: student.id, text: 'hi', force: true })).status, 'unverified');
  assert.equal((await api('POST', '/api/whatsapp/me/verify', { token: student.token, body: { code: '000000' } })).status, 400);
  const ok = await api('POST', '/api/whatsapp/me/verify', { token: student.token, body: { code } });
  assert.equal(ok.json.contact.optedIn, true);
  assert.equal(db.prepare('SELECT opted_in FROM wa_contacts WHERE user_id=?').get(student.id).opted_in, 1);
  // code is single use
  assert.equal((await api('POST', '/api/whatsapp/me/verify', { token: student.token, body: { code } })).status, 400);
  delete process.env.WHATSAPP_TOKEN; delete process.env.WHATSAPP_PHONE_NUMBER_ID; wa.setTransport(null);
});

test('automation: admin config validated; link mode never auto-sends', async () => {
  const bad = await api('PUT', '/api/whatsapp/automation/attendance_alerts', { token: admin.token, body: { enabled: true, config: { threshold: 500 } } });
  assert.equal(bad.status, 400);
  const good = await api('PUT', '/api/whatsapp/automation/fee_reminders', { token: admin.token, body: { enabled: true, config: { everyDays: 3 } } });
  assert.equal(good.json.automation.config.everyDays, 3);
  assert.equal((await api('PUT', '/api/whatsapp/automation/nope', { token: admin.token, body: { enabled: true } })).status, 404);
  assert.equal((await api('GET', '/api/whatsapp/automation', { token: student.token })).status, 403);
  const run = await api('POST', '/api/whatsapp/automation/run-now', { token: admin.token });
  assert.equal(run.json.result.skipped, 'link-mode');
});
