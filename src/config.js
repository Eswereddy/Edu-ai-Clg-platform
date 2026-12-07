// Central runtime config shared by auth.js and ws.js, so both always verify
// tokens with the SAME secret (previously each file had its own copy of a
// publicly-known fallback string).
//
// JWT secret resolution:
//   1. JWT_SECRET env var (always preferred — set this on Render).
//   2. Otherwise a random secret is generated once and persisted next to the
//      database (data/.jwt-secret, mode 0600) so dev restarts keep sessions.
//      This is never a guessable constant. A loud warning is printed because
//      on hosts with an ephemeral disk the secret changes on each deploy
//      (users simply have to log in again).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function resolveJwtSecret() {
  const fromEnv = (process.env.JWT_SECRET || '').trim();
  if (fromEnv && fromEnv !== 'replace-with-a-long-random-string') return fromEnv;

  const dbPath = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'eduai.db');
  const secretPath = path.join(path.dirname(dbPath), '.jwt-secret');
  try {
    fs.mkdirSync(path.dirname(secretPath), { recursive: true });
    if (fs.existsSync(secretPath)) {
      const saved = fs.readFileSync(secretPath, 'utf8').trim();
      if (saved.length >= 32) return saved;
    }
    const generated = crypto.randomBytes(48).toString('hex');
    fs.writeFileSync(secretPath, generated, { mode: 0o600 });
    console.warn('[config] JWT_SECRET is not set — generated a random one at', secretPath, '(set JWT_SECRET in your environment for production).');
    return generated;
  } catch (e) {
    console.warn('[config] JWT_SECRET is not set and could not be persisted; using a per-process random secret:', e.message);
    return crypto.randomBytes(48).toString('hex');
  }
}

const JWT_SECRET = resolveJwtSecret();

const csv = (v) => String(v || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

module.exports = {
  JWT_SECRET,
  // Staff roles can never be self-assigned by an anonymous visitor.
  STAFF_ROLES: new Set(['faculty', 'admin', 'ai-admin']),
  // Emails that are always allowed to hold staff roles (bootstrap the first admin).
  ADMIN_EMAILS: new Set(csv(process.env.ADMIN_EMAILS)),
  // Optional shared code staff can enter at registration instead of a per-email invite.
  STAFF_INVITE_CODE: (process.env.STAFF_INVITE_CODE || '').trim(),
  // Escape hatch that restores the old (insecure) open-registration behaviour for local demos only.
  ALLOW_OPEN_STAFF_REGISTRATION: String(process.env.ALLOW_OPEN_STAFF_REGISTRATION || '').toLowerCase() === 'true',
};
