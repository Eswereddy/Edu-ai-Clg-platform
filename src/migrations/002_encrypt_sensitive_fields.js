// Encrypts existing plaintext values of sensitive columns (clinic visits, staff bank details).
// New writes are encrypted by the application; this converts rows that were stored before.
const { encrypt, isEncrypted } = require('../crypto');

function rewrite(db, table, pk, cols) {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
  if (!exists) return;
  const rows = db.prepare(`SELECT ${pk}, ${cols.join(', ')} FROM ${table}`).all();
  const upd = db.prepare(`UPDATE ${table} SET ${cols.map((c) => `${c}=?`).join(', ')} WHERE ${pk}=?`);
  for (const r of rows) {
    if (cols.every((c) => !r[c] || isEncrypted(r[c]))) continue;
    upd.run(...cols.map((c) => encrypt(r[c])), r[pk]);
  }
}

exports.up = (db) => {
  rewrite(db, 'clinic_visits', 'id', ['student', 'reason', 'action']);
  rewrite(db, 'staff_bank_details', 'user_id', ['account_number', 'pan']);
};
