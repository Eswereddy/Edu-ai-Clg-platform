// Field-level encryption for sensitive columns (health notes, bank/PAN numbers ...).
// AES-256-GCM, random IV per value, versioned envelope:  enc:v1:<iv>.<tag>.<ciphertext>  (base64url)
//
// Keys:
//   DATA_ENCRYPTION_KEY           32 bytes, base64 or 64 hex chars (recommended: set it explicitly)
//   DATA_ENCRYPTION_KEY_PREVIOUS  old key(s), comma separated — still used for decrypting after a rotation
// When DATA_ENCRYPTION_KEY is not set the key is derived (HKDF) from JWT_SECRET, so a deployment that
// already keeps JWT_SECRET stable works out of the box. Losing the key means losing the encrypted fields.
const crypto = require('crypto');
const { JWT_SECRET } = require('./config');

const PREFIX = 'enc:v1:';

function parseKey(raw) {
  const v = String(raw || '').trim();
  if (!v) return null;
  if (/^[0-9a-fA-F]{64}$/.test(v)) return Buffer.from(v, 'hex');
  const b = Buffer.from(v, 'base64');
  if (b.length === 32) return b;
  throw new Error('DATA_ENCRYPTION_KEY must be 32 bytes (base64) or 64 hex characters');
}

function keyring(env = process.env) {
  const primary = parseKey(env.DATA_ENCRYPTION_KEY)
    || Buffer.from(crypto.hkdfSync('sha256', String(env.JWT_SECRET || JWT_SECRET), 'eduai-field-encryption', 'v1', 32));
  const previous = String(env.DATA_ENCRYPTION_KEY_PREVIOUS || '').split(',').map(parseKey).filter(Boolean);
  return [primary, ...previous];
}

const b64 = (buf) => buf.toString('base64url');

function isEncrypted(value) {
  return typeof value === 'string' && value.startsWith(PREFIX);
}

function encrypt(plain, env = process.env) {
  if (plain === null || plain === undefined || plain === '') return plain;
  if (isEncrypted(plain)) return plain;
  const [key] = keyring(env);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return `${PREFIX}${b64(iv)}.${b64(cipher.getAuthTag())}.${b64(ct)}`;
}

// Legacy plaintext values pass through untouched, so reads keep working during/after migration.
function decrypt(value, env = process.env) {
  if (!isEncrypted(value)) return value;
  const [ivB, tagB, ctB] = value.slice(PREFIX.length).split('.');
  const iv = Buffer.from(ivB, 'base64url');
  const tag = Buffer.from(tagB, 'base64url');
  const ct = Buffer.from(ctB, 'base64url');
  for (const key of keyring(env)) {
    try {
      const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
      d.setAuthTag(tag);
      return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
    } catch { /* try the next key */ }
  }
  throw new Error('Cannot decrypt value: wrong or missing DATA_ENCRYPTION_KEY');
}

// Deterministic keyed hash so encrypted values (phone numbers) can still be looked up / de-duplicated.
function hashIndex(value, env = process.env) {
  const [key] = keyring(env);
  return crypto.createHmac('sha256', key).update('idx:' + String(value)).digest('hex');
}

function maskTail(value, keep = 4) {
  const s = String(value ?? '');
  return s.length <= keep ? s : '•'.repeat(s.length - keep) + s.slice(-keep);
}

module.exports = { encrypt, decrypt, isEncrypted, maskTail, hashIndex };
