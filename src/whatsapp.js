// WhatsApp integration.
//
//  * "cloud" mode  — Meta WhatsApp Cloud API (free test number / 1000 free service conversations a month):
//        WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_VERIFY_TOKEN, WHATSAPP_APP_SECRET
//        optional WHATSAPP_TEMPLATE_NAME (+ WHATSAPP_TEMPLATE_LANG, default en) for messages outside the 24h window
//  * "link" mode   — no credentials needed: every message is produced as a wa.me click-to-chat link that a
//                    staff member (or the person) taps to send from their own WhatsApp. Works for free, today.
//
// Phone numbers are encrypted at rest (src/crypto.js) and looked up by keyed hash. Nothing is sent to a
// person who has not opted in; STOP / START replies are honoured automatically.
const crypto = require('crypto');
const { db } = require('./db');
const { encrypt, decrypt, hashIndex } = require('./crypto');
const audit = require('./audit');

db.exec(`
CREATE TABLE IF NOT EXISTS wa_contacts (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  phone_enc TEXT NOT NULL,
  phone_hash TEXT NOT NULL UNIQUE,
  opted_in INTEGER NOT NULL DEFAULT 0,
  opted_in_at TEXT,
  opted_out_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_wa_contacts_user ON wa_contacts(user_id) WHERE user_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS wa_messages (
  id TEXT PRIMARY KEY,
  contact_id TEXT,
  phone_hash TEXT,
  direction TEXT NOT NULL CHECK(direction IN ('in','out')),
  kind TEXT NOT NULL DEFAULT 'text',
  body_enc TEXT,
  status TEXT NOT NULL DEFAULT 'queued',   -- queued | sent | link | failed | received
  provider_id TEXT,
  error TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_wa_messages_time ON wa_messages(created_at);
`);

function uid() { return crypto.randomUUID(); }
function fail(message, status = 400) { return Object.assign(new Error(message), { status }); }

// ----------------------------------------------------------------- config
function getConfig(env = process.env) {
  const token = (env.WHATSAPP_TOKEN || '').trim();
  const phoneId = (env.WHATSAPP_PHONE_NUMBER_ID || '').trim();
  return {
    mode: token && phoneId ? 'cloud' : 'link',
    token, phoneId,
    verifyToken: (env.WHATSAPP_VERIFY_TOKEN || '').trim(),
    appSecret: (env.WHATSAPP_APP_SECRET || '').trim(),
    template: (env.WHATSAPP_TEMPLATE_NAME || '').trim(),
    templateLang: (env.WHATSAPP_TEMPLATE_LANG || 'en').trim(),
    apiVersion: (env.WHATSAPP_API_VERSION || 'v21.0').trim(),
    defaultCountry: (env.WHATSAPP_DEFAULT_COUNTRY_CODE || '91').trim(),
  };
}

function normalizePhone(raw, cc = getConfig().defaultCountry) {
  let d = String(raw || '').replace(/[^\d]/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 10) d = cc + d;                       // local number -> add country code
  if (d.length === 11 && d.startsWith('0')) d = cc + d.slice(1);
  if (d.length < 11 || d.length > 15) throw fail('Enter a valid mobile number (with country code if outside India).');
  return d;
}

// Swappable for tests.
let transport = (url, opts) => fetch(url, opts);
function setTransport(fn) { transport = fn || ((url, opts) => fetch(url, opts)); }

// ----------------------------------------------------------------- contacts
function maskPhone(p) { return p.length <= 4 ? p : '•'.repeat(p.length - 4) + p.slice(-4); }

function contactView(row) {
  if (!row) return null;
  const phone = decrypt(row.phone_enc);
  return { id: row.id, userId: row.user_id, phone, phoneMasked: maskPhone(phone), optedIn: !!row.opted_in, optedInAt: row.opted_in_at };
}

function getContactByUser(userId) {
  return contactView(db.prepare('SELECT * FROM wa_contacts WHERE user_id=?').get(userId));
}

