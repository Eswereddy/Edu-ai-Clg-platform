// Admissions lead CRM + referrals: turns website / WhatsApp / referral enquiries into a tracked pipeline.
const crypto = require('crypto');
const { db } = require('./db');
const { encrypt, decrypt, hashIndex } = require('./crypto');
const wa = require('./whatsapp');
const audit = require('./audit');

db.exec(`
CREATE TABLE IF NOT EXISTS leads (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  phone_enc TEXT NOT NULL,
  phone_hash TEXT NOT NULL UNIQUE,
  email_enc TEXT,
  course TEXT,
  city TEXT,
  message TEXT,
  source TEXT NOT NULL DEFAULT 'website',
  referrer_id TEXT,
  stage TEXT NOT NULL DEFAULT 'new',
  assigned_to TEXT,
  next_followup TEXT,
  wa_consent INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_leads_stage ON leads(stage, created_at);
CREATE TABLE IF NOT EXISTS lead_activities (
  id TEXT PRIMARY KEY,
  lead_id TEXT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  note TEXT,
  by_user TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS referral_codes (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  code TEXT NOT NULL UNIQUE
);
`);

const STAGES = ['new', 'contacted', 'visit', 'applied', 'admitted', 'lost'];
const SOURCES = ['website', 'whatsapp', 'referral', 'walk-in', 'social', 'other'];
const uid = () => crypto.randomUUID();
const fail = (m, status = 400) => Object.assign(new Error(m), { status });
const clip = (v, n) => String(v ?? '').trim().slice(0, n);

function activity(leadId, kind, note, by) {
  db.prepare('INSERT INTO lead_activities (id, lead_id, kind, note, by_user) VALUES (?,?,?,?,?)').run(uid(), leadId, kind, clip(note, 1000) || null, by || null);
}

function referralCodeFor(userId) {
  const row = db.prepare('SELECT code FROM referral_codes WHERE user_id=?').get(userId);
  if (row) return row.code;
  const code = hashIndex('ref:' + userId).slice(0, 8).toUpperCase();
  db.prepare('INSERT OR IGNORE INTO referral_codes (user_id, code) VALUES (?,?)').run(userId, code);
  return code;
}

