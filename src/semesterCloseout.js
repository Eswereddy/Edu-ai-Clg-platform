// Semester close-out: preview problems, lock the semester, snapshot SGPA / backlogs / attendance, reopen with a reason.
const crypto = require('crypto');
const { db } = require('./db');
const academics = require('./academics');
const summary = require('./studentSummary');

const bad = (m, s = 400) => Object.assign(new Error(m), { status: s });
const MIN_ATT = () => Number(process.env.ATTENDANCE_MIN_PERCENT || 75);

function semesterOrThrow(id) {
  const s = academics.getSemester(id);
  if (!s) throw bad('Semester not found', 404);
  return s;
}

function attendancePct(studentId, sem) {
  const args = [studentId]; let sql = "SELECT status FROM attendance WHERE student_id = ?";
  if (sem.start_date) { sql += ' AND date >= ?'; args.push(sem.start_date); }
  if (sem.end_date) { sql += ' AND date <= ?'; args.push(sem.end_date); }
  const rows = db.prepare(sql).all(...args);
  if (!rows.length) return null;
  const att = rows.filter((r) => r.status === 'present' || r.status === 'late').length;
  return Math.round((att / rows.length) * 1000) / 10;
}

function analyse(semesterId) {
  const sem = semesterOrThrow(semesterId);
  const subjects = academics.listSubjects(semesterId);
  const results = academics.listResultsForSemester(semesterId);
  const byStudent = new Map();
  for (const r of results) { if (!byStudent.has(r.student_id)) byStudent.set(r.student_id, []); byStudent.get(r.student_id).push(r); }
  const names = new Map(db.prepare("SELECT id, name, email FROM users WHERE role='student'").all().map((u) => [u.id, u]));
  const min = MIN_ATT();
  const students = [...byStudent.entries()].map(([sid, rs]) => {
    const got = new Set(rs.map((r) => r.subject_id));
    const missing = subjects.filter((s) => !got.has(s.id)).map((s) => s.subject_name);
    const backlogs = rs.filter((r) => r.grade_letter === 'F').map((r) => r.subject_name);
    const att = attendancePct(sid, sem);
    const credits = rs.reduce((a, r) => a + r.credits, 0);
    const standing = backlogs.length ? 'has_backlogs' : (att != null && att < min ? 'attendance_shortage' : 'clear');
    return { studentId: sid, name: names.get(sid)?.name || 'Unknown', email: names.get(sid)?.email || null,
      sgpa: academics.sgpaFor(sid, semesterId), credits, backlogs, missingSubjects: missing, attendancePct: att, standing };
  }).sort((a, b) => a.name.localeCompare(b.name));
  return {
    semester: { id: sem.id, name: sem.name, status: sem.status || 'open', closedAt: sem.closed_at || null },
    subjects: subjects.length, minAttendance: min, students,
    totals: {
      students: students.length, clear: students.filter((s) => s.standing === 'clear').length,
      withBacklogs: students.filter((s) => s.backlogs.length).length,
      attendanceShortage: students.filter((s) => s.attendancePct != null && s.attendancePct < min).length,
      incomplete: students.filter((s) => s.missingSubjects.length).length,
    },
  };
}

function close(semesterId, actorId, { force = false } = {}) {
  const a = analyse(semesterId);
  if (a.semester.status === 'closed') throw bad('Semester is already closed', 409);
  if (!a.students.length) throw bad('There are no results in this semester to close', 400);
  if (a.totals.incomplete && !force) throw bad(`${a.totals.incomplete} student(s) have missing subject results. Complete them, or close with force.`, 409);
  db.exec('BEGIN');
  try {
    const ins = db.prepare('INSERT OR REPLACE INTO semester_summaries (semester_id, student_id, sgpa, credits, backlogs, attendance_pct, standing) VALUES (?,?,?,?,?,?,?)');
    for (const s of a.students) ins.run(semesterId, s.studentId, s.sgpa, s.credits, s.backlogs.length, s.attendancePct, s.standing);
    db.prepare("UPDATE semesters SET status='closed', closed_at=datetime('now'), closed_by=?, is_active=0 WHERE id=?").run(actorId, semesterId);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return analyse(semesterId);
}

function reopen(semesterId, actorId, reason) {
  const sem = semesterOrThrow(semesterId);
  if ((sem.status || 'open') !== 'closed') throw bad('Semester is not closed', 409);
  const why = String(reason || '').trim();
  if (why.length < 10) throw bad('A reason of at least 10 characters is required to reopen a closed semester');
  db.exec('BEGIN');
  try {
    db.prepare("UPDATE semesters SET status='open', closed_at=NULL, closed_by=NULL WHERE id=?").run(semesterId);
    db.prepare('INSERT INTO semester_reopen_log (id, semester_id, reopened_by, reason) VALUES (?,?,?,?)').run(crypto.randomUUID(), semesterId, actorId, why.slice(0, 500));
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { reopened: true };
}

function summaries(semesterId) {
  semesterOrThrow(semesterId);
  return db.prepare(`SELECT s.student_id AS studentId, u.name, s.sgpa, s.credits, s.backlogs, s.attendance_pct AS attendancePct, s.standing
    FROM semester_summaries s LEFT JOIN users u ON u.id = s.student_id WHERE s.semester_id = ? ORDER BY u.name`).all(semesterId);
}

module.exports = { analyse, close, reopen, summaries };