function setContact({ userId, phone, optIn }) {
  const normalized = normalizePhone(phone);
  const hash = hashIndex(normalized);
  const taken = db.prepare('SELECT user_id FROM wa_contacts WHERE phone_hash=?').get(hash);
  if (taken && taken.user_id !== userId) throw fail('This number is already linked to another account.', 409);
  const existing = db.prepare('SELECT * FROM wa_contacts WHERE user_id=?').get(userId);
  const flag = optIn ? 1 : 0;
  if (existing) {
    db.prepare(`UPDATE wa_contacts SET phone_enc=?, phone_hash=?, opted_in=?,
        opted_in_at = CASE WHEN ?=1 AND opted_in=0 THEN datetime('now') ELSE opted_in_at END,
        opted_out_at = CASE WHEN ?=0 AND opted_in=1 THEN datetime('now') ELSE opted_out_at END WHERE id=?`)
      .run(encrypt(normalized), hash, flag, flag, flag, existing.id);
  } else {
    db.prepare('INSERT INTO wa_contacts (id, user_id, phone_enc, phone_hash, opted_in, opted_in_at) VALUES (?,?,?,?,?,?)')
      .run(uid(), userId, encrypt(normalized), hash, flag, flag ? new Date().toISOString().slice(0, 19).replace('T', ' ') : null);
  }
  audit.record(userId, optIn ? 'opt-in' : 'opt-out', 'whatsapp', userId);
  return getContactByUser(userId);
}

/** Contact for a phone that may not belong to a user (e.g. an admission enquiry). Reuses an existing row. */
function ensureContactForPhone(phone, optIn) {
  const normalized = normalizePhone(phone);
  const hash = hashIndex(normalized);
  let row = db.prepare('SELECT * FROM wa_contacts WHERE phone_hash=?').get(hash);
  if (!row) {
    db.prepare('INSERT INTO wa_contacts (id, user_id, phone_enc, phone_hash, opted_in, opted_in_at) VALUES (?,?,?,?,?,?)')
      .run(uid(), null, encrypt(normalized), hash, optIn ? 1 : 0, optIn ? new Date().toISOString().slice(0, 19).replace('T', ' ') : null);
    row = db.prepare('SELECT * FROM wa_contacts WHERE phone_hash=?').get(hash);
  } else if (optIn && !row.opted_in) {
    db.prepare("UPDATE wa_contacts SET opted_in=1, opted_in_at=datetime('now') WHERE id=?").run(row.id);
    row = db.prepare('SELECT * FROM wa_contacts WHERE id=?').get(row.id);
  }
  return row;
}

// ----------------------------------------------------------------- number verification (OTP)
const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_PER_HOUR = 3;
const OTP_MAX_ATTEMPTS = 5;
const otpHash = (userId, code) => hashIndex(`otp:${userId}:${code}`);

/** Cloud mode: save the number (not opted in yet) and WhatsApp a 6-digit code to it. */
async function requestOptIn({ userId, phone }) {
  const normalized = normalizePhone(phone);
  const hash = hashIndex(normalized);
  const taken = db.prepare('SELECT * FROM wa_contacts WHERE phone_hash=?').get(hash);
  if (taken && taken.user_id && taken.user_id !== userId) {
    if (taken.verified_at) throw fail('This number is already linked to another account.', 409);
    db.prepare('DELETE FROM wa_contacts WHERE id=?').run(taken.id); // an unproven claim never blocks the real owner
  }
  const mine = db.prepare('SELECT * FROM wa_contacts WHERE user_id=?').get(userId);
  if (mine && mine.phone_hash === hash && mine.verified_at && mine.opted_in) return { verified: true, contact: getContactByUser(userId) };
  const recent = db.prepare('SELECT COUNT(*) n FROM wa_otps WHERE user_id=? AND created_at>?').get(userId, Date.now() - 3600000).n;
  if (recent >= OTP_PER_HOUR) throw fail('Too many codes requested. Try again in an hour.', 429);
  if (mine) {
    db.prepare('UPDATE wa_contacts SET phone_enc=?, phone_hash=?, opted_in=0, verified_at=? WHERE id=?')
      .run(encrypt(normalized), hash, mine.phone_hash === hash ? mine.verified_at : null, mine.id);
  } else {
    db.prepare('INSERT INTO wa_contacts (id, user_id, phone_enc, phone_hash, opted_in) VALUES (?,?,?,?,0)').run(uid(), userId, encrypt(normalized), hash);
  }
  const code = String(crypto.randomInt(100000, 1000000));
  db.prepare('INSERT INTO wa_otps (id, user_id, code_hash, expires_at, created_at) VALUES (?,?,?,?,?)')
    .run(uid(), userId, otpHash(userId, code), Date.now() + OTP_TTL_MS, Date.now());
  const row = db.prepare('SELECT * FROM wa_contacts WHERE user_id=?').get(userId);
  const sent = await sendToContact({ row, text: `🔐 Your EduAI verification code is ${code}. It expires in 10 minutes. If you did not ask for this, ignore it.`, kind: 'otp' });
  if (!sent.ok) throw fail('Could not send the verification code on WhatsApp. Check the number and try again.', 502);
  audit.record(userId, 'otp-requested', 'whatsapp', userId);
  return { verified: false, pending: true, contact: getContactByUser(userId) };
}

