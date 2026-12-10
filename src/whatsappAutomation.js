// Scheduled WhatsApp automations an admin can switch on: weekly attendance alerts, weekly fee reminders,
// and auto-broadcast of new announcements. Runs only in Cloud API mode (in link mode nothing can be sent
// automatically). Recipients are de-duplicated so nobody is messaged twice inside the repeat window.
const { db } = require('./db');
const wa = require('./whatsapp');

const DEFAULTS = {
  attendance_alerts: { threshold: 75, everyDays: 7 },
  fee_reminders: { everyDays: 7 },
  announcements: {},
};

function ensureRows() {
  const ins = db.prepare('INSERT OR IGNORE INTO wa_automation (key, enabled, config) VALUES (?,0,?)');
  for (const [k, c] of Object.entries(DEFAULTS)) ins.run(k, JSON.stringify(c));
}

function list() {
  ensureRows();
  return db.prepare('SELECT * FROM wa_automation ORDER BY key').all().map((r) => ({
    key: r.key, enabled: !!r.enabled, config: { ...DEFAULTS[r.key], ...JSON.parse(r.config || '{}') }, lastRunAt: r.last_run_at, lastResult: r.last_result ? JSON.parse(r.last_result) : null,
  }));
}

function update(key, { enabled, config }) {
  ensureRows();
  if (!DEFAULTS[key]) throw Object.assign(new Error('Unknown automation'), { status: 404 });
  const cur = db.prepare('SELECT * FROM wa_automation WHERE key=?').get(key);
  const merged = { ...DEFAULTS[key], ...JSON.parse(cur.config || '{}') };
  if (config && typeof config === 'object') {
    if (config.threshold != null) { const t = Number(config.threshold); if (!Number.isInteger(t) || t < 1 || t > 100) throw Object.assign(new Error('threshold must be 1-100'), { status: 400 }); merged.threshold = t; }
    if (config.everyDays != null) { const d = Number(config.everyDays); if (!Number.isInteger(d) || d < 1 || d > 90) throw Object.assign(new Error('everyDays must be 1-90'), { status: 400 }); merged.everyDays = d; }
  }
  db.prepare('UPDATE wa_automation SET enabled=?, config=? WHERE key=?').run(enabled === undefined ? cur.enabled : (enabled ? 1 : 0), JSON.stringify(merged), key);
  return list().find((a) => a.key === key);
}

const due = (row, everyDays) => !row.last_run_at || (Date.now() - new Date(row.last_run_at.replace(' ', 'T') + 'Z').getTime()) >= everyDays * 86400000 - 60000;

async function runDue() {
  if (wa.getConfig().mode !== 'cloud') return { skipped: 'link-mode' };
  ensureRows();
  const out = {};
  for (const row of db.prepare("SELECT * FROM wa_automation WHERE enabled=1 AND key IN ('attendance_alerts','fee_reminders')").all()) {
    const cfg = { ...DEFAULTS[row.key], ...JSON.parse(row.config || '{}') };
    if (!due(row, cfg.everyDays)) continue;
    try {
      const result = row.key === 'attendance_alerts'
        ? await wa.sendAttendanceAlerts({ threshold: cfg.threshold, createdBy: 'automation', dedupeDays: cfg.everyDays })
        : await wa.sendFeeReminders({ createdBy: 'automation', dedupeDays: cfg.everyDays });
      delete result.links_list;
      out[row.key] = result;
      db.prepare("UPDATE wa_automation SET last_run_at=datetime('now'), last_result=? WHERE key=?").run(JSON.stringify(result), row.key);
    } catch (e) {
      out[row.key] = { error: e.message };
      console.error('[whatsapp-automation]', row.key, e.message);
    }
  }
  return out;
}

/** Called when an announcement is created. Never throws. */
async function onAnnouncement({ targetRole, title, body, createdBy }) {
  try {
    if (wa.getConfig().mode !== 'cloud') return;
    ensureRows();
    if (!db.prepare("SELECT enabled FROM wa_automation WHERE key='announcements'").get()?.enabled) return;
    const audience = { all: 'everyone', student: 'students', parent: 'parents', faculty: 'faculty' }[targetRole];
    if (!audience) return;
    await wa.broadcast({ audience, text: `${title}${body ? '\n' + body : ''}`.slice(0, 1000), createdBy: createdBy || 'automation' });
  } catch (e) { console.error('[whatsapp-automation] announcement broadcast failed:', e.message); }
}

let timer = null;
function start(intervalMs = 60 * 60 * 1000) {
  if (timer) return timer;
  timer = setInterval(() => runDue().catch((e) => console.error('[whatsapp-automation]', e.message)), intervalMs);
  if (timer.unref) timer.unref();
  return timer;
}
function stop() { if (timer) clearInterval(timer); timer = null; }

module.exports = { list, update, runDue, onAnnouncement, start, stop };
