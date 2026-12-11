// Real authentication: bcrypt-hashed passwords + JWT sessions.
//
// Security model (hardened):
//  * Anyone may self-register as `student` or `parent`.
//  * Staff roles (faculty / admin / ai-admin) are granted only when ONE of
//    these is true: the caller is already an admin, the email has a pending
//    staff invite (staff_invites table), the email is in ADMIN_EMAILS, the
//    caller supplies the shared STAFF_INVITE_CODE, or the operator has set
//    ALLOW_OPEN_STAFF_REGISTRATION=true (local demos only).
//  * A parent's self-declared linkedStudentId is NOT trusted — it becomes a
//    pending parent<->child link request that faculty/admin approve.
//  * Every authenticated request re-reads the user from the DB, so deleted
//    users and role changes take effect immediately (no 7-day stale roles).

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { db } = require('./db');
const cfg = require('./config');

const JWT_SECRET = cfg.JWT_SECRET;
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '7d';
const VALID_ROLES = new Set(['student', 'faculty', 'parent', 'admin', 'ai-admin']);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

db.exec(`
CREATE TABLE IF NOT EXISTS staff_invites (
  email TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK(role IN ('faculty','admin','ai-admin')),
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  used_at TEXT
);
`);

// Dummy hash so login for unknown emails costs the same as a real compare
// (stops attackers enumerating which emails have accounts via timing).
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10);

function uid() {
  return crypto.randomUUID();
}

function httpError(message, status) {
  return Object.assign(new Error(message), { status });
}

// ---------------------------------------------------------------- Roles

function getInvite(email) {
  return db.prepare('SELECT * FROM staff_invites WHERE email = ? AND used_at IS NULL').get(email) || null;
}

/**
 * Decide which role a new account may actually receive.
 * Returns { role, invite } or throws 403 for a staff role that isn't approved.
 */
function resolveRegistrationRole({ email, requestedRole, inviteCode, actor }) {
  const wanted = VALID_ROLES.has(requestedRole) ? requestedRole : 'student';
  if (!cfg.STAFF_ROLES.has(wanted)) return { role: wanted, invite: null };

  if (actor && ['admin', 'ai-admin'].includes(actor.role)) return { role: wanted, invite: null };
  if (cfg.ALLOW_OPEN_STAFF_REGISTRATION) return { role: wanted, invite: null };
  if (cfg.ADMIN_EMAILS.has(email)) return { role: wanted, invite: null };

  const invite = getInvite(email);
  if (invite && invite.role === wanted) return { role: wanted, invite };

  if (cfg.STAFF_INVITE_CODE && inviteCode) {
    const a = Buffer.from(String(inviteCode));
    const b = Buffer.from(cfg.STAFF_INVITE_CODE);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return { role: wanted, invite: null };
  }

  throw httpError(
    `The ${wanted} role needs approval. Ask an admin to invite ${email || 'your email'} (or use a staff invite code).`,
    403
  );
}

function createInvite({ email, role, createdBy }) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!EMAIL_RE.test(cleanEmail)) throw httpError('A valid email is required', 400);
  if (!cfg.STAFF_ROLES.has(role)) throw httpError('role must be faculty, admin, or ai-admin', 400);
  db.prepare(
    `INSERT INTO staff_invites (email, role, created_by) VALUES (?, ?, ?)
     ON CONFLICT(email) DO UPDATE SET role = excluded.role, created_by = excluded.created_by, used_at = NULL`
  ).run(cleanEmail, role, createdBy || null);
  return db.prepare('SELECT * FROM staff_invites WHERE email = ?').get(cleanEmail);
}

function listInvites() {
  return db.prepare('SELECT * FROM staff_invites ORDER BY created_at DESC').all();
}

function deleteInvite(email) {
  db.prepare('DELETE FROM staff_invites WHERE email = ?').run(String(email || '').trim().toLowerCase());
}

function markInviteUsed(email) {
  db.prepare("UPDATE staff_invites SET used_at = datetime('now') WHERE email = ? AND used_at IS NULL").run(email);
}

// ------------------------------------------------------- Registration