function confirmOptIn({ userId, code }) {
  const otp = db.prepare('SELECT * FROM wa_otps WHERE user_id=? AND used=0 ORDER BY created_at DESC LIMIT 1').get(userId);
  if (!otp || otp.expires_at < Date.now()) throw fail('That code has expired. Request a new one.', 400);
  if (otp.attempts >= OTP_MAX_ATTEMPTS) throw fail('Too many wrong attempts. Request a new code.', 429);
  db.prepare('UPDATE wa_otps SET attempts=attempts+1 WHERE id=?').run(otp.id);
  const a = Buffer.from(otpHash(userId, String(code || '').trim())); const b = Buffer.from(otp.code_hash);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw fail('Incorrect code.', 400);
  db.prepare('UPDATE wa_otps SET used=1 WHERE id=?').run(otp.id);
  db.prepare("UPDATE wa_contacts SET verified_at=datetime('now'), opted_in=1, opted_in_at=datetime('now') WHERE user_id=?").run(userId);
  audit.record(userId, 'opt-in', 'whatsapp', userId, { verified: true });
  return getContactByUser(userId);
}

// ----------------------------------------------------------------- sending
function logMessage({ contactId, phoneHash, direction, kind, body, status, providerId, error, createdBy }) {
  const id = uid();
  db.prepare('INSERT INTO wa_messages (id, contact_id, phone_hash, direction, kind, body_enc, status, provider_id, error, created_by) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(id, contactId || null, phoneHash || null, direction, kind || 'text', encrypt(body), status, providerId || null, error || null, createdBy || null);
  return id;
}

function waLink(phone, text) {
  return `https://wa.me/${phone}?text=${encodeURIComponent(text)}`;
}

async function cloudSend(cfg, to, text) {
  const url = `https://graph.facebook.com/${cfg.apiVersion}/${cfg.phoneId}/messages`;
  const call = async (payload) => {
    const res = await transport(url, { method: 'POST', headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ messaging_product: 'whatsapp', to, ...payload }) });
    const json = await res.json().catch(() => ({}));
    return { ok: res.ok, json };
  };
  let r = await call({ type: 'text', text: { body: text.slice(0, 4000), preview_url: false } });
  // Outside the 24h customer-service window only approved templates are allowed.
  if (!r.ok && cfg.template && [131047, 131051, 470].includes(r.json?.error?.code)) {
    r = await call({ type: 'template', template: { name: cfg.template, language: { code: cfg.templateLang }, components: [{ type: 'body', parameters: [{ type: 'text', text: text.slice(0, 1000) }] }] } });
  }
  if (!r.ok) throw new Error(r.json?.error?.message || 'WhatsApp API error');
  return r.json?.messages?.[0]?.id || null;
}

