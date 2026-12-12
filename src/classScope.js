// Faculty class scoping shared by the Live pages and the CSV reports.
const { db } = require('./db');

// Faculty teaching assignments narrow what a faculty member can see and change.
// A faculty member with NO assignments yet is unrestricted (so nothing breaks before an admin sets them up);
// admins are never restricted. Empty year/section on an assignment means "all".
function scopeFor(user) {
  if (user.role !== 'faculty') return null;
  const rows = db.prepare('SELECT department, year, section FROM class_assignments WHERE faculty_id = ?').all(user.id);
  return rows.length ? rows : null;
}
function scopeSql(scope, alias = 'e') {
  if (!scope) return { sql: '', args: [] };
  const parts = []; const args = [];
  for (const a of scope) {
    let p = `${alias}.department = ?`; args.push(a.department);
    if (a.year != null) { p += ` AND ${alias}.year = ?`; args.push(a.year); }
    if (a.section) { p += ` AND ${alias}.section = ?`; args.push(a.section); }
    parts.push(`(${p})`);
  }
  return { sql: ` AND (${parts.join(' OR ')})`, args };
}

module.exports = { scopeFor, scopeSql };
