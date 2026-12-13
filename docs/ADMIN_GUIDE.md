# Admin quick-start: running a real college on the platform

Sign in to the **Admin** portal. Everything marked 🟢 / 🧑‍🎓 / 🏫 / 🔒 / 🧾 / 🩺 works on the real database.
Logged-out visitors still see the demo data, so you can present the product without touching real records.

## 1. One-time setup (30 minutes)
1. **College name** — set `COLLEGE_NAME` on the server (shown on report cards and hall tickets).
2. **Email** — set `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`, and `ALERT_EMAIL`. Without email, setup links are
   shown on screen / in a downloadable CSV instead of being emailed.
3. **Backups** — confirm Admin → **Activity Log & Backups** shows backups *On* and a passed restore test.

## 2. Add people (Admin → 🧑‍🎓 Bulk Onboarding)
1. Download the sample CSV. Columns: `name, email, role, rollNo, department, year, section, parentEmail, employeeId`.
2. Upload it, read the preview (problems are listed per row), then **Create accounts**.
3. Each person gets a one-time link (valid 7 days) to choose their own password. If email is off, download the links CSV
   **immediately** — it is shown only once. A lost link can be reissued by an admin.
4. A `parentEmail` on a student row creates a parent account already linked to that student.

## 3. Assign classes (Admin → 🏫 Class Assignments)
Give each faculty member their department (and optionally year / section). Faculty with assignments see and edit only those
students and can export only those students' CSVs. Faculty with **no** assignment still see everyone — assign everyone.

## 4. Day-to-day
- **Attendance** — Faculty/Admin → *Mark Attendance (Live)*: choose subject + date, set statuses, save. Re-saving updates, never duplicates.
  CSV upload (`email,status`) fills the table for review before saving.
- **Marks** — *Enter Marks (Live)*: subject, exam, term, max marks, per-student marks (CSV `email,marks` supported).
- **Fees** — Admin → *Fee Ledger (Live)*: add fees, search/filter, mark paid. Overdue is computed from the due date.
- **Documents** — students and parents download **Report card** and **Hall ticket** PDFs from the Marks page. Each has a
  verification code that anyone can check at `/api/documents/verify/<code>`.
  Set `HALL_TICKET_BLOCK_OVERDUE=1` to withhold hall tickets while fees are overdue.

## 5. End of semester (Admin → 🔒 Semester Close-out)
1. Pick the semester and read the preview: missing results, backlogs, attendance below `ATTENDANCE_MIN_PERCENT` (default 75).
2. **Close semester** — results lock, each student's SGPA / backlogs / attendance is stored, students are notified.
3. Corrections later: **Reopen** needs a written reason (min 10 characters). Every reopen is logged.

## 6. Keeping it safe
- Admin → 🧾 **Activity Log & Backups**: who changed what (filter, export CSV), one-click audit-trail check, backup status, *Run backup now*.
- Admin → 🩺 **System Health**: response times, error counts, memory, database size.
- Passwords: 8+ characters with a letter and a number; 15 failed logins in 15 minutes locks that account for 15 minutes.
  Users can change their password under **Account & Security** or use *Email me a reset link* on the login page.
- Never share the server secrets (`JWT_SECRET`, `DATA_ENCRYPTION_KEY`, backup keys, WhatsApp/Meta tokens). Rotate any that were pasted into chats or tickets.

See also `docs/OPERATIONS.md` (monitoring, staging, incidents) and `docs/DATABASE_PLAN.md` (durability).

## Branding and the public landing page
- **Admin > Branding & Demo Requests**: set the college name, tagline, accent colour and logo (PNG/JPG/WebP, up to 150 KB). They show in the app header, report cards and hall tickets, and the public pages.
- **/landing** is a public sales page with a "Request a demo" form. Submissions are saved on the Branding page and emailed to `SALES_EMAIL` (or `ALERT_EMAIL`) when SMTP is set up. Pricing tiers show "Contact us" until you decide the numbers.
- **/privacy** and **/terms** are templates, not legal advice. Fill the [bracketed] placeholders and have a lawyer review them before relying on them.