/** Sends (or, in link mode, prepares) a message to a user who has opted in. */
async function sendToUser({ userId, text, kind = 'text', createdBy = null, force = false }) {
  const row = db.prepare('SELECT * FROM wa_contacts WHERE user_id=?').get(userId);
  if (!row) return { ok: false, status: 'no-number' };
  if (!row.opted_in && !force) return { ok: false, status: 'not-opted-in' };
  // In cloud mode, never message a number its owner has not proven they control.
  if (getConfig().mode === 'cloud' && !row.verified_at && kind !== 'otp') return { ok: false, status: 'unverified' };
  return sendToContact({ row, text, kind, createdBy });
}

async function sendToContact({ row, text, kind = 'text', createdBy = null }) {
  const cfg = getConfig();
  const phone = decrypt(row.phone_enc);
  const base = { contactId: row.id, phoneHash: row.phone_hash, direction: 'out', kind, body: text, createdBy };
  if (cfg.mode === 'link') {
    logMessage({ ...base, status: 'link' });
    return { ok: true, status: 'link', link: waLink(phone, text) };
  }
  try {
    const providerId = await cloudSend(cfg, phone, text);
    logMessage({ ...base, status: 'sent', providerId });
    return { ok: true, status: 'sent', providerId };
  } catch (e) {
    logMessage({ ...base, status: 'failed', error: e.message });
    return { ok: false, status: 'failed', error: e.message };
  }
}

async function sendMany(items, concurrency = 5) {
  const out = [];
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (i < items.length) { const it = items[i++]; out.push(await sendToUser(it)); }
  }));
  return out;
}

// ----------------------------------------------------------------- audiences & alerts
function guardiansOf(studentId) {
  const ids = new Set();
  for (const p of db.prepare("SELECT id FROM users WHERE role='parent' AND linked_student_id=?").all(studentId)) ids.add(p.id);
  for (const l of db.prepare("SELECT parent_id FROM parent_child_links WHERE student_id=? AND status='approved'").all(studentId)) ids.add(l.parent_id);
  return [...ids];
}

function attendanceSummary(studentId) {
  const r = db.prepare("SELECT COUNT(*) total, SUM(CASE WHEN status IN ('present','late') THEN 1 ELSE 0 END) ok FROM attendance WHERE student_id=?").get(studentId);
  const total = r.total || 0;
  return { total, pct: total ? Math.round(((r.ok || 0) / total) * 100) : null };
}

function lowAttendance(threshold = 75) {
  const rows = db.prepare("SELECT s.student_id, u.name FROM (SELECT DISTINCT student_id FROM attendance) s JOIN users u ON u.id = s.student_id").all();
  return rows.map((r) => ({ ...r, ...attendanceSummary(r.student_id) })).filter((r) => r.pct !== null && r.pct < threshold);
}

/** True if this user already got a message of this kind in the last `days` days. */
function alreadySent(userId, kind, days) {
  if (!days) return false;
  return !!db.prepare(`SELECT 1 FROM wa_messages m JOIN wa_contacts c ON c.id=m.contact_id
    WHERE c.user_id=? AND m.kind=? AND m.direction='out' AND m.status IN ('sent','delivered','read','link')
    AND m.created_at > datetime('now', ?) LIMIT 1`).get(userId, kind, `-${Number(days)} days`);
}

async function sendAttendanceAlerts({ threshold = 75, createdBy, dedupeDays = 0 }) {
  const items = [];
  const low = lowAttendance(threshold);
  for (const s of low) {
    const msg = `📅 EduAI attendance alert\n${s.name}'s attendance is ${s.pct}% (below ${threshold}%). Please make sure classes are not missed.\nReply ATTENDANCE any time for the latest figure.`;
    for (const parentId of guardiansOf(s.student_id)) if (!alreadySent(parentId, 'attendance-alert', dedupeDays)) items.push({ userId: parentId, text: msg, kind: 'attendance-alert', createdBy });
  }
  const results = await sendMany(items);
  return { students: low.length, attempted: items.length, ...tally(results) };
}

