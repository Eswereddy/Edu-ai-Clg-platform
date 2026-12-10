// Small input validators shared by services. Every failure is a 400 with a clear message.
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

function num(v, name, { min = -Infinity, max = Infinity, integer = false, fallback } = {}) {
  if (v === undefined || v === null || v === '') {
    if (fallback !== undefined) return fallback;
    throw bad(`${name} is required`);
  }
  const n = Number(v);
  if (!Number.isFinite(n)) throw bad(`${name} must be a number`);
  if (integer && !Number.isInteger(n)) throw bad(`${name} must be a whole number`);
  if (n < min || n > max) throw bad(`${name} must be between ${min} and ${max}`);
  return n;
}

function text(v, name, { max = 500, required = false } = {}) {
  const s = String(v ?? '').trim();
  if (required && !s) throw bad(`${name} is required`);
  if (s.length > max) throw bad(`${name} must be at most ${max} characters`);
  return s;
}

function isoDate(v, name, { required = true } = {}) {
  if (v === undefined || v === null || v === '') { if (required) throw bad(`${name} is required`); return null; }
  const s = String(v);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s + 'T00:00:00Z'))) throw bad(`${name} must be a date (YYYY-MM-DD)`);
  return s;
}

function oneOf(v, name, allowed) {
  if (!allowed.includes(v)) throw bad(`${name} must be one of: ${allowed.join(', ')}`);
  return v;
}

/** Throws 404 unless a user with this id (and optional role) exists. */
function userExists(db, id, name = 'user', roles) {
  const u = id ? db.prepare('SELECT id, role FROM users WHERE id=?').get(String(id)) : null;
  if (!u || (roles && !roles.includes(u.role))) throw bad(`${name} not found`, 404);
  return u;
}

module.exports = { num, text, isoDate, oneOf, userExists, bad };
