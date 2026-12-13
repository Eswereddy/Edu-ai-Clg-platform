// Official PDFs built from the college database: report card and hall ticket.
// Each one carries a verification code that anyone can check at /api/documents/verify/:code.
const crypto = require('crypto');
const PDFDocument = require('pdfkit');
const { db } = require('./db');
const summary = require('./studentSummary');

const COLLEGE = () => { try { return require('./branding').get().name; } catch { return process.env.COLLEGE_NAME || 'EduAI College'; } };
const bad = (m, s = 400) => Object.assign(new Error(m), { status: s });

function studentInfo(studentId) {
  const u = db.prepare("SELECT id, name, email FROM users WHERE id = ? AND role = 'student'").get(studentId);
  if (!u) throw bad('Student not found', 404);
  const e = db.prepare('SELECT roll_no, department, year, section FROM student_enrollment WHERE user_id = ?').get(u.id) || {};
  return { ...u, rollNo: e.roll_no || null, department: e.department || null, year: e.year || null, section: e.section || null };
}

function register(type, studentId, issuedBy, payload) {
  const code = crypto.randomBytes(5).toString('hex').toUpperCase();
  const hash = crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  db.prepare('INSERT INTO issued_documents (code, doc_type, student_id, issued_by, content_hash) VALUES (?, ?, ?, ?, ?)').run(code, type, studentId, issuedBy || null, hash);
  return code;
}

function verify(code) {
  const r = db.prepare('SELECT d.doc_type, d.issued_at, u.name FROM issued_documents d JOIN users u ON u.id = d.student_id WHERE d.code = ?').get(String(code || '').toUpperCase());
  if (!r) return null;
  const [first, ...rest] = String(r.name).split(/\s+/);
  return { valid: true, type: r.doc_type, issuedAt: r.issued_at, student: rest.length ? `${first} ${rest[rest.length - 1][0]}.` : first, college: COLLEGE() };
}

function render(build) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 45, size: 'A4', info: { Producer: 'EduAI' } });
    const chunks = []; doc.on('data', (c) => chunks.push(c)); doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject);
    try { build(doc); doc.end(); } catch (e) { reject(e); }
  });
}
const rule = (doc) => { doc.moveTo(45, doc.y).lineTo(550, doc.y).strokeColor('#bbbbbb').lineWidth(0.6).stroke(); doc.moveDown(0.5); };
function header(doc, title, st) {
  doc.font('Helvetica-Bold').fontSize(18).fillColor('#000').text(COLLEGE(), { align: 'center' });
  doc.font('Helvetica').fontSize(11).fillColor('#444').text(title, { align: 'center' }).fillColor('#000').moveDown(0.6); rule(doc);
  const line = (k, v) => doc.font('Helvetica-Bold').fontSize(10).text(k + ': ', { continued: true }).font('Helvetica').text(v || '—');
  line('Name', st.name); line('Roll No', st.rollNo); line('Department', st.department);
  line('Year / Section', [st.year, st.section].filter(Boolean).join(' / ')); line('Email', st.email);
  doc.moveDown(0.4); rule(doc);
}
function row(doc, cols, widths, bold) {
  if (doc.y > 760) doc.addPage();
  const y = doc.y; let x = 45;
  doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(9);
  cols.forEach((c, i) => { doc.text(String(c ?? '—'), x, y, { width: widths[i] - 4, lineBreak: false, ellipsis: true }); x += widths[i]; });
  doc.x = 45; doc.y = y + 14;
}
function footer(doc, code) {
  doc.moveDown(1); rule(doc);
  doc.font('Helvetica').fontSize(8).fillColor('#555').text(`Verification code: ${code}  ·  Verify at /api/documents/verify/${code}  ·  Generated ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC. Computer-generated; valid only if the code verifies.`, 45, doc.y, { width: 505 });
}