async function sendFeeReminders({ createdBy, dedupeDays = 0 }) {
  const due = db.prepare("SELECT f.student_id, f.amount, f.due_date, u.name FROM fees f JOIN users u ON u.id=f.student_id WHERE f.status IN ('pending','overdue')").all();
  const items = [];
  for (const f of due) {
    const msg = `💰 EduAI fee reminder\n${f.name}: ₹${f.amount}${f.due_date ? ` due ${f.due_date}` : ''}. Pay at the college office or the parent portal. Reply FEES for your pending list.`;
    for (const rid of [...guardiansOf(f.student_id), f.student_id]) {
      if (!alreadySent(rid, 'fee-reminder', dedupeDays)) items.push({ userId: rid, text: msg, kind: 'fee-reminder', createdBy });
    }
  }
  const results = await sendMany(items);
  return { fees: due.length, attempted: items.length, ...tally(results) };
}

function tally(results) {
  const t = { sent: 0, links: 0, skipped: 0, failed: 0, links_list: [] };
  for (const r of results) {
    if (r.status === 'sent') t.sent++;
    else if (r.status === 'link') { t.links++; if (r.link) t.links_list.push(r.link); }
    else if (r.status === 'failed') t.failed++;
    else t.skipped++;
  }
  return t;
}

async function broadcast({ audience, text, createdBy }) {
  const roles = { students: ['student'], parents: ['parent'], faculty: ['faculty'], everyone: ['student', 'parent', 'faculty'] }[audience];
  if (!roles) throw fail('audience must be students, parents, faculty or everyone');
  const clean = String(text || '').trim();
  if (clean.length < 2 || clean.length > 1000) throw fail('Message must be 2-1000 characters.');
  const users = db.prepare(`SELECT c.user_id FROM wa_contacts c JOIN users u ON u.id=c.user_id WHERE c.opted_in=1 AND u.role IN (${roles.map(() => '?').join(',')})`).all(...roles);
  const results = await sendMany(users.map((u) => ({ userId: u.user_id, text: `📢 EduAI\n${clean}`, kind: 'broadcast', createdBy })));
  audit.record(createdBy, 'broadcast', 'whatsapp', audience, { recipients: users.length });
  return { recipients: users.length, ...tally(results) };
}

// ----------------------------------------------------------------- inbound bot
const HELP = 'EduAI bot 🤖\nReply:\n• ATTENDANCE – attendance %\n• FEES – pending fees\n• MARKS – latest marks\n• STOP – stop messages\n• START – resume messages';

function childrenOf(user) {
  if (user.role === 'student') return [user.id];
  if (user.role === 'parent') return require('./parentChildren').resolveChildrenIds({ id: user.id, linkedStudentId: user.linked_student_id });
  return [];
}

function answerFor(command, user) {
  const kids = childrenOf(user);
  if (!kids.length) return 'No student is linked to this number yet. Ask the college office to link your child to your account.';
  const nameOf = (id) => db.prepare('SELECT name FROM users WHERE id=?').get(id)?.name || 'Student';
  const parts = [];
  for (const id of kids.slice(0, 5)) {
    if (command === 'ATTENDANCE') {
      const a = attendanceSummary(id);
      parts.push(a.pct === null ? `${nameOf(id)}: no attendance recorded yet.` : `${nameOf(id)}: ${a.pct}% attendance (${a.total} classes recorded).`);
    } else if (command === 'FEES') {
      const f = db.prepare("SELECT amount, due_date, status FROM fees WHERE student_id=? AND status IN ('pending','overdue') ORDER BY due_date").all(id);
      parts.push(f.length ? `${nameOf(id)}:\n` + f.map((x) => `• ₹${x.amount}${x.due_date ? ` due ${x.due_date}` : ''} (${x.status})`).join('\n') : `${nameOf(id)}: no pending fees ✅`);
    } else if (command === 'MARKS') {
      const g = db.prepare('SELECT subject, exam_type, marks, max_marks FROM grades WHERE student_id=? ORDER BY created_at DESC LIMIT 5').all(id);
      parts.push(g.length ? `${nameOf(id)}:\n` + g.map((x) => `• ${x.subject} (${x.exam_type}): ${x.marks}/${x.max_marks}`).join('\n') : `${nameOf(id)}: no marks recorded yet.`);
    }
  }
  return parts.join('\n\n');
}

