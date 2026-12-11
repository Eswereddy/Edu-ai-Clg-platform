// One consistent, database-backed view of a student's attendance, marks and fees.
// Every portal (student, parent, WhatsApp bot) should read these same numbers.
// Attendance rule used everywhere: "present" and "late" both count as attended.
const { db } = require('./db');
const academics = require('./academics');

const round1 = (n) => Math.round(n * 10) / 10;

function attendanceFor(studentId) {
  const rows = db.prepare('SELECT subject, date, status FROM attendance WHERE student_id = ? ORDER BY date DESC, created_at DESC').all(studentId);
  const attended = (r) => r.status === 'present' || r.status === 'late';
  const bySubject = new Map();
  for (const r of rows) {
    const s = bySubject.get(r.subject) || { subject: r.subject, present: 0, total: 0 };
    s.total += 1; if (attended(r)) s.present += 1;
    bySubject.set(r.subject, s);
  }
  const subjects = [...bySubject.values()].map((s) => ({ ...s, pct: round1((s.present / s.total) * 100) })).sort((a, b) => a.pct - b.pct);
  const present = rows.filter(attended).length;
  return {
    total: rows.length,
    present,
    pct: rows.length ? round1((present / rows.length) * 100) : null,
    subjects,
    recent: rows.slice(0, 30).map((r) => ({ date: r.date, subject: r.subject, status: r.status })),
  };
}

function marksFor(studentId) {
  const transcript = academics.transcriptFor(studentId);
  const exams = db.prepare('SELECT subject, exam_type, marks, max_marks, term, created_at FROM grades WHERE student_id = ? ORDER BY created_at DESC LIMIT 100').all(studentId)
    .map((g) => ({ subject: g.subject, examType: g.exam_type, marks: g.marks, maxMarks: g.max_marks, term: g.term, pct: round1((g.marks / g.max_marks) * 100) }));
  const sems = transcript.semesters;
  const latest = sems.length ? sems[sems.length - 1] : null;
  return { cgpa: transcript.cgpa, latestSgpa: latest ? latest.sgpa : null, latestSemester: latest ? latest.name : null, semesters: sems, exams };
}

function feesFor(studentId) {
  const today = new Date().toISOString().slice(0, 10);
  const rows = db.prepare('SELECT id, amount, status, due_date, paid_at FROM fees WHERE student_id = ? ORDER BY due_date ASC').all(studentId)
    .map((f) => ({ id: f.id, amount: f.amount, status: f.status === 'pending' && f.due_date && f.due_date < today ? 'overdue' : f.status, dueDate: f.due_date, paidAt: f.paid_at }));
  const sum = (list) => list.reduce((a, f) => a + f.amount, 0);
  return { records: rows, totalPaid: sum(rows.filter((f) => f.status === 'paid')), totalDue: sum(rows.filter((f) => f.status !== 'paid')) };
}

function summaryFor(studentId) {
  const student = db.prepare("SELECT id, name, email FROM users WHERE id = ? AND role = 'student'").get(studentId);
  if (!student) return null;
  return { student: { id: student.id, name: student.name }, attendance: attendanceFor(studentId), marks: marksFor(studentId), fees: feesFor(studentId) };
}

module.exports = { summaryFor, attendanceFor, marksFor, feesFor };