async function createEnquiry(input, { ip } = {}) {
  const name = clip(input.name, 100);
  if (name.length < 2) throw fail('Please enter your name.');
  const phone = wa.normalizePhone(input.phone);
  const email = clip(input.email, 150);
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw fail('Enter a valid email or leave it blank.');
  const source = SOURCES.includes(input.source) ? input.source : 'website';
  let referrerId = null;
  if (input.ref) referrerId = db.prepare('SELECT user_id FROM referral_codes WHERE code=?').get(String(input.ref).toUpperCase().slice(0, 12))?.user_id || null;
  const hash = hashIndex(phone);
  const consent = input.whatsappConsent === true || input.whatsappConsent === 'true' || input.whatsappConsent === 'on';

  const existing = db.prepare('SELECT id FROM leads WHERE phone_hash=?').get(hash);
  let leadId; let repeat = false;
  if (existing) {
    leadId = existing.id; repeat = true;
    activity(leadId, 'repeat-enquiry', `Enquired again: ${clip(input.message, 300) || '(no message)'}`);
    db.prepare("UPDATE leads SET updated_at=datetime('now') WHERE id=?").run(leadId);
  } else {
    leadId = uid();
    db.prepare('INSERT INTO leads (id, name, phone_enc, phone_hash, email_enc, course, city, message, source, referrer_id, wa_consent) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(leadId, name, encrypt(phone), hash, email ? encrypt(email) : null, clip(input.course, 80) || null, clip(input.city, 80) || null, clip(input.message, 1000) || null, referrerId ? 'referral' : source, referrerId, consent ? 1 : 0);
    activity(leadId, 'created', `Enquiry received via ${referrerId ? 'referral' : source}`);
  }
  audit.record(null, repeat ? 'repeat' : 'create', 'lead', leadId, { source });

  // Friendly acknowledgement — only with explicit WhatsApp consent.
  let ack = null;
  if (consent) {
    const row = wa.ensureContactForPhone(phone, true);
    ack = await wa.sendToContact({ row, kind: 'lead-ack', text: `Hi ${name.split(' ')[0]}! 👋 Thanks for your interest in our college${input.course ? ` (${clip(input.course, 60)})` : ''}. Our admissions team will contact you shortly. Reply HELP anytime.` });
    if (ack?.status === 'link') ack = { status: 'link' }; // never expose a link carrying someone else's number
  }
  return { id: leadId, repeat, ack: ack?.status || null };
}

const view = (r) => ({
  id: r.id, name: r.name, phone: decrypt(r.phone_enc), email: r.email_enc ? decrypt(r.email_enc) : '', course: r.course, city: r.city,
  message: r.message, source: r.source, stage: r.stage, assignedTo: r.assigned_to, nextFollowup: r.next_followup,
  whatsappConsent: !!r.wa_consent, referrerId: r.referrer_id, createdAt: r.created_at, updatedAt: r.updated_at,
});

function list({ stage, q, dueOnly } = {}) {
  let sql = 'SELECT * FROM leads WHERE 1=1'; const params = [];
  if (stage && STAGES.includes(stage)) { sql += ' AND stage=?'; params.push(stage); }
  if (dueOnly) { sql += " AND next_followup IS NOT NULL AND next_followup <= date('now') AND stage NOT IN ('admitted','lost')"; }
  sql += ' ORDER BY created_at DESC LIMIT 500';
  let rows = db.prepare(sql).all(...params).map(view);
  if (q) { const n = String(q).toLowerCase(); rows = rows.filter((l) => `${l.name} ${l.phone} ${l.course || ''} ${l.city || ''}`.toLowerCase().includes(n)); }
  return rows;
}

function detail(id) {
  const r = db.prepare('SELECT * FROM leads WHERE id=?').get(id);
  if (!r) return null;
  return { ...view(r), activities: db.prepare('SELECT kind, note, by_user, created_at FROM lead_activities WHERE lead_id=? ORDER BY rowid DESC').all(id) };
}

function update(id, patch, by) {
  const r = db.prepare('SELECT * FROM leads WHERE id=?').get(id);
  if (!r) throw fail('Lead not found', 404);
  if (patch.stage !== undefined) {
    if (!STAGES.includes(patch.stage)) throw fail('Invalid stage');
    if (patch.stage !== r.stage) { db.prepare("UPDATE leads SET stage=?, updated_at=datetime('now') WHERE id=?").run(patch.stage, id); activity(id, 'stage', `${r.stage} → ${patch.stage}`, by); }
  }
  if (patch.nextFollowup !== undefined) {
    const d = patch.nextFollowup === '' || patch.nextFollowup === null ? null : String(patch.nextFollowup);
    if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw fail('nextFollowup must be YYYY-MM-DD');
    db.prepare("UPDATE leads SET next_followup=?, updated_at=datetime('now') WHERE id=?").run(d, id);
  }
  if (patch.assignedTo !== undefined) db.prepare("UPDATE leads SET assigned_to=?, updated_at=datetime('now') WHERE id=?").run(clip(patch.assignedTo, 80) || null, id);
  if (patch.note) activity(id, 'note', patch.note, by);
  audit.record(by, 'update', 'lead', id, { stage: patch.stage });
  return detail(id);
}

function stats() {
  const byStage = Object.fromEntries(STAGES.map((s) => [s, 0]));
  for (const r of db.prepare('SELECT stage, COUNT(*) c FROM leads GROUP BY stage').all()) byStage[r.stage] = r.c;
  const total = Object.values(byStage).reduce((a, b) => a + b, 0);
  const bySource = db.prepare('SELECT source, COUNT(*) c FROM leads GROUP BY source ORDER BY c DESC').all();
  const topReferrers = db.prepare(`SELECT u.name, COUNT(*) leads, SUM(l.stage='admitted') admitted FROM leads l JOIN users u ON u.id=l.referrer_id GROUP BY l.referrer_id ORDER BY leads DESC LIMIT 5`).all();
  const due = db.prepare("SELECT COUNT(*) c FROM leads WHERE next_followup IS NOT NULL AND next_followup <= date('now') AND stage NOT IN ('admitted','lost')").get().c;
  const last7 = db.prepare("SELECT COUNT(*) c FROM leads WHERE created_at >= datetime('now','-7 day')").get().c;
  return { total, byStage, bySource, topReferrers, followupsDue: due, last7Days: last7, conversionPct: total ? Math.round((byStage.admitted / total) * 1000) / 10 : 0 };
}

module.exports = { STAGES, createEnquiry, list, detail, update, stats, referralCodeFor };