async function handleInboundText(fromPhone, text, providerId) {
  const phone = fromPhone.replace(/[^\d]/g, '');
  const hash = hashIndex(phone);
  const row = db.prepare('SELECT * FROM wa_contacts WHERE phone_hash=?').get(hash);
  logMessage({ contactId: row?.id, phoneHash: hash, direction: 'in', body: text, status: 'received', providerId });
  if (!row) return { reply: null, reason: 'unknown-number' }; // never answer or reveal anything to unknown numbers
  const word = String(text || '').trim().toUpperCase().split(/\s+/)[0];
  let reply;
  if (word === 'STOP' || word === 'UNSUBSCRIBE') {
    db.prepare("UPDATE wa_contacts SET opted_in=0, opted_out_at=datetime('now') WHERE id=?").run(row.id);
    audit.record(row.user_id, 'opt-out', 'whatsapp', row.user_id, { via: 'whatsapp' });
    reply = 'You will no longer receive EduAI messages. Reply START to resume.';
  } else if (word === 'START' || word === 'SUBSCRIBE') {
    db.prepare("UPDATE wa_contacts SET opted_in=1, opted_in_at=datetime('now') WHERE id=?").run(row.id);
    audit.record(row.user_id, 'opt-in', 'whatsapp', row.user_id, { via: 'whatsapp' });
    reply = 'Welcome back! You will receive EduAI updates again. Reply HELP for commands.';
  } else if (!row.opted_in) {
    return { reply: null, reason: 'not-opted-in' };
  } else if (['ATTENDANCE', 'FEES', 'MARKS'].includes(word)) {
    const user = db.prepare('SELECT id, role, linked_student_id FROM users WHERE id=?').get(row.user_id);
    reply = user ? answerFor(word, user) : HELP;
    audit.record(row.user_id, 'bot-query', 'whatsapp', word);
  } else {
    reply = HELP;
  }
  const sent = await sendToContact({ row: db.prepare('SELECT * FROM wa_contacts WHERE id=?').get(row.id), text: reply, kind: 'bot-reply' });
  return { reply, sent };
}

async function handleWebhookPayload(body) {
  const results = [];
  for (const entry of body?.entry || []) {
    for (const change of entry.changes || []) {
      for (const m of change.value?.messages || []) {
        if (m.type === 'text' && m.from) results.push(await handleInboundText(m.from, m.text?.body || '', m.id));
      }
      for (const s of change.value?.statuses || []) {
        if (s.id && s.status) db.prepare("UPDATE wa_messages SET status=? WHERE provider_id=? AND direction='out'").run(s.status === 'failed' ? 'failed' : s.status, s.id);
      }
    }
  }
  return results;
}

function verifySignature(rawBody, header, secret) {
  if (!secret) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(expected); const b = Buffer.from(String(header || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function recentMessages(limit = 50) {
  return db.prepare('SELECT * FROM wa_messages ORDER BY rowid DESC LIMIT ?').all(Math.min(200, limit)).map((m) => ({
    id: m.id, direction: m.direction, kind: m.kind, status: m.status, error: m.error, at: m.created_at, body: decrypt(m.body_enc),
  }));
}

function stats() {
  const c = db.prepare('SELECT COUNT(*) total, SUM(opted_in) opted FROM wa_contacts').get();
  const m = db.prepare("SELECT SUM(direction='out') sent, SUM(direction='in') received, SUM(status='failed') failed FROM wa_messages").get();
  const cfg = getConfig();
  return { mode: cfg.mode, webhookReady: !!(cfg.verifyToken && cfg.appSecret), template: !!cfg.template,
    contacts: c.total || 0, optedIn: c.opted || 0, sent: m.sent || 0, received: m.received || 0, failed: m.failed || 0 };
}

module.exports = {
  getConfig, normalizePhone, ensureContactForPhone, sendToContact, setTransport, setContact, getContactByUser, sendToUser, sendMany, broadcast,
  requestOptIn, confirmOptIn, sendAttendanceAlerts, sendFeeReminders, lowAttendance, handleInboundText, handleWebhookPayload,
  verifySignature, recentMessages, stats, waLink, guardiansOf,
};