async function reportCard(studentId, issuedBy) {
  const st = studentInfo(studentId);
  const data = summary.summaryFor(studentId);
  const code = register('report_card', studentId, issuedBy, { st: st.id, marks: data.marks, attendance: data.attendance.pct });
  const buffer = await render((doc) => {
    header(doc, 'Student Progress Report', st);
    const m = data.marks;
    doc.font('Helvetica-Bold').fontSize(11).text(`CGPA: ${m.cgpa ?? '—'}      Latest SGPA: ${m.latestSgpa ?? '—'}      Overall attendance: ${data.attendance.pct == null ? '—' : data.attendance.pct + '%'}`).moveDown(0.6);
    if (!m.semesters.length && !m.exams.length) doc.font('Helvetica').fontSize(10).text('No published results yet.');
    for (const sem of m.semesters) {
      doc.font('Helvetica-Bold').fontSize(10).text(`${sem.name}  ·  SGPA ${sem.sgpa ?? '—'}`).moveDown(0.2);
      const w = [210, 55, 90, 50, 60];
      row(doc, ['Subject', 'Credits', 'Marks', 'Grade', 'Points'], w, true);
      sem.subjects.forEach((x) => row(doc, [x.subjectName, x.credits, `${x.marksObtained}/${x.maxMarks}`, x.gradeLetter, x.gradePoint], w));
      doc.moveDown(0.6);
    }
    if (m.exams.length) {
      doc.font('Helvetica-Bold').fontSize(10).text('Internal assessments').moveDown(0.2);
      const w = [170, 100, 90, 80, 45];
      row(doc, ['Subject', 'Exam', 'Term', 'Marks', '%'], w, true);
      m.exams.forEach((x) => row(doc, [x.subject, x.examType, x.term || '—', `${x.marks}/${x.maxMarks}`, x.pct + '%'], w));
      doc.moveDown(0.6);
    }
    if (data.attendance.subjects.length) {
      doc.font('Helvetica-Bold').fontSize(10).text('Attendance by subject').moveDown(0.2);
      const w = [250, 90, 90, 70];
      row(doc, ['Subject', 'Attended', 'Total', '%'], w, true);
      data.attendance.subjects.forEach((x) => row(doc, [x.subject, x.present, x.total, x.pct + '%'], w));
    }
    footer(doc, code);
  });
  return { buffer, code, filename: `report-card-${(st.rollNo || st.id).toString().replace(/[^A-Za-z0-9_-]/g, '')}.pdf` };
}

async function hallTicket(studentId, issuedBy) {
  const st = studentInfo(studentId);
  if (process.env.HALL_TICKET_BLOCK_OVERDUE === '1' && summary.feesFor(studentId).totalDue > 0) {
    throw bad('Hall ticket withheld: fee dues are pending. Please clear them with the accounts office.', 403);
  }
  const today = new Date().toISOString().slice(0, 10);
  const exams = db.prepare(`SELECT e.title, e.subject, e.exam_date, e.start_time, e.end_time, s.room_name, s.seat_no
    FROM exam_seats s JOIN exams e ON e.id = s.exam_id WHERE s.student_id = ? AND e.exam_date >= ? ORDER BY e.exam_date, e.start_time`).all(studentId, today);
  if (!exams.length) throw bad('No upcoming exams with a seat allotted yet.', 404);
  const code = register('hall_ticket', studentId, issuedBy, { st: st.id, exams });
  const buffer = await render((doc) => {
    header(doc, 'Examination Hall Ticket', st);
    const w = [140, 110, 80, 100, 45, 30];
    row(doc, ['Exam', 'Subject', 'Date', 'Time', 'Room', 'Seat'], w, true);
    exams.forEach((x) => row(doc, [x.title, x.subject, x.exam_date, `${x.start_time}-${x.end_time}`, x.room_name, x.seat_no], w));
    doc.moveDown(1).font('Helvetica').fontSize(9).text('Instructions: carry this hall ticket and your college ID card. Report 20 minutes before the exam. Mobile phones and electronic devices are not allowed in the hall.');
    footer(doc, code);
  });
  return { buffer, code, filename: `hall-ticket-${(st.rollNo || st.id).toString().replace(/[^A-Za-z0-9_-]/g, '')}.pdf` };
}

module.exports = { reportCard, hallTicket, verify };
