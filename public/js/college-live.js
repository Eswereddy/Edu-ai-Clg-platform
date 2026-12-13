// Live college records, staff entry, onboarding, assignments, close-out, health, activity and account pages.
// Loaded BEFORE app.js (function declarations only; nothing here runs at load except the ?setup= link handler).
        // ---- Live college records (attendance / marks / fees) ---------------------------------
        // Signed-in students and parents see the real numbers from the college database
        // (/api/me/summary). The original sample-data pages remain as the offline/demo fallback.
        function liveRole() {
            const s = getBackendAuthSession();
            if (!s || !s.token) return null;
            return (s.user && s.user.role) || s.portal || null;
        }
        function liveOr(legacy, kind) {
            return (el) => {
                const r = liveRole();
                if (r === 'student' || r === 'parent') return renderLive(el, kind, legacy);
                return legacy(el);
            };
        }
        const livePct = (n) => (n === null || n === undefined) ? '—' : n + '%';
        const liveColor = (p) => p === null ? 'var(--text2)' : p < 65 ? 'var(--red)' : p < 75 ? 'var(--gold)' : 'var(--green)';
        async function renderLive(el, kind, legacy) {
            el.innerHTML = '<div class="page-title">Loading…</div><div class="card" style="opacity:.7">Fetching your college records…</div>';
            try {
                const q = window._liveChildId ? '?studentId=' + encodeURIComponent(window._liveChildId) : '';
                const data = await backendFetch('/api/me/summary' + q);
                if (data.children && data.children.length && !window._liveChildId) window._liveChildId = data.student.id;
                const picker = (data.children && data.children.length > 1)
                    ? `<div style="margin-bottom:0.8rem">Child: <select class="form-input" style="display:inline-block;width:auto" onchange="window._liveChildId=this.value;renderPage()">${data.children.map(c => `<option value="${escapeHtml(c.id)}" ${c.id === data.student.id ? 'selected' : ''}>${escapeHtml(c.name)}</option>`).join('')}</select></div>` : '';
                const body = { attendance: liveAttendanceHtml, marks: liveMarksHtml, fees: liveFeesHtml }[kind](data);
                el.innerHTML = picker + body;
            } catch (e) {
                el.innerHTML = `<div class="page-title">Couldn't load your records</div><div class="card" role="alert"><p style="opacity:.8">${escapeHtml(e.message || 'Network problem')}</p><button class="btn btn-primary" onclick="renderPage()">Retry</button> <button class="btn" onclick="(${legacy.name})(document.getElementById('contentArea'))">Show sample data</button></div>`;
            }
        }
        function liveAttendanceHtml(d) {
            const a = d.attendance;
            const need = (x) => computeAttendanceNeeded(x.present, x.total, 0.75);
            const status = { present: 'var(--green)', late: 'var(--gold)', absent: 'var(--red)' };
            return `<div class="page-title">Attendance${d.student.name ? ' · ' + escapeHtml(d.student.name) : ''}</div>
  <div class="stat-card" style="display:inline-block;padding:1rem 2rem;margin-bottom:1rem"><div class="stat-label">Overall Attendance</div><div class="stat-value" style="color:${liveColor(a.pct)}">${livePct(a.pct)}</div><div class="stat-change" style="color:var(--text2)">${a.present}/${a.total} classes (late counts as attended)</div></div>
  ${a.total ? '' : '<div class="alert alert-info">No attendance has been recorded yet.</div>'}
  <div class="card"><div class="card-title">Subject-wise Attendance</div>
  ${a.subjects.map(x => `<div style="margin-bottom:0.85rem"><div style="display:flex;justify-content:space-between;margin-bottom:0.3rem"><span style="font-size:0.82rem;font-weight:500">${escapeHtml(x.subject)}</span><span style="font-size:0.82rem;color:${liveColor(x.pct)}">${x.present}/${x.total} (${x.pct}%)</span></div><div class="skill-bar-bg"><div class="skill-bar-fill" style="width:${Math.min(100, x.pct)}%;background:${liveColor(x.pct)}"></div></div></div>`).join('') || '<div style="color:var(--text2)">Nothing to show yet.</div>'}
  </div>
  <div class="card"><div class="card-title">Deficit Alert (target 75%)</div>
  ${a.subjects.map(x => { const n = need(x); return n.met ? `<div class="alert alert-success" style="margin-bottom:0.5rem">${escapeHtml(x.subject)}: ✓ Above 75%</div>` : `<div class="alert alert-warn" style="margin-bottom:0.5rem">${escapeHtml(x.subject)}: attend the next <strong>${n.classesNeeded}</strong> class${n.classesNeeded === 1 ? '' : 'es'} in a row to reach 75%.</div>`; }).join('') || '<div style="color:var(--text2)">—</div>'}
  </div>
  <div class="card"><div class="card-title">Recent classes</div><div class="table-wrap"><table><tr><th>Date</th><th>Subject</th><th>Status</th></tr>
  ${a.recent.map(r => `<tr><td>${escapeHtml(r.date)}</td><td>${escapeHtml(r.subject)}</td><td><span class="badge" style="background:${status[r.status]}22;color:${status[r.status]}">${escapeHtml(r.status)}</span></td></tr>`).join('') || '<tr><td colspan="3" style="color:var(--text2)">No records yet.</td></tr>'}
  </table></div></div>`;
        }
        async function docDownload(kind, studentId) {
            const session = getBackendAuthSession();
            try {
                const r = await fetch(`${getBackendBaseUrl()}/api/documents/${kind}.pdf${studentId ? '?studentId=' + encodeURIComponent(studentId) : ''}`, { headers: { Authorization: `Bearer ${session?.token || ''}` } });
                if (!r.ok) { let m = 'Could not generate the document'; try { m = (await r.json()).error || m; } catch (e) { } alert(m); return; }
                const code = r.headers.get('X-Verification-Code');
                const a = document.createElement('a'); a.href = URL.createObjectURL(await r.blob()); a.download = `${kind}-${code || ''}.pdf`; a.click();
            } catch (e) { alert('Network error — please try again.'); }
        }
        function liveMarksHtml(d) {
            const m = d.marks;
            return `<div class="page-title">Marks & CGPA${d.student.name ? ' · ' + escapeHtml(d.student.name) : ''}</div>
  <div class="grid3" style="margin-bottom:1rem">
    <div class="stat-card"><div class="stat-label">CGPA</div><div class="stat-value" style="color:var(--cyan)">${m.cgpa ?? '—'}</div></div>
    <div class="stat-card"><div class="stat-label">Latest SGPA</div><div class="stat-value" style="color:var(--gold)">${m.latestSgpa ?? '—'}</div><div class="stat-change" style="color:var(--text2)">${escapeHtml(m.latestSemester || '')}</div></div>
    <div class="stat-card"><div class="stat-label">Exam entries</div><div class="stat-value">${m.exams.length}</div></div>
  </div>
  <div style="display:flex;gap:0.5rem;flex-wrap:wrap;margin-bottom:1rem"><button class="btn btn-primary btn-sm" onclick="docDownload('report-card','${escapeHtml(d.student.id || '')}')">⬇ Report card (PDF)</button><button class="btn btn-sm" onclick="docDownload('hall-ticket','${escapeHtml(d.student.id || '')}')">🎫 Hall ticket (PDF)</button></div>
  ${m.semesters.length || m.exams.length ? '' : '<div class="alert alert-info">No marks have been published yet.</div>'}
  ${m.semesters.map(sem => `<div class="card"><div class="card-title">${escapeHtml(sem.name)} · SGPA ${sem.sgpa ?? '—'}</div><div class="table-wrap"><table><tr><th>Subject</th><th>Credits</th><th>Marks</th><th>Grade</th><th>Points</th></tr>
  ${sem.subjects.map(x => `<tr><td>${escapeHtml(x.subjectName)}</td><td>${x.credits}</td><td>${x.marksObtained}/${x.maxMarks}</td><td><span class="badge ${String(x.gradeLetter).startsWith('A') || x.gradeLetter === 'O' ? 'badge-green' : 'badge-blue'}">${escapeHtml(x.gradeLetter)}</span></td><td>${x.gradePoint}</td></tr>`).join('')}</table></div></div>`).join('')}
  ${m.exams.length ? `<div class="card"><div class="card-title">Exam & assessment marks</div><div class="table-wrap"><table><tr><th>Subject</th><th>Exam</th><th>Term</th><th>Marks</th><th>%</th></tr>
  ${m.exams.map(x => `<tr><td>${escapeHtml(x.subject)}</td><td>${escapeHtml(x.examType)}</td><td>${escapeHtml(x.term || '—')}</td><td>${x.marks}/${x.maxMarks}</td><td>${x.pct}%</td></tr>`).join('')}</table></div></div>` : ''}`;
        }
        function liveFeesHtml(d) {
            const f = d.fees;
            const badge = { paid: 'badge-green', pending: 'badge-blue', overdue: 'badge-red' };
            return `<div class="page-title">💰 Fee Records${d.student.name ? ' · ' + escapeHtml(d.student.name) : ''}</div>
  <div class="grid3" style="margin-bottom:1rem">
    <div class="stat-card"><div class="stat-label">Total Paid</div><div class="stat-value" style="color:var(--green)">₹${f.totalPaid.toLocaleString()}</div></div>
    <div class="stat-card"><div class="stat-label">Pending Due</div><div class="stat-value" style="color:var(--red)">₹${f.totalDue.toLocaleString()}</div></div>
    <div class="stat-card"><div class="stat-label">Records</div><div class="stat-value">${f.records.length}</div></div>
  </div>
  <div class="card"><div class="table-wrap"><table><tr><th>Due date</th><th>Amount</th><th>Status</th><th>Paid on</th></tr>
  ${f.records.map(r => `<tr><td>${escapeHtml(r.dueDate || '—')}</td><td>₹${r.amount.toLocaleString()}</td><td><span class="badge ${badge[r.status] || 'badge-blue'}">${escapeHtml(r.status)}</span></td><td>${escapeHtml((r.paidAt || '—').slice(0, 10))}</td></tr>`).join('') || '<tr><td colspan="4" style="color:var(--text2)">No fee records yet.</td></tr>'}
  </table></div></div>`;
        }



        // ---- Bulk onboarding (admin): CSV -> preview -> create accounts + one-time set-password links ----
        const ONB_COLS = ['name', 'email', 'role', 'rollNo', 'department', 'year', 'section', 'parentEmail', 'employeeId'];
        function onbParse(text) {
            const lines = String(text).split(/\r?\n/).filter(l => l.trim());
            if (!lines.length) return [];
            const first = lines[0].split(',').map(x => x.trim());
            const hasHeader = first.some(h => /^email$/i.test(h));
            const cols = hasHeader ? first.map(h => ONB_COLS.find(c => c.toLowerCase() === h.toLowerCase()) || h) : ONB_COLS;
            return lines.slice(hasHeader ? 1 : 0).map(l => { const v = l.split(',').map(x => x.trim().replace(/^"|"$/g, '')); const o = {}; cols.forEach((c, i) => { o[c] = v[i] || ''; }); return o; });
        }
        function renderOnboarding(el) {
            if (liveNeedLogin(el)) return;
            window._onbRows = [];
            el.innerHTML = `<div class="page-title">🧑‍🎓 Bulk Onboarding (students, faculty, parents)</div>
  <div class="page-sub">Upload a CSV. Accounts are created now; each person gets a one-time link (valid 7 days) to choose their own password. Existing accounts are never changed.</div>
  <div class="card"><div style="font-size:0.8rem;color:var(--text2);margin-bottom:0.5rem">Columns: <code>${ONB_COLS.join(', ')}</code> — role is <code>student</code> or <code>faculty</code>; parentEmail (students only) creates a linked parent account.</div>
  <div style="display:flex;gap:0.5rem;flex-wrap:wrap;align-items:center"><label class="btn btn-sm" style="cursor:pointer">⬆ Choose CSV<input type="file" accept=".csv,text/csv" style="display:none" onchange="onbLoad(this.files[0]);this.value=''" /></label><button class="btn btn-sm" onclick="onbSample()">Download sample CSV</button><span id="onbMsg" style="font-size:0.78rem;color:var(--text2)"></span></div>
  <textarea id="onbText" class="form-input" rows="5" style="margin-top:0.6rem;font-family:monospace;font-size:0.75rem" placeholder="…or paste rows here"></textarea>
  <div style="margin-top:0.5rem"><button class="btn btn-primary btn-sm" onclick="onbPreview()">Preview</button></div></div><div id="onbOut"></div>`;
        }
        function onbLoad(f) { if (!f) return; if (f.size > 1000000) { document.getElementById('onbMsg').textContent = 'File too large (max 1 MB).'; return; } const r = new FileReader(); r.onload = () => { document.getElementById('onbText').value = r.result; onbPreview(); }; r.readAsText(f); }
        function onbSample() {
            const csv = ONB_COLS.join(',') + '\nAsha Rao,asha@college.edu,student,22CS001,CSE,2,A,asha.parent@example.com,\nDr. Ravi Kumar,ravi@college.edu,faculty,,CSE,,,,EMP101\n';
            const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' })); a.download = 'onboarding-sample.csv'; a.click();
        }
        async function onbPreview() {
            const out = document.getElementById('onbOut'); const rows = onbParse(document.getElementById('onbText').value);
            if (!rows.length) { out.innerHTML = '<div class="alert alert-info">Nothing to preview.</div>'; return; }
            out.innerHTML = '<div class="card">Checking…</div>';
            try {
                const r = await backendFetch('/api/onboarding/preview', { method: 'POST', body: JSON.stringify({ rows }) });
                window._onbRows = rows;
                out.innerHTML = `<div class="card"><div style="margin-bottom:0.5rem"><strong>${r.valid}</strong> ready · <strong style="color:var(--red)">${r.invalid}</strong> with problems (these are skipped)</div>
  <div class="table-wrap"><table><tr><th>#</th><th>Name</th><th>Email</th><th>Role</th><th>Class</th><th>Check</th></tr>${r.rows.map(x => `<tr><td>${x.row}</td><td>${escapeHtml(x.name)}</td><td>${escapeHtml(x.email)}</td><td>${escapeHtml(x.role)}</td><td>${escapeHtml([x.department, x.year, x.section].filter(Boolean).join(' '))}</td><td>${x.problems.length ? '<span style="color:var(--red)">' + escapeHtml(x.problems.join('; ')) + '</span>' : '✅'}</td></tr>`).join('')}</table></div>
  ${r.valid ? `<label style="display:block;margin:0.6rem 0;font-size:0.8rem"><input type="checkbox" id="onbMail" checked /> Email the setup links (only works if email is configured on the server)</label><button class="btn btn-primary" onclick="onbImport()">Create ${r.valid} account(s)</button>` : ''}</div>`;
            } catch (e) { out.innerHTML = `<div class="alert alert-danger" role="alert">${escapeHtml(e.message)}</div>`; }
        }
        async function onbImport() {
            const out = document.getElementById('onbOut'); const sendEmails = !!document.getElementById('onbMail')?.checked;
            out.innerHTML = '<div class="card">Creating accounts…</div>';
            try {
                const r = await backendFetch('/api/onboarding/import', { method: 'POST', body: JSON.stringify({ rows: window._onbRows, sendEmails }) });
                window._onbResult = r;
                out.innerHTML = `<div class="card"><div style="margin-bottom:0.5rem">✅ <strong>${r.created}</strong> created · ${r.failed} skipped${r.emailConfigured ? '' : ' · email is not configured, so share the links below'}</div>
  <button class="btn btn-sm" onclick="onbDownloadLinks()">⬇ Download links (CSV)</button> <span style="font-size:0.72rem;color:var(--text3)">Links are shown only now — keep the file private.</span>
  <div class="table-wrap" style="margin-top:0.5rem"><table><tr><th>Email</th><th>Result</th></tr>${r.results.map(x => `<tr><td>${escapeHtml(x.email)}</td><td>${x.ok ? 'created' + (x.emailed ? ' · emailed' : '') + (x.parent ? ' · parent created' : '') : '<span style="color:var(--red)">' + escapeHtml(x.error) + '</span>'}</td></tr>`).join('')}</table></div></div>`;
            } catch (e) { out.innerHTML = `<div class="alert alert-danger" role="alert">${escapeHtml(e.message)}</div>`; }
        }
        function onbDownloadLinks() {
            const q = (x) => '"' + String(x || '').replace(/"/g, '""').replace(/^([=+\-@])/, "'$1") + '"';
            const lines = ['name,email,role,setup_link'];
            (window._onbResult?.results || []).filter(x => x.ok).forEach(x => { lines.push([q(x.name), q(x.email), q(x.role), q(x.setupLink)].join(',')); if (x.parent) lines.push([q('Parent of ' + x.name), q(x.parent.email), q('parent'), q(x.parent.setupLink)].join(',')); });
            const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv' })); a.download = 'setup-links.csv'; a.click();
        }
        // ---- White-label branding: applied on every page load, edited by admins ----
        function applyBranding(b) {
            if (!b) return;
            try {
                const logo = document.querySelector('.topbar-logo');
                if (logo) {
                    logo.textContent = '';
                    if (b.hasLogo) { const im = document.createElement('img'); im.src = '/api/branding/logo?v=' + b.logoVersion; im.alt = b.name; im.style.cssText = 'height:28px;width:auto;vertical-align:middle;border-radius:4px;margin-right:6px'; logo.appendChild(im); }
                    logo.appendChild(document.createTextNode(b.name));
                }
                if (b.name) document.title = b.name;
                if (/^#[0-9a-fA-F]{6}$/.test(b.color || '')) document.documentElement.style.setProperty('--cyan', b.color);
            } catch (e) { }
        }
        window.addEventListener('DOMContentLoaded', () => { fetch('/api/branding').then(r => r.json()).then(j => applyBranding(j.branding)).catch(() => { }); });
        async function renderBranding(el) {
            if (liveNeedLogin(el)) return;
            el.innerHTML = '<div class="page-title">Loading…</div>';
            try {
                const b = (await backendFetch('/api/branding')).branding;
                const reqs = (await backendFetch('/api/leads/demo-requests').catch(() => ({ requests: [] }))).requests || [];
                window._brandLogo = undefined;
                el.innerHTML = `<div class="page-title">🎨 Branding & Demo Requests</div><div class="page-sub">Set your college's name, logo and colour. They appear in the app, PDFs and the public pages (/landing).</div>
  <div class="card" style="max-width:560px"><label class="form-label">College name</label><input id="brName" class="form-input" maxlength="80" value="${escapeHtml(b.name)}" />
  <label class="form-label" style="margin-top:0.6rem">Tagline (optional)</label><input id="brTag" class="form-input" maxlength="140" value="${escapeHtml(b.tagline || '')}" />
  <label class="form-label" style="margin-top:0.6rem">Accent colour</label><input id="brColor" type="color" value="${escapeHtml(b.color || '#06b6d4')}" style="height:38px;width:80px" />
  <label class="form-label" style="margin-top:0.6rem">Logo (PNG, JPG or WebP, up to 150 KB)</label><input id="brLogo" type="file" accept="image/png,image/jpeg,image/webp" />
  ${b.hasLogo ? '<div style="margin-top:0.4rem"><img src="/api/branding/logo?v=' + b.logoVersion + '" alt="Current logo" style="height:40px"></div>' : ''}
  <button class="btn btn-primary" id="brSave" style="margin-top:0.8rem">Save branding</button><div id="brMsg" role="alert" style="margin-top:0.5rem;font-size:0.82rem"></div></div>
  <div class="card" style="margin-top:1rem"><div class="card-title">Demo requests from your landing page (${reqs.length})</div>${reqs.length ? '<div class="table-wrap"><table class="table"><thead><tr><th>When</th><th>Name</th><th>Organisation</th><th>Contact</th><th>Students</th><th>Message</th></tr></thead><tbody>' + reqs.map(r => `<tr><td>${escapeHtml(String(r.created_at || '').slice(0, 16))}</td><td>${escapeHtml(r.name)}</td><td>${escapeHtml(r.organisation || '')}</td><td>${escapeHtml([r.email, r.phone].filter(Boolean).join(' · '))}</td><td>${r.students || ''}</td><td>${escapeHtml(r.message || '')}</td></tr>`).join('') + '</tbody></table></div>' : '<div style="font-size:0.85rem;color:var(--text2)">None yet. Share the /landing page link.</div>'}</div>`;
                document.getElementById('brLogo').onchange = (ev) => {
                    const f = ev.target.files[0], m = document.getElementById('brMsg'); window._brandLogo = undefined; if (!f) return;
                    if (f.size > 150 * 1024) { m.style.color = 'var(--red)'; m.textContent = 'Logo is too large (max 150 KB).'; ev.target.value = ''; return; }
                    const r = new FileReader(); r.onload = () => { window._brandLogo = r.result; m.textContent = ''; }; r.readAsDataURL(f);
                };
                document.getElementById('brSave').onclick = async () => {
                    const m = document.getElementById('brMsg'); m.style.color = 'var(--text2)'; m.textContent = 'Saving…';
                    try {
                        const body = { name: document.getElementById('brName').value, tagline: document.getElementById('brTag').value, color: document.getElementById('brColor').value };
                        if (window._brandLogo) body.logoDataUrl = window._brandLogo;
                        const r = await backendFetch('/api/branding', { method: 'PUT', body: JSON.stringify(body) });
                        applyBranding(r.branding); m.style.color = 'var(--green)'; m.textContent = 'Saved ✅';
                    } catch (e) { m.style.color = 'var(--red)'; m.textContent = e.message; }
                };
            } catch (e) { el.innerHTML = `<div class="alert alert-danger" role="alert">${escapeHtml(e.message)}</div>`; }
        }
        // Set-password page opened from an invite link (?setup=TOKEN)
        (function setupLinkBoot() {
            let token = null; try { token = new URLSearchParams(location.search).get('setup'); } catch (e) { }
            if (!token) return;
            window.addEventListener('DOMContentLoaded', () => {
                const o = document.createElement('div');
                o.style.cssText = 'position:fixed;inset:0;background:var(--bg,#0b1020);z-index:99999;display:flex;align-items:center;justify-content:center;padding:1rem';
                o.innerHTML = '<div class="card" style="max-width:380px;width:100%"><div class="page-title" style="font-size:1.2rem">Set your password</div><div class="page-sub">Choose a password (8+ characters, with a letter and a number).</div><input type="password" id="setupPw" class="form-input" autocomplete="new-password" placeholder="New password" /><input type="password" id="setupPw2" class="form-input" autocomplete="new-password" placeholder="Repeat password" style="margin-top:0.5rem" /><button class="btn btn-primary" id="setupBtn" style="margin-top:0.7rem;width:100%">Save password</button><div id="setupMsg" role="alert" style="margin-top:0.6rem;font-size:0.82rem"></div></div>';
                document.body.appendChild(o);
                document.getElementById('setupBtn').onclick = async () => {
                    const a = document.getElementById('setupPw').value, b = document.getElementById('setupPw2').value, m = document.getElementById('setupMsg');
                    if (a !== b) { m.textContent = 'Passwords do not match.'; return; }
                    m.textContent = 'Saving…';
                    try {
                        await backendFetch('/api/onboarding/accept', { method: 'POST', body: JSON.stringify({ token, password: a }) });
                        m.style.color = 'var(--green)'; m.textContent = 'Password saved ✅ Taking you to sign in…';
                        setTimeout(() => { location.replace(location.pathname); }, 1400);
                    } catch (e) { m.style.color = 'var(--red)'; m.textContent = e.message; }
                };
            });
        })();

        // ---- Class assignments (admin): which faculty teach which classes ----
        async function renderAssignments(el) {
            if (liveNeedLogin(el)) return;
            el.innerHTML = '<div class="page-title">Loading…</div>';
            try {
                const r = await backendFetch('/api/records/assignments');
                const un = new Set(r.unassignedFacultyIds);
                el.innerHTML = `<div class="page-title">🏫 Class Assignments</div>
  <div class="page-sub">Faculty with assignments see and edit only those classes in the Live attendance and marks pages. Faculty with no assignment yet can still see everyone — assign them to restrict access. Leave year/section empty for "all".</div>
  <div class="card"><div class="form-row"><div class="form-group"><div class="form-label">Faculty</div><select class="form-input form-select" id="caFac">${r.faculty.map(f => `<option value="${escapeHtml(f.id)}">${escapeHtml(f.name)}${un.has(f.id) ? ' (unassigned)' : ''}</option>`).join('')}</select></div>
  <div class="form-group"><div class="form-label">Department</div><input class="form-input" id="caDept" placeholder="CSE" maxlength="60" /></div>
  <div class="form-group"><div class="form-label">Year</div><input type="number" min="1" max="6" class="form-input" id="caYear" /></div>
  <div class="form-group"><div class="form-label">Section</div><input class="form-input" id="caSec" maxlength="20" /></div></div>
  <button class="btn btn-primary btn-sm" onclick="caAdd()">Assign</button> <span id="caMsg" style="font-size:0.78rem;color:var(--text2)"></span></div>
  <div class="card"><div class="table-wrap"><table><tr><th>Faculty</th><th>Department</th><th>Year</th><th>Section</th><th></th></tr>${r.assignments.map(a => `<tr><td>${escapeHtml(a.facultyName)}</td><td>${escapeHtml(a.department)}</td><td>${a.year ?? 'All'}</td><td>${escapeHtml(a.section || 'All')}</td><td><button class="btn btn-sm" onclick="caRemove('${escapeHtml(a.id)}')">Remove</button></td></tr>`).join('') || '<tr><td colspan="5" style="color:var(--text2)">No assignments yet.</td></tr>'}</table></div></div>`;
            } catch (e) { el.innerHTML = `<div class="alert alert-danger" role="alert">${escapeHtml(e.message)}</div>`; }
        }
        async function caAdd() {
            const g = (i) => document.getElementById(i).value.trim();
            try {
                await backendFetch('/api/records/assignments', { method: 'POST', body: JSON.stringify({ facultyId: g('caFac'), department: g('caDept'), year: g('caYear'), section: g('caSec') }) });
                window._liveRoster = null; renderPage();
            } catch (e) { document.getElementById('caMsg').textContent = '❌ ' + e.message; }
        }
        async function caRemove(id) {
            if (!confirm('Remove this class assignment?')) return;
            try { await backendFetch('/api/records/assignments/' + encodeURIComponent(id), { method: 'DELETE' }); window._liveRoster = null; renderPage(); } catch (e) { alert(e.message); }
        }
        // ---- Semester close-out (admin): preview issues, lock results, reopen with a reason ----
        async function renderCloseout(el) {
            if (liveNeedLogin(el)) return;
            el.innerHTML = '<div class="page-title">Loading…</div>';
            try {
                const r = await backendFetch('/api/academics/semesters');
                const sems = r.semesters || [];
                const sel = window._coSem || (sems[0] && sems[0].id) || '';
                el.innerHTML = `<div class="page-title">🔒 Semester Close-out</div>
  <div class="page-sub">Review problems, then close the semester. A closed semester is locked: results and subjects cannot change until an admin reopens it with a written reason (logged).</div>
  <div class="card"><div style="display:flex;gap:0.5rem;flex-wrap:wrap;align-items:center"><select class="form-input form-select" id="coSem" style="max-width:320px" onchange="window._coSem=this.value;coLoad()">${sems.map(s => `<option value="${escapeHtml(s.id)}" ${s.id === sel ? 'selected' : ''}>${escapeHtml(s.name)} — ${escapeHtml(s.class_section)}${s.status === 'closed' ? ' 🔒' : ''}</option>`).join('')}</select><button class="btn btn-sm" onclick="coLoad()">↻ Refresh</button></div></div><div id="coOut">${sems.length ? '' : '<div class="alert alert-info">No semesters yet. Create one in Academics Manager first.</div>'}</div>`;
                if (sems.length) coLoad();
            } catch (e) { el.innerHTML = `<div class="alert alert-danger" role="alert">${escapeHtml(e.message)}</div>`; }
        }
        async function coLoad() {
            const id = document.getElementById('coSem')?.value; const out = document.getElementById('coOut'); if (!id) return;
            window._coSem = id; out.innerHTML = '<div class="card">Checking…</div>';
            try {
                const r = await backendFetch(`/api/academics/semesters/${encodeURIComponent(id)}/closeout`);
                const t = r.totals; const closed = r.semester.status === 'closed';
                const tag = { clear: 'badge-green', has_backlogs: 'badge-red', attendance_shortage: 'badge-blue' };
                out.innerHTML = `<div class="grid3" style="margin:1rem 0"><div class="stat-card"><div class="stat-label">Students</div><div class="stat-value">${t.students}</div></div><div class="stat-card"><div class="stat-label">With backlogs</div><div class="stat-value" style="color:var(--red)">${t.withBacklogs}</div></div><div class="stat-card"><div class="stat-label">Attendance &lt; ${r.minAttendance}%</div><div class="stat-value" style="color:var(--gold)">${t.attendanceShortage}</div></div></div>
  <div class="card"><div style="margin-bottom:0.6rem">${closed ? '🔒 <strong>Closed</strong> ' + escapeHtml((r.semester.closedAt || '').slice(0, 10)) : (t.incomplete ? `⚠ ${t.incomplete} student(s) have missing subject results.` : '✅ No missing results.')}</div>
  <div class="table-wrap"><table><tr><th>Student</th><th>SGPA</th><th>Backlogs</th><th>Attendance</th><th>Missing</th><th>Standing</th></tr>${r.students.map(s => `<tr><td>${escapeHtml(s.name)}</td><td>${s.sgpa ?? '—'}</td><td>${escapeHtml(s.backlogs.join(', ') || '—')}</td><td>${s.attendancePct == null ? '—' : s.attendancePct + '%'}</td><td>${escapeHtml(s.missingSubjects.join(', ') || '—')}</td><td><span class="badge ${tag[s.standing] || 'badge-blue'}">${escapeHtml(s.standing.replace('_', ' '))}</span></td></tr>`).join('') || '<tr><td colspan="6" style="color:var(--text2)">No results entered yet.</td></tr>'}</table></div>
  <div style="margin-top:0.8rem;display:flex;gap:0.5rem;flex-wrap:wrap">${closed ? '<button class="btn btn-sm" onclick="coReopen()">Reopen (needs reason)</button>' : `<button class="btn btn-primary" onclick="coClose(false)">Close semester</button>${t.incomplete ? '<button class="btn btn-sm" onclick="coClose(true)">Close anyway (ignore missing)</button>' : ''}`}<span id="coMsg" style="font-size:0.78rem;color:var(--text2);align-self:center"></span></div></div>`;
            } catch (e) { out.innerHTML = `<div class="alert alert-danger" role="alert">${escapeHtml(e.message)}</div>`; }
        }
        async function coClose(force) {
            const id = window._coSem;
            if (!confirm('Close this semester? Results will be locked and students notified.')) return;
            try { await backendFetch(`/api/academics/semesters/${encodeURIComponent(id)}/close`, { method: 'POST', body: JSON.stringify({ force }) }); renderPage(); }
            catch (e) { const m = document.getElementById('coMsg'); if (m) m.textContent = '❌ ' + e.message; }
        }
        async function coReopen() {
            const reason = prompt('Reason for reopening (min 10 characters):'); if (!reason) return;
            try { await backendFetch(`/api/academics/semesters/${encodeURIComponent(window._coSem)}/reopen`, { method: 'POST', body: JSON.stringify({ reason }) }); renderPage(); }
            catch (e) { const m = document.getElementById('coMsg'); if (m) m.textContent = '❌ ' + e.message; }
        }
        // ---- System health (admin): live latency, errors, memory, DB size ----
        async function renderHealth(el) {
            if (liveNeedLogin(el)) return;
            el.innerHTML = '<div class="page-title">Loading…</div>';
            try {
                const m = (await backendFetch('/api/admin/system/metrics')).metrics;
                const up = m.uptimeSeconds; const upTxt = up > 86400 ? Math.floor(up / 86400) + 'd ' + Math.floor(up % 86400 / 3600) + 'h' : up > 3600 ? Math.floor(up / 3600) + 'h ' + Math.floor(up % 3600 / 60) + 'm' : Math.floor(up / 60) + 'm';
                const card = (l, v, c, sub) => `<div class="stat-card"><div class="stat-label">${l}</div><div class="stat-value" style="font-size:1.25rem;${c ? 'color:' + c : ''}">${v}</div>${sub ? `<div class="stat-change" style="color:var(--text2)">${sub}</div>` : ''}</div>`;
                const e5 = m.last5min.errors5xx;
                el.innerHTML = `<div class="page-title">🩺 System Health</div><div class="page-sub">Live numbers since the server last started. Refreshes when you reopen the page.</div>
  <div class="grid3" style="margin-bottom:1rem">${card('Uptime', upTxt)}${card('Typical response (p50)', m.requests.p50ms + ' ms', '', 'p95 ' + m.requests.p95ms + ' ms · p99 ' + m.requests.p99ms + ' ms')}${card('Server errors (5 min)', e5, e5 ? 'var(--red)' : 'var(--green)', m.last5min.requests + ' requests · ' + m.last5min.errors4xx + ' client errors')}</div>
  <div class="grid3" style="margin-bottom:1rem">${card('Total requests', m.requests.requests.toLocaleString(), '', m.requests.s5xx + ' server errors since start')}${card('Memory', m.memoryMB.rss + ' MB', '', 'heap ' + m.memoryMB.heapUsed + ' MB')}${card('Database size', m.dbBytes == null ? 'n/a' : (m.dbBytes / 1048576).toFixed(1) + ' MB')}</div>
  <div class="card"><div class="card-title">Alerts</div><div style="font-size:0.85rem">${m.alerting.emailConfigured ? '✅ Email alerts are on (error bursts, backup failures).' : '⚠ Email alerts are off. Set ALERT_EMAIL plus SMTP settings on the server to get emailed when something breaks.'}</div>${m.alerting.recent.length ? '<ul style="font-size:0.8rem;color:var(--text2)">' + m.alerting.recent.map(a => `<li>${escapeHtml(a.at.slice(0, 19))} — ${escapeHtml(a.subject)}</li>`).join('') + '</ul>' : ''}<button class="btn btn-sm" style="margin-top:0.5rem" onclick="renderPage()">↻ Refresh</button></div>`;
            } catch (e) { el.innerHTML = `<div class="alert alert-danger" role="alert">${escapeHtml(e.message)}</div>`; }
        }
        // ---- Audit & backup dashboard (admin): who changed what, tamper check, backup health ----
        async function renderActivity(el) {
            if (liveNeedLogin(el)) return;
            el.innerHTML = '<div class="page-title">Loading…</div>';
            try {
                const [fx, bk] = await Promise.all([backendFetch('/api/admin/audit/facets'), backendFetch('/api/admin/backup/status').catch(() => null)]);
                const b = bk && bk.backup;
                const ago = (t) => { if (!t) return 'never'; const m = Math.round((Date.now() - new Date(t).getTime()) / 60000); return m < 1 ? 'just now' : m < 120 ? m + ' min ago' : Math.round(m / 60) + ' h ago'; };
                const opt = (arr) => '<option value="">All</option>' + arr.map(x => `<option>${escapeHtml(x)}</option>`).join('');
                el.innerHTML = `<div class="page-title">🧾 Activity Log & Backups</div>
  <div class="grid3" style="margin-bottom:1rem">
   <div class="stat-card"><div class="stat-label">Backups</div><div class="stat-value" style="font-size:1.1rem;color:${b && b.enabled ? 'var(--green)' : 'var(--red)'}">${b ? (b.enabled ? 'On' : 'Off') : 'n/a'}</div><div class="stat-change" style="color:var(--text2)">${b ? 'Last success ' + escapeHtml(ago(b.lastSuccessAt)) : ''}</div></div>
   <div class="stat-card"><div class="stat-label">Last restore test</div><div class="stat-value" style="font-size:1.1rem;color:${b && b.lastVerifyOk ? 'var(--green)' : 'var(--gold)'}">${b ? (b.lastVerifiedAt ? (b.lastVerifyOk ? 'Passed' : 'Failed') : 'Not run') : 'n/a'}</div><div class="stat-change" style="color:var(--text2)">${b ? escapeHtml(ago(b.lastVerifiedAt)) : ''}</div></div>
   <div class="stat-card"><div class="stat-label">Audit trail</div><div class="stat-value" style="font-size:1.1rem" id="actChain">—</div><div class="stat-change"><button class="btn btn-sm" onclick="actVerify()">Verify now</button></div></div></div>
  ${b && b.lastError ? `<div class="alert alert-danger" role="alert">Last backup error: ${escapeHtml(String(b.lastError).slice(0, 200))}</div>` : ''}
  <div class="card"><div style="display:flex;gap:0.5rem;flex-wrap:wrap;align-items:flex-end">
   <div><div class="form-label">Action</div><select class="form-input form-select" id="actAction">${opt(fx.actions)}</select></div>
   <div><div class="form-label">Area</div><select class="form-input form-select" id="actEntity">${opt(fx.entities)}</select></div>
   <div><div class="form-label">From</div><input type="date" class="form-input" id="actFrom" /></div>
   <div><div class="form-label">To</div><input type="date" class="form-input" id="actTo" /></div>
   <button class="btn btn-primary btn-sm" onclick="actLoad()">Search</button><button class="btn btn-sm" onclick="actCsv()">⬇ Export CSV</button><button class="btn btn-sm" onclick="backupNowAdmin()">Run backup now</button></div></div>
  <div id="actOut"></div>`;
                actLoad();
            } catch (e) { el.innerHTML = `<div class="alert alert-danger" role="alert">${escapeHtml(e.message)}</div>`; }
        }
        async function actVerify() {
            const el = document.getElementById('actChain'); if (el) el.textContent = 'Checking…';
            try { const c = (await backendFetch('/api/admin/audit/verify')).chain; if (el) el.innerHTML = c.ok ? `<span style="color:var(--green)">Intact (${c.checked})</span>` : '<span style="color:var(--red)">TAMPERED</span>'; }
            catch (e) { if (el) el.textContent = e.message; }
        }
        async function backupNowAdmin() {
            if (!confirm('Run a backup now?')) return;
            try { await backendFetch('/api/admin/backup/run', { method: 'POST' }); renderPage(); } catch (e) { alert(e.message); }
        }
        function actQuery() {
            const g = (i) => document.getElementById(i)?.value || ''; const q = new URLSearchParams({ limit: '300' });
            [['action', 'actAction'], ['entity', 'actEntity'], ['from', 'actFrom'], ['to', 'actTo']].forEach(([k, i]) => { if (g(i)) q.set(k, g(i)); });
            return q.toString();
        }
        async function actLoad() {
            const out = document.getElementById('actOut'); if (!out) return; out.innerHTML = '<div class="card">Loading…</div>';
            try {
                const r = await backendFetch('/api/admin/audit?' + actQuery()); window._actEvents = r.events;
                const meta = (m) => m ? Object.entries(m).slice(0, 4).map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' · ') : '';
                out.innerHTML = `<div class="card"><div style="font-size:0.78rem;color:var(--text2);margin-bottom:0.4rem">${r.events.length} event(s), newest first</div><div class="table-wrap"><table><tr><th>When (UTC)</th><th>Who</th><th>Action</th><th>Area</th><th>Details</th></tr>${r.events.map(e => `<tr><td style="white-space:nowrap">${escapeHtml(String(e.created_at).slice(0, 19))}</td><td>${escapeHtml(e.userName || e.user_id || 'system')}${e.userRole ? ` <span style="font-size:0.68rem;color:var(--text3)">${escapeHtml(e.userRole)}</span>` : ''}</td><td>${escapeHtml(e.action)}</td><td>${escapeHtml(e.entity)}</td><td style="font-size:0.74rem;color:var(--text2)">${escapeHtml(meta(e.meta))}</td></tr>`).join('') || '<tr><td colspan="5" style="color:var(--text2)">No events match.</td></tr>'}</table></div></div>`;
            } catch (e) { out.innerHTML = `<div class="alert alert-danger" role="alert">${escapeHtml(e.message)}</div>`; }
        }
        function actCsv() {
            const q = (x) => '"' + String(x == null ? '' : x).replace(/"/g, '""').replace(/^([=+\-@])/, "'$1") + '"';
            const lines = ['when_utc,who,role,action,area,entity_id,ip,details'];
            (window._actEvents || []).forEach(e => lines.push([e.created_at, e.userName || e.user_id || 'system', e.userRole, e.action, e.entity, e.entity_id, e.ip_address, e.meta ? JSON.stringify(e.meta) : ''].map(q).join(',')));
            const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv' })); a.download = 'activity-log.csv'; a.click();
        }
        // ---- Account & security: change password; email reset link (works without OTP demo) ----
        function renderAccountSecurity(el) {
            if (liveNeedLogin(el)) return;
            el.innerHTML = `<div class="page-title">🔐 Account & Security</div>
  <div class="card" style="max-width:460px"><div class="card-title">Change password</div>
  <div class="form-group"><div class="form-label">Current password</div><input type="password" class="form-input" id="cpCur" autocomplete="current-password" /></div>
  <div class="form-group"><div class="form-label">New password (8+ characters, letter and number)</div><input type="password" class="form-input" id="cpNew" autocomplete="new-password" /></div>
  <div class="form-group"><div class="form-label">Repeat new password</div><input type="password" class="form-input" id="cpNew2" autocomplete="new-password" /></div>
  <button class="btn btn-primary btn-sm" onclick="changeMyPassword()">Update password</button> <span id="cpMsg" role="alert" style="font-size:0.8rem"></span></div>`;
        }
        async function changeMyPassword() {
            const g = (i) => document.getElementById(i).value; const m = document.getElementById('cpMsg');
            if (g('cpNew') !== g('cpNew2')) { m.style.color = 'var(--red)'; m.textContent = 'New passwords do not match.'; return; }
            m.style.color = 'var(--text2)'; m.textContent = 'Saving…';
            try { await backendFetch('/api/auth/change-password', { method: 'POST', body: JSON.stringify({ currentPassword: g('cpCur'), newPassword: g('cpNew') }) }); m.style.color = 'var(--green)'; m.textContent = 'Password updated ✅'; ['cpCur', 'cpNew', 'cpNew2'].forEach(i => { document.getElementById(i).value = ''; }); }
            catch (e) { m.style.color = 'var(--red)'; m.textContent = e.message; }
        }
        async function emailResetLink() {
            const id = (document.getElementById('portalResetIdentity')?.value || '').trim();
            if (!id.includes('@')) { alert('Enter your account email address.'); return; }
            try { const r = await backendFetch('/api/auth/forgot', { method: 'POST', body: JSON.stringify({ email: id }) }); alert(r.message); } catch (e) { alert(e.message); }
        }
        // ---- Staff entry of real records (roster → database) ----------------------------------
        const todayISO = () => new Date().toISOString().slice(0, 10);
        async function liveRoster() {
            if (!window._liveRoster) window._liveRoster = (await backendFetch('/api/records/roster')).students;
            return window._liveRoster;
        }
        function liveNeedLogin(el) {
            if (liveRole()) return false;
            el.innerHTML = '<div class="page-title">Sign in required</div><div class="alert alert-info">Sign in with your college account to enter real records.</div>';
            return true;
        }

        // CSV helper: reads "email,value" rows and fills the review table (nothing is saved until staff press Save).
        function liveCsvFill(file, selector, msgId, kind) {
            const msg = document.getElementById(msgId);
            if (!file) return;
            if (file.size > 500000) { msg.textContent = 'File too large (max 500 KB).'; return; }
            const rd = new FileReader();
            rd.onload = () => {
                const roster = window._liveRoster || [];
                const byEmail = new Map(roster.map(r => [String(r.email).toLowerCase(), r.id]));
                const inputs = new Map([...document.querySelectorAll(selector)].map(i => [i.dataset.sid, i]));
                let ok = 0; const skipped = [];
                String(rd.result).split(/\r?\n/).forEach((line, n) => {
                    const [em, val] = line.split(',').map(x => (x || '').trim().replace(/^"|"$/g, ''));
                    if (!em || /^email$/i.test(em)) return;
                    const id = byEmail.get(em.toLowerCase()); const inp = id && inputs.get(id);
                    if (!inp) { skipped.push(em); return; }
                    if (kind === 'att') {
                        const v = String(val).toLowerCase();
                        if (!['present', 'absent', 'late'].includes(v)) { skipped.push(em + ' (status "' + val + '")'); return; }
                        inp.value = v;
                    } else {
                        if (val === '' || isNaN(Number(val))) { skipped.push(em + ' (marks "' + val + '")'); return; }
                        inp.value = Number(val);
                    }
                    ok++;
                });
                msg.textContent = `Filled ${ok} row(s) — review, then press Save.` + (skipped.length ? ` Skipped ${skipped.length}: ${skipped.slice(0, 4).join(', ')}${skipped.length > 4 ? '…' : ''}` : '');
            };
            rd.readAsText(file);
        }
        async function renderLiveAttendance(el) {
            if (liveNeedLogin(el)) return;
            el.innerHTML = '<div class="page-title">Loading roster…</div>';
            try {
                const roster = await liveRoster();
                window._liveAttRoster = roster;
                el.innerHTML = `<div class="page-title">🟢 Mark Attendance (saved to the college database)</div>
  <div class="page-sub">What you save here is what students, parents and the WhatsApp bot see. CSV format: <code>email,status</code> (present/absent/late). Saving again for the same subject and date updates it.</div>
  <div class="card"><div class="form-row">
    <div class="form-group"><div class="form-label">Subject</div><input class="form-input" id="laSubject" placeholder="e.g. Data Structures" maxlength="120" /></div>
    <div class="form-group"><div class="form-label">Date</div><input type="date" class="form-input" id="laDate" value="${todayISO()}" max="${todayISO()}" onchange="liveAttLoad()" /></div></div>
    <div style="display:flex;gap:0.4rem;margin:0.5rem 0"><button class="btn btn-sm" onclick="liveAttAll('present')">✓ All present</button><button class="btn btn-sm" onclick="liveAttLoad()">↻ Load saved</button><button class="btn btn-primary btn-sm" onclick="liveAttSave()">Save attendance</button><label class="btn btn-sm" style="cursor:pointer">⬆ Upload CSV<input type="file" accept=".csv,text/csv" style="display:none" onchange="liveCsvFill(this.files[0],'.la-sel','laMsg','att');this.value=''" /></label><span id="laMsg" style="font-size:0.78rem;color:var(--text2);align-self:center"></span></div>
    ${roster.length ? `<div class="table-wrap"><table><tr><th>Student</th><th>Status</th></tr>${roster.map(r => `<tr><td>${escapeHtml(r.name)}<div style="font-size:0.68rem;color:var(--text3)">${escapeHtml(r.email)}</div></td><td><select class="form-input form-select la-sel" data-sid="${escapeHtml(r.id)}" style="width:130px"><option value="present">Present</option><option value="absent">Absent</option><option value="late">Late</option></select></td></tr>`).join('')}</table></div>` : '<div class="alert alert-info">No student accounts yet. Students appear here after they register.</div>'}
  </div>`;
            } catch (e) { el.innerHTML = `<div class="page-title">Couldn't load</div><div class="alert alert-danger" role="alert">${escapeHtml(e.message)}</div><button class="btn btn-primary" onclick="window._liveRoster=null;renderPage()">Retry</button>`; }
        }
        function liveAttAll(st) { document.querySelectorAll('.la-sel').forEach(s => { s.value = st; }); }
        async function liveAttLoad() {
            const subject = document.getElementById('laSubject')?.value.trim(); const date = document.getElementById('laDate')?.value;
            const msg = document.getElementById('laMsg'); if (!subject || !date) { if (msg) msg.textContent = 'Enter a subject first.'; return; }
            try {
                const r = await backendFetch(`/api/records/attendance?subject=${encodeURIComponent(subject)}&date=${date}`);
                const m = new Map(r.records.map(x => [x.studentId, x.status]));
                document.querySelectorAll('.la-sel').forEach(s => { if (m.has(s.dataset.sid)) s.value = m.get(s.dataset.sid); });
                if (msg) msg.textContent = r.records.length ? `Loaded ${r.records.length} saved entries.` : 'Nothing saved yet for this subject and date.';
            } catch (e) { if (msg) msg.textContent = e.message; }
        }
        async function liveAttSave() {
            const subject = document.getElementById('laSubject')?.value.trim(); const date = document.getElementById('laDate')?.value;
            const msg = document.getElementById('laMsg'); if (!subject) { if (msg) msg.textContent = 'Enter a subject.'; return; }
            const records = [...document.querySelectorAll('.la-sel')].map(s => ({ studentId: s.dataset.sid, status: s.value }));
            if (msg) msg.textContent = 'Saving…';
            try {
                const r = await backendFetch('/api/records/attendance', { method: 'POST', body: JSON.stringify({ subject, date, records }) });
                if (msg) msg.textContent = `Saved ✅ (${r.created} new, ${r.updated} updated)`;
            } catch (e) { if (msg) msg.textContent = '❌ ' + e.message; }
        }
        async function renderLiveMarks(el) {
            if (liveNeedLogin(el)) return;
            el.innerHTML = '<div class="page-title">Loading roster…</div>';
            try {
                const roster = await liveRoster();
                el.innerHTML = `<div class="page-title">🟢 Enter Marks (saved to the college database)</div>
  <div class="page-sub">Students and parents see these marks immediately. CSV format: <code>email,marks</code>. Saving again for the same subject, exam and term updates them.</div>
  <div class="card"><div class="form-row">
    <div class="form-group"><div class="form-label">Subject</div><input class="form-input" id="lmSubject" maxlength="120" /></div>
    <div class="form-group"><div class="form-label">Exam</div><input class="form-input" id="lmExam" placeholder="e.g. Mid-1, Unit test" maxlength="60" /></div></div>
    <div class="form-row"><div class="form-group"><div class="form-label">Term (optional)</div><input class="form-input" id="lmTerm" maxlength="60" /></div>
    <div class="form-group"><div class="form-label">Max marks</div><input type="number" class="form-input" id="lmMax" value="50" min="1" max="1000" /></div></div>
    <div style="display:flex;gap:0.4rem;margin:0.5rem 0"><button class="btn btn-primary btn-sm" onclick="liveMarksSave()">Save marks</button><label class="btn btn-sm" style="cursor:pointer">⬆ Upload CSV<input type="file" accept=".csv,text/csv" style="display:none" onchange="liveCsvFill(this.files[0],'.lm-in','lmMsg','marks');this.value=''" /></label><span id="lmMsg" style="font-size:0.78rem;color:var(--text2);align-self:center"></span></div>
    ${roster.length ? `<div class="table-wrap"><table><tr><th>Student</th><th>Marks</th></tr>${roster.map(r => `<tr><td>${escapeHtml(r.name)}<div style="font-size:0.68rem;color:var(--text3)">${escapeHtml(r.email)}</div></td><td><input type="number" step="0.5" min="0" class="form-input lm-in" data-sid="${escapeHtml(r.id)}" style="width:110px" placeholder="—" /></td></tr>`).join('')}</table></div>` : '<div class="alert alert-info">No student accounts yet.</div>'}
  </div>`;
            } catch (e) { el.innerHTML = `<div class="page-title">Couldn't load</div><div class="alert alert-danger" role="alert">${escapeHtml(e.message)}</div><button class="btn btn-primary" onclick="window._liveRoster=null;renderPage()">Retry</button>`; }
        }
        async function liveMarksSave() {
            const g = (id) => document.getElementById(id)?.value.trim();
            const msg = document.getElementById('lmMsg');
            const records = [...document.querySelectorAll('.lm-in')].filter(i => i.value !== '').map(i => ({ studentId: i.dataset.sid, marks: Number(i.value) }));
            if (!g('lmSubject') || !g('lmExam')) { if (msg) msg.textContent = 'Enter subject and exam.'; return; }
            if (!records.length) { if (msg) msg.textContent = 'Enter at least one mark.'; return; }
            if (msg) msg.textContent = 'Saving…';
            try {
                const r = await backendFetch('/api/records/grades', { method: 'POST', body: JSON.stringify({ subject: g('lmSubject'), examType: g('lmExam'), term: g('lmTerm'), maxMarks: Number(g('lmMax')), records }) });
                if (msg) msg.textContent = `Saved ✅ (${r.created} new, ${r.updated} updated)`;
            } catch (e) { if (msg) msg.textContent = '❌ ' + e.message; }
        }
        async function renderLiveFees(el) {
            if (liveNeedLogin(el)) return;
            el.innerHTML = '<div class="page-title">Loading fees…</div>';
            try {
                const q = window._liveFeeQ || ''; const st = window._liveFeeSt || '';
                const [led, roster] = await Promise.all([backendFetch(`/api/records/fees?q=${encodeURIComponent(q)}${st ? '&status=' + st : ''}`), liveRoster()]);
                const badge = { paid: 'badge-green', pending: 'badge-blue', overdue: 'badge-red' };
                el.innerHTML = `<div class="page-title">🟢 Fee Ledger (college database)</div>
  <div class="grid3" style="margin-bottom:1rem"><div class="stat-card"><div class="stat-label">Outstanding</div><div class="stat-value" style="color:var(--red)">₹${led.totals.due.toLocaleString()}</div></div><div class="stat-card"><div class="stat-label">Collected</div><div class="stat-value" style="color:var(--green)">₹${led.totals.paid.toLocaleString()}</div></div><div class="stat-card"><div class="stat-label">Records</div><div class="stat-value">${led.fees.length}</div></div></div>
  <div class="card"><div class="card-title">Add a fee</div><div class="form-row"><div class="form-group"><div class="form-label">Student</div><select class="form-input form-select" id="lfStu">${roster.map(r => `<option value="${escapeHtml(r.id)}">${escapeHtml(r.name)}</option>`).join('')}</select></div><div class="form-group"><div class="form-label">Amount (₹)</div><input type="number" min="1" class="form-input" id="lfAmt" /></div><div class="form-group"><div class="form-label">Due date</div><input type="date" class="form-input" id="lfDue" /></div></div><button class="btn btn-primary btn-sm" onclick="liveFeeAdd()">Add fee</button> <span id="lfMsg" style="font-size:0.78rem;color:var(--text2)"></span></div>
  <div class="card"><div style="display:flex;gap:0.5rem;margin-bottom:0.6rem;flex-wrap:wrap"><input class="form-input" id="lfQ" placeholder="Search student" value="${escapeHtml(q)}" style="max-width:220px" /><select class="form-input form-select" id="lfSt" style="max-width:150px"><option value="">All</option>${['pending', 'overdue', 'paid'].map(x => `<option ${st === x ? 'selected' : ''}>${x}</option>`).join('')}</select><button class="btn btn-sm" onclick="window._liveFeeQ=document.getElementById('lfQ').value;window._liveFeeSt=document.getElementById('lfSt').value;renderPage()">Filter</button></div>
  <div class="table-wrap"><table><tr><th>Student</th><th>Amount</th><th>Due</th><th>Status</th><th></th></tr>${led.fees.map(f => `<tr><td>${escapeHtml(f.name)}</td><td>₹${f.amount.toLocaleString()}</td><td>${escapeHtml(f.dueDate || '—')}</td><td><span class="badge ${badge[f.status] || 'badge-blue'}">${escapeHtml(f.status)}</span></td><td>${f.status === 'paid' ? '' : `<button class="btn btn-sm" onclick="liveFeePay('${escapeHtml(f.id)}')">Mark paid</button>`}</td></tr>`).join('') || '<tr><td colspan="5" style="color:var(--text2)">No fee records.</td></tr>'}</table></div></div>`;
            } catch (e) { el.innerHTML = `<div class="page-title">Couldn't load</div><div class="alert alert-danger" role="alert">${escapeHtml(e.message)}</div><button class="btn btn-primary" onclick="renderPage()">Retry</button>`; }
        }
        async function liveFeeAdd() {
            const msg = document.getElementById('lfMsg');
            try {
                await backendFetch('/api/fees', { method: 'POST', body: JSON.stringify({ studentId: document.getElementById('lfStu').value, amount: Number(document.getElementById('lfAmt').value), dueDate: document.getElementById('lfDue').value || null }) });
                renderPage();
            } catch (e) { if (msg) msg.textContent = '❌ ' + e.message; }
        }
        async function liveFeePay(id) {
            if (!confirm('Mark this fee as paid (cash/cheque received)?')) return;
            try { await backendFetch(`/api/fees/${encodeURIComponent(id)}/pay`, { method: 'POST' }); renderPage(); } catch (e) { alert(e.message); }
        }

