// Lightweight production monitoring: request latency/error stats, slow/5xx logging as JSON lines,
// and throttled email alerts (needs SMTP + ALERT_EMAIL). No external service required.
const fs = require('fs');
const WINDOW = 2000;
const SLOW_MS = Number(process.env.SLOW_REQUEST_MS || 1500);
const startedAt = Date.now();
const recent = []; // { t, ms, status }
const totals = { requests: 0, s2xx: 0, s3xx: 0, s4xx: 0, s5xx: 0 };
let lastAlertAt = 0; const alertLog = [];

function middleware(req, res, next) {
  const t0 = process.hrtime.bigint();
  res.on('finish', () => {
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    const status = res.statusCode;
    totals.requests += 1; totals[`s${Math.floor(status / 100)}xx`] = (totals[`s${Math.floor(status / 100)}xx`] || 0) + 1;
    recent.push({ t: Date.now(), ms, status }); if (recent.length > WINDOW) recent.shift();
    if (status >= 500 || ms > SLOW_MS || process.env.LOG_REQUESTS === '1') {
      console.log(JSON.stringify({ level: status >= 500 ? 'error' : ms > SLOW_MS ? 'warn' : 'info', msg: 'request', id: req.id, method: req.method, path: String(req.originalUrl).split('?')[0], status, ms: Math.round(ms), user: req.user?.id || null }));
    }
  });
  next();
}

const pct = (arr, p) => (arr.length ? Math.round(arr[Math.min(arr.length - 1, Math.floor(arr.length * p))]) : 0);

function snapshot() {
  const now = Date.now(); const last5 = recent.filter((r) => now - r.t < 5 * 60 * 1000);
  const lat = recent.map((r) => r.ms).sort((a, b) => a - b);
  let dbBytes = null; try { dbBytes = fs.statSync(require('./backup').dbPath ? require('./backup').dbPath() : process.env.DB_PATH).size; } catch { /* in-memory or missing */ }
  let backup = null; try { backup = require('./backup').status(); } catch { /* backups not configured */ }
  const mem = process.memoryUsage();
  return {
    uptimeSeconds: Math.round((now - startedAt) / 1000), node: process.version,
    requests: { ...totals, windowSize: recent.length, p50ms: pct(lat, 0.5), p95ms: pct(lat, 0.95), p99ms: pct(lat, 0.99) },
    last5min: { requests: last5.length, errors5xx: last5.filter((r) => r.status >= 500).length, errors4xx: last5.filter((r) => r.status >= 400 && r.status < 500).length },
    memoryMB: { rss: Math.round(mem.rss / 1048576), heapUsed: Math.round(mem.heapUsed / 1048576) },
    dbBytes, backup: backup && { enabled: backup.enabled, lastSuccessAt: backup.lastSuccessAt, lastVerifyOk: backup.lastVerifyOk, lastError: backup.lastError },
    alerting: { emailConfigured: Boolean(process.env.ALERT_EMAIL && process.env.SMTP_HOST), recent: alertLog.slice(-5) },
  };
}

async function alert(subject, detail) {
  alertLog.push({ at: new Date().toISOString(), subject });
  console.error(JSON.stringify({ level: 'alert', subject, detail: String(detail).slice(0, 500) }));
  const to = process.env.ALERT_EMAIL; if (!to) return false;
  try {
    const { sendEmail, isConfigured } = require('./email'); if (!isConfigured()) return false;
    const r = await sendEmail(to, `[${process.env.COLLEGE_NAME || 'EduAI'}] ${subject}`, `<p>${String(subject).replace(/[<>&]/g, '')}</p><pre>${String(detail).replace(/[<>&]/g, '').slice(0, 1500)}</pre>`);
    return r.ok;
  } catch { return false; }
}

// Called every minute: alert on error bursts and backup failures (at most one email per 30 min).
function check() {
  const s = snapshot(); const threshold = Number(process.env.ALERT_5XX_THRESHOLD || 10);
  const problems = [];
  if (s.last5min.errors5xx >= threshold) problems.push(`${s.last5min.errors5xx} server errors in the last 5 minutes`);
  if (s.backup && s.backup.enabled && s.backup.lastError) problems.push(`Backup problem: ${s.backup.lastError}`);
  if (!problems.length || Date.now() - lastAlertAt < 30 * 60 * 1000) return null;
  lastAlertAt = Date.now();
  return alert('Platform needs attention', problems.join('\n'));
}

function start() {
  const t = setInterval(() => { try { check(); } catch (e) { console.error('[monitor] check failed', e?.message); } }, 60 * 1000); t.unref();
  process.on('uncaughtException', async (e) => {
    console.error(JSON.stringify({ level: 'fatal', msg: 'uncaughtException', error: e?.stack || String(e) }));
    try { await Promise.race([alert('Server crashed (restarting)', e?.stack || e), new Promise((r) => setTimeout(r, 3000))]); } catch { /* ignore */ }
    process.exit(1);
  });
}

module.exports = { middleware, snapshot, check, alert, start };