async function registerUser({ name, email, password, role, linkedStudentId, inviteCode, actor }) {
  const cleanEmail = String(email || '').trim().toLowerCase();

  if (!name || !cleanEmail || !password) throw httpError('name, email, and password are required', 400);
  if (!EMAIL_RE.test(cleanEmail)) throw httpError('Please enter a valid email address', 400);
  if (String(password).length < 8 || !/[A-Za-z]/.test(password) || !/\d/.test(password)) throw httpError('Password must be at least 8 characters and include a letter and a number', 400);
  if (String(password).length > 200) throw httpError('Password is too long', 400);

  const { role: cleanRole, invite } = resolveRegistrationRole({ email: cleanEmail, requestedRole: role, inviteCode, actor });

  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(cleanEmail);
  if (existing) throw httpError('An account with this email already exists', 409);

  // Only trusted callers may set the legacy single-child link directly.
  const trusted = Boolean(actor && ['admin', 'ai-admin', 'faculty'].includes(actor.role)) || cfg.ALLOW_OPEN_STAFF_REGISTRATION;
  const directLink = trusted ? linkedStudentId || null : null;

  const passwordHash = await bcrypt.hash(String(password), 10);
  const id = uid();
  db.prepare(
    `INSERT INTO users (id, name, email, password_hash, role, linked_student_id) VALUES (?, ?, ?, ?, ?, ?)`
  ).run(id, String(name).trim().slice(0, 120), cleanEmail, passwordHash, cleanRole, directLink);

  if (invite) markInviteUsed(cleanEmail);

  // Untrusted parent claims a child -> queue an approval request instead of granting access.
  if (cleanRole === 'parent' && linkedStudentId && !trusted) {
    try {
      require('./parentChildren').requestLink({ parentId: id, studentId: linkedStudentId, note: 'Requested at registration' });
    } catch (_e) { /* unknown student id: account is still created, link can be requested later */ }
  }

  return publicUser({ id, name, email: cleanEmail, role: cleanRole, linked_student_id: directLink });
}

function logLoginAttempt({ userId, emailAttempted, method, success }) {
  try {
    db.prepare(
      'INSERT INTO login_audit (id, user_id, email_attempted, method, success) VALUES (?, ?, ?, ?, ?)'
    ).run(uid(), userId || null, emailAttempted || null, method, success ? 1 : 0);
  } catch (e) {
    console.warn('[auth] could not write login_audit row:', e.message);
  }
}

async function loginUser({ email, password }) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(cleanEmail);
  // Account-level lockout (survives restarts, spans IPs): too many recent failures for this email.
  const maxFail = Number(process.env.ACCOUNT_LOCK_FAILURES || 15);
  const recent = db.prepare(
    "SELECT COUNT(*) c FROM login_audit WHERE email_attempted = ? AND method = 'password' AND success = 0 AND created_at > datetime('now', '-15 minutes')"
  ).get(cleanEmail);
  if (recent && recent.c >= maxFail) throw httpError('Too many failed attempts for this account — please wait 15 minutes or reset your password.', 429);
  const ok = await bcrypt.compare(String(password || '').slice(0, 200), user ? user.password_hash : DUMMY_HASH);
  if (!user || !ok) {
    logLoginAttempt({ userId: user ? user.id : null, emailAttempted: cleanEmail, method: 'password', success: false });
    throw httpError('Invalid email or password', 401);
  }
  logLoginAttempt({ userId: user.id, emailAttempted: cleanEmail, method: 'password', success: true });
  const token = issueToken(user);
  return { token, user: publicUser(user) };
}

// Real OAuth account resolution: link-by-provider-id first, fall back to
// linking by VERIFIED email only (an unverified provider email must never
// be allowed to claim an existing account), otherwise create a new account.
// Staff roles via OAuth follow the same approval rules as registration.
async function findOrCreateOAuthUser({ provider, providerId, email, emailVerified, name, avatarUrl, role }) {
  const cleanEmail = String(email || '').trim().toLowerCase();

  let user = db.prepare('SELECT * FROM users WHERE oauth_provider = ? AND oauth_id = ?').get(provider, providerId);
  let isNewUser = false;

  if (!user && cleanEmail) {
    const byEmail = db.prepare('SELECT * FROM users WHERE email = ?').get(cleanEmail);
    if (byEmail) {
      if (!emailVerified) {
        throw httpError(`${provider} has not verified this email address, so it cannot be linked to an existing account`, 403);
      }
      db.prepare('UPDATE users SET oauth_provider = ?, oauth_id = ?, avatar_url = COALESCE(?, avatar_url) WHERE id = ?').run(
        provider, providerId, avatarUrl || null, byEmail.id
      );
      user = db.prepare('SELECT * FROM users WHERE id = ?').get(byEmail.id);
    }
  }

  if (!user) {
    if (!cleanEmail || !emailVerified) throw httpError(`${provider} did not share a verified email address`, 400);
    const { role: cleanRole, invite } = resolveRegistrationRole({ email: cleanEmail, requestedRole: role });
    const id = uid();
    const unusablePassword = crypto.randomBytes(24).toString('hex'); // never revealed, never used to log in
    const passwordHash = await bcrypt.hash(unusablePassword, 10);
    db.prepare(
      `INSERT INTO users (id, name, email, password_hash, role, oauth_provider, oauth_id, avatar_url) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(id, String(name || cleanEmail.split('@')[0]).trim().slice(0, 120), cleanEmail, passwordHash, cleanRole, provider, providerId, avatarUrl || null);
    if (invite) markInviteUsed(cleanEmail);
    user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    isNewUser = true;
  }

  const token = issueToken(user);
  logLoginAttempt({ userId: user.id, emailAttempted: cleanEmail, method: provider, success: true });
  return { token, user: publicUser(user), isNewUser };
}

function issueToken(user) {
  return jwt.sign({ sub: user.id, role: user.role, name: user.name, email: user.email }, JWT_SECRET, {
    expiresIn: JWT_EXPIRES_IN,
  });
}

function publicUser(u) {
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    role: u.role,
    linkedStudentId: u.linked_student_id || null,
    avatarUrl: u.avatar_url || null,
    oauthProvider: u.oauth_provider || null,
  };
}

// ----------------------------------------------------- Request middleware

let userByIdStmt = null;
function loadUser(id) {
  if (!userByIdStmt) {
    userByIdStmt = db.prepare('SELECT id, name, email, role, linked_student_id FROM users WHERE id = ?');
  }
  return userByIdStmt.get(id);
}

// Attaches req.user if a valid Bearer JWT is present AND the account still
// exists; does NOT reject otherwise, so existing anonymous flows keep working.
// Role and linked student always come from the database, never from the token.
function attachUserIfPresent(req, _res, next) {
  if (req.user) return next(); // already resolved earlier in this request
  const header = req.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (token) {
    try {
      const payload = jwt.verify(token, JWT_SECRET);
      const row = loadUser(payload.sub);
      if (row) {
        req.user = {
          id: row.id,
          role: row.role,
          name: row.name,
          email: row.email,
          linkedStudentId: row.linked_student_id || null,
        };
      }
    } catch (_e) {
      // invalid/expired token: proceed unauthenticated rather than hard-fail,
      // since this endpoint historically accepted the AI_API_TOKEN instead.
    }
  }
  next();
}

// Hard requirement for the new data routes.
function requireAuth(req, res, next) {
  attachUserIfPresent(req, res, () => {
    if (!req.user) return res.status(401).json({ ok: false, error: 'Login required' });
    next();
  });
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ ok: false, error: `Requires role: ${roles.join(' or ')}` });
    }
    next();
  };
}

// Single source of truth for "may this user see this student's records?".
// Parents resolve through the legacy linked_student_id PLUS approved
// parent_child_links rows (previously the legacy field was never loaded
// into req.user, so parents were always denied).
function canAccessStudent(user, studentId) {
  if (!user || !studentId) return false;
  if (['admin', 'ai-admin', 'faculty'].includes(user.role)) return true;
  if (user.role === 'student') return user.id === studentId;
  if (user.role === 'parent') return require('./parentChildren').resolveChildrenIds(user).includes(studentId);
  return false;
}

module.exports = {
  registerUser, loginUser, findOrCreateOAuthUser, attachUserIfPresent, requireAuth, requireRole, uid,
  canAccessStudent, createInvite, listInvites, deleteInvite, resolveRegistrationRole, issueToken,
};
