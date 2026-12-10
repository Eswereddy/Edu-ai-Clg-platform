# EduAI — Full-Stack College Management Platform

A single Node/Express backend that powers **five portals** — Student, Faculty,
Parent, Admin, and AI-Admin — for a complete college management system. It
started as one AI-relay endpoint and has grown, additively, into a real
backend with authentication, a SQLite database, and **99 mounted API route
groups** covering everything from attendance and grading to hostel
allocation, payroll, and blockchain-anchored certificates.

The whole app — frontend and backend — is served from a single origin, so
there's nothing to deploy separately and no CORS configuration to fight.

---

## Table of Contents

- [Why this exists](#why-this-exists)
- [Architecture](#architecture)
- [Tech stack](#tech-stack)
- [Portals & features](#portals--features)
- [AI layer](#ai-layer)
- [Algorithms used](#algorithms-used)
- [Getting started](#getting-started)
- [Environment variables](#environment-variables)
- [API overview](#api-overview)
- [Security](#security)
- [Testing](#testing)
- [Deployment](#deployment)
- [Project structure](#project-structure)
- [Design principle: additive-only](#design-principle-additive-only)
- [Roadmap](#roadmap)

---

## Why this exists

The frontend originally called a single AI bridge endpoint
(`/api/ai/instant`) from every portal, backed by nothing but a hand-written
string-matching stub. This project replaced that stub with a real backend —
and then kept growing, in the same additive style, until it covered the
full operational surface of a college: admissions, academics, attendance,
fees, hostel, transport, placements, payroll, exams, and more, all wired to
real AI features (chat, resume generation, interview coaching, study
planning, career prep) rather than canned responses.

## Architecture

- **One Express app, one origin.** `public/index.html` (a large single-page
  frontend) is served statically alongside the API, so the browser talks to
  one host for everything.
- **SQLite** (`src/db.js`) as the database — every feature module owns its
  own tables, created via `CREATE TABLE IF NOT EXISTS` in that module's own
  file. No shared migrations to break.
- **JWT-based auth** (`src/auth.js`) with `attachUserIfPresent` middleware,
  plus real OAuth2 sign-in (Google, LinkedIn, GitHub).
- **Role-scoped routing.** Every route group is locked to the portal(s) it
  belongs to (`student`, `faculty`, `parent`, `admin`, `ai-admin`), and to
  the caller's own records where relevant.
- **WebSocket layer** (`src/ws.js`) for real-time notifications and live bus
  GPS tracking.
- **Background scheduler** (`src/scheduler.js`) for things like overdue
  library reminders.
- **Landing page.** The site opens on a single **"Login Here"** button; the
  five portal cards (Student/Faculty/Parent/Admin/AI-Admin) are unchanged
  under the hood and appear when that button is clicked, so login is a
  one-tap-then-pick-your-portal flow instead of five cards up front.

## Tech stack

| Layer | Technology |
|---|---|
| Runtime | Node.js ≥ 22.5 |
| Framework | Express 4 |
| Database | SQLite |
| Auth | JSON Web Tokens + bcrypt, OAuth2 (Google/LinkedIn/GitHub) |
| AI | Gemini (primary) → Anthropic Claude (fallback) |
| Real-time | `ws` (WebSocket) |
| PDF generation | PDFKit |
| Documents | `docx` (Word document generation) |
| Email | Nodemailer (SMTP) |
| Push notifications | Firebase Cloud Messaging |
| Payments | Demo UPI/Card gateway |
| Blockchain | `ethers` — certificate hash anchoring (Sepolia testnet) |
| Rate limiting | `express-rate-limit` |

## Portals & features

### 🎓 Student Portal
Profile & bio, skills radar + AI-generated roadmap, syllabus & exam
schedule (with ICS calendar export), holiday calendar, document requests
(with AI-drafted medical letters), backlog/arrear manager, attendance
deficit calculator with AI recovery plan, grade engine (batch comparison +
risk assessment), reward store (redeem points), wellness goals + mood
check-ins, personal job tracker, AI cover letter generator, AI study
summarizer + diagram generation, AI live interview bot + DSA practice,
meeting requests, timetable CSV export, personal to-do planner, personal
notes/bookmarks, daily study-streak tracker, and a one-call aggregated
dashboard pulling from attendance, assignments, quizzes, library, fees,
academics, notifications, gamification, and events.

### 👨‍🏫 Faculty Portal
Personal to-do planner, private lesson/student notes, read-only gradebook
analytics, class analytics dashboard, full read-only student profiles, and
an aggregated faculty dashboard.

### 👪 Parent Portal
Verified multi-child linking, live bus GPS tracking, wellness & mental
health alerts, personal reminders, a demo payment gateway for fees, and a
read-only dashboard (all-children overview + per-child detail).

### 🛠️ Admin Portal
Unified pending-approvals inbox (leave, certificates, admissions, parent
links), platform-wide KPI dashboard, real-time broadcast announcements, and
a searchable audit log.

### 🤖 AI-Admin Portal
AI governance controls and administration of the AI memory system across
users.

### 🏫 Institution-wide modules
Admissions & enrollment (applications, seat matrix, auto-enroll, interview
scheduling), exam cell (scheduling, seating, invigilation, results,
revaluation), hostel (room inventory + allocation, mess menu, meal
attendance, complaints), transport (routes, stops, subscriptions, live GPS
tracking), payroll & HR (staff profiles, payroll runs, payslip PDFs, Indian
TDS-aware tax calculation, Form-16 summaries, faculty self-service),
placements & alumni (job postings, applications, alumni registry, live job
feed via Adzuna, an AI placement autopilot), inventory & asset management
(with depreciation and work orders), canteen ordering, campus security
(visitor QR passes, CCTV registry, parking), library, timetable, gradebook,
messaging, forum, gamification, and blockchain-anchored certificate
verification.

## AI layer

Every AI-powered feature across all portals routes through one contract:

```
POST /api/ai/instant
```

- **Provider chain:** Gemini is tried first (free tier); Anthropic Claude is
  the fallback if Gemini is unset or its call fails.
- **RAG:** `src/rag.js` provides TF-IDF-based retrieval over platform facts
  (attendance policy, grading scale, fee rules, etc.), with an optional
  upgrade path to a real vector store (`src/vectorStore.js`, backed by
  Pinecone + Voyage embeddings) via `vectorDbRoutes.js`.
- **Per-user AI memory:** `src/memory.js` persists context across a user's
  sessions.
- **Role-specific prompts:** `src/rolePrompts.js` tailors the system prompt
  per portal.
- **Multilingual:** `src/i18n.js` + Google Translate support UI and AI
  responses in multiple languages, with text-to-speech via Google Cloud TTS.

## Algorithms used

Most "AI" features (interview coaching, curriculum mapping, sentiment
narratives, placement matching, etc.) work by prompting Gemini/Claude
through `src/aiJsonHelper.js` rather than a hand-rolled algorithm — the
model does the reasoning. The parts of the platform that *are* genuine,
hand-implemented algorithms are:

| Algorithm | Where | What it does |
|---|---|---|
| **TF‑IDF (term frequency–inverse document frequency)** | `src/rag.js` | Weighs each word in the knowledge-base corpus by how distinctive it is, so common words (e.g. "the", "class") count for less than topic-specific ones. |
| **Cosine similarity** | `src/rag.js`, `src/vectorStore.js` | Compares the TF‑IDF vector (or embedding vector) of a user's question against every document's vector to rank which facts are most relevant — this is the retrieval step of the platform's RAG pipeline. |
| **Feature hashing / hashing-trick bag-of-words embedding** | `src/vectorStore.js` | The zero-config fallback embedding (used when no Voyage/OpenAI key is set) — the same trick behind scikit-learn's `HashingVectorizer`: each word is hashed into one of 256 fixed dimensions, giving a deterministic vector with no training or API call needed. |
| **bcrypt password hashing** | `src/auth.js` | A slow, salted one-way hashing algorithm used to store passwords so plaintext is never persisted. |
| **JWT / HMAC signing** | `src/auth.js` | Signs session tokens so the server can verify they weren't tampered with, without a server-side session store. |
| **Rule-based (threshold) risk scoring** | `src/gradeEngine.js` | A deliberately simple, explainable classifier — not a trained model — that flags a student as low/medium/high risk based on fixed SGPA and attendance thresholds, so a faculty member can see exactly why a flag was raised. |
| **Percentile ranking** | `src/gradeEngine.js` | Sorts a class's SGPA scores and derives each student's rank and percentile within the batch. |
| **Slab-based tax calculation** | `src/payrollTax.js` | Bracket-lookup TDS computation over illustrative income slabs (not live CBDT rates — see the file's own disclaimer). |
| **SHA-256 hash anchoring** | `src/certificateBlockchainAnchor.js` (via `ethers`) | Hashes a certificate's contents and writes only the hash on-chain (Sepolia testnet) so authenticity can be verified without storing the document itself on-chain. |

If you're looking for "the" algorithm behind the AI-Admin portal's smarter
features (curriculum relevance scores, exam difficulty index, achievement
recommendations, sentiment heatmap, placement matching) — those are LLM
prompt/response pipelines (Gemini-first, Claude-fallback) with structured
JSON output, not classical algorithms; the table above is the non-LLM logic.

## Getting started

```bash
git clone <this-repo>
cd eduai-backend
npm install
cp .env.example .env
# edit .env — at minimum set JWT_SECRET, and GEMINI_API_KEY or ANTHROPIC_API_KEY
npm start
```

Open **http://localhost:4111** — frontend and backend are served from the
same origin.

```bash
npm run dev    # auto-restart on file changes
npm test       # run the test suite
```

## Environment variables

Only `JWT_SECRET` is strictly required to boot. Every other integration
degrades gracefully — if its variables are unset, that feature is simply
disabled rather than crashing the server.

| Variable | Purpose |
|---|---|
| `JWT_SECRET` | **Required.** Signs auth tokens. |
| `GEMINI_API_KEY`, `GEMINI_MODEL` | Primary AI provider. |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` | Fallback AI provider. |
| `PORT`, `DB_PATH` | Server port and SQLite file location. |
| `SMTP_*` | Email for password resets and notifications. |
| `FIREBASE_SERVICE_ACCOUNT[_PATH]` | Push notifications (FCM). |
| `GOOGLE_TRANSLATE_API_KEY` | Multilingual UI/AI responses. |
| `ADZUNA_APP_ID`, `ADZUNA_APP_KEY`, `ADZUNA_COUNTRY` | Live job feed. |
| `GOOGLE_TTS_API_KEY` | Text-to-speech for the parent voice assistant. |
| `PINECONE_API_KEY`, `PINECONE_HOST`, `VOYAGE_API_KEY`, `OPENAI_API_KEY` | Vector-DB RAG upgrade. |
| `BLOCKCHAIN_RPC_URL`, `BLOCKCHAIN_PRIVATE_KEY`, `BLOCKCHAIN_ANCHOR_ADDRESS`, `BLOCKCHAIN_EXPLORER_BASE` | Certificate blockchain anchoring (testnet only). |
| `RATE_LIMIT_PER_MINUTE`, `WRITE_RATE_LIMIT_PER_MINUTE` | Abuse/cost limits. |
| `PUBLIC_BASE_URL`, `GOOGLE_CLIENT_ID/SECRET`, `LINKEDIN_CLIENT_ID/SECRET`, `GITHUB_CLIENT_ID/SECRET` | OAuth2 "Continue with..." sign-in. |

See `.env.example` for the full annotated list.

## API overview

**Core AI bridge**

```
POST /api/ai/instant     — the single endpoint every AI feature calls
GET  /api/ai/status      — reports provider/model without making a call
GET  /api/health         — liveness check
```

**Everything else** is organized into 99 role-scoped route groups under
`src/routes/`, one per feature area (`authRoutes`, `admissionRoutes`,
`examCellRoutes`, `payrollRoutes`, `hostelRoutes`, `placementRoutes`,
`blockchainVerifyRoutes`, and so on). Each is self-contained: its own file,
its own database tables, its own auth scope.

## Security

- API keys and secrets live only in `.env` on the server — never sent to or
  stored in the browser.
- JWT-based auth with bcrypt password hashing.
- Every route is scoped to the roles that should access it, and further
  scoped to the caller's own records where applicable (a parent only sees
  their own linked children, a faculty member only their own classes, etc.).
- Rate limiting on both general requests and write operations.
- Blockchain integration is testnet-only by design (`Sepolia` recommended;
  mainnet keys explicitly discouraged in `.env.example`).
- CORS is open by default for local development — restrict `origin` in
  `src/server.js` before deploying publicly.

## Testing

```bash
npm test
```

Runs `tests/features.test.js` via Node's built-in test runner.

## Deployment

1. Deploy this folder to any Node host (Render, Railway, Fly.io, a VPS...).
2. Set `JWT_SECRET` and your chosen AI provider key(s) in that host's
   environment variables — add the other integrations as needed.
3. If using OAuth sign-in, register each provider's redirect URI as:
   `<PUBLIC_BASE_URL>/api/auth/oauth/<provider>/callback`
4. Point the frontend's AI bridge settings at your deployed
   `/api/ai/instant` URL if it isn't served from the same origin.

## Project structure

```
eduai-backend/
├─ public/
│  └─ index.html          # the full frontend — all five portals, one file
├─ src/
│  ├─ server.js            # Express app: mounts all 99 route groups
│  ├─ db.js                # SQLite connection
│  ├─ auth.js               # JWT auth middleware
│  ├─ oauth.js               # Google/LinkedIn/GitHub OAuth2
│  ├─ anthropicClient.js    # Claude API wrapper
│  ├─ rolePrompts.js        # per-portal AI system prompts
│  ├─ rag.js / vectorStore.js  # retrieval-augmented generation
│  ├─ memory.js             # per-user AI memory
│  ├─ scheduler.js          # background jobs (e.g. library reminders)
│  ├─ ws.js                  # WebSocket real-time layer
│  ├─ routes/                # 99 route-group files, one per feature area
│  └─ ...                    # ~113 files total; one module per feature
├─ tests/
│  └─ features.test.js
├─ .env.example
└─ package.json
```

## Design principle: additive-only

This codebase was built under a strict rule enforced across every
development pass: **no existing code is ever modified, only added to.**
Every new feature is a new file with its own database tables and its own
route mounts. This is why the module count is high — it's a deliberate
trade-off that keeps every past feature provably untouched as new ones are
added.

## Roadmap

Ideas noted as "still worth adding" during development but not yet built:
a production-grade vector database as the default (rather than opt-in),
broader LMS integration, and deeper reporting/analytics across portals.

---

## Security & performance hardening (latest pass)

- **Roles can't be self-assigned.** Visitors register as `student`/`parent` only. Staff roles need an admin invite (`POST /api/auth/invites`), an email in `ADMIN_EMAILS`, or the shared `STAFF_INVITE_CODE`. Same rule applies to "Continue with Google/LinkedIn/GitHub".
- **OAuth:** only *verified* provider emails can create or link accounts; the JWT now returns in the URL fragment, not the query string.
- **Parents:** a self-declared child ID becomes a pending link request that faculty/admin approve; `canAccessStudent()` in `auth.js` is the single authorization check.
- **Fees / uploads / validation:** students can't mark fees paid (pay via `/api/payments/pay`); uploads are owner/staff/shared-purpose only; attendance, grades and fees are validated.
- **AI endpoint:** role comes from the verified account, anonymous callers get student/parent only and a smaller rate limit.
- **Brute force & proxy:** login/register limiters, `trust proxy` on Render, `helmet`, JSON error handler, random persisted JWT secret instead of a public fallback.
- **Speed:** gzip (1.1 MB frontend → ~230 KB), cached RAG index, SQLite WAL tuning + extra indexes, chat-history retention, static caching.
- Run `npm test` (28 tests including `tests/security.test.js`).

## Persistent data on free hosting (cloud backup)

Render's free tier wipes the disk on every deploy, restart and idle spin-down. Set these on the service and the SQLite database is restored on boot, snapshotted every 5 minutes (only when data changed) and once more on shutdown. Works with any S3-compatible bucket (Cloudflare R2, Backblaze B2, Supabase Storage, AWS S3):

`BACKUP_S3_BUCKET`, `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY`, `BACKUP_S3_ENDPOINT`, optional `BACKUP_S3_REGION` (default `auto`), `BACKUP_PREFIX`, `BACKUP_INTERVAL_MIN`.

Admins can check it at `GET /api/admin/backup/status` and force a snapshot with `POST /api/admin/backup/run`. A dated copy of each day's newest snapshot is kept under `<prefix>/daily/` for rollback.

## Enterprise data layer

- **Migrations** — `src/migrations/NNN_name.js` run once, in order, in a transaction (`npm run migrate`, `npm run migrate:status`). Applied versions are stored in `schema_migrations` and `PRAGMA user_version`. Admin view: `GET /api/admin/system/schema`.
- **Field encryption** — health records (clinic) and staff bank/PAN numbers are AES-256-GCM encrypted at rest (`src/crypto.js`). Set `DATA_ENCRYPTION_KEY` (32 bytes, base64: `openssl rand -base64 32`). To rotate, put the new key in `DATA_ENCRYPTION_KEY` and the old one in `DATA_ENCRYPTION_KEY_PREVIOUS`.
- **Tamper-evident audit** — every audit event stores IP/user agent and a hash chained to the previous event; sensitive reads are logged. Verify with `GET /api/admin/audit/verify` (Admin → Staff Access & Backup → "Verify audit trail").
- **Backups with point-in-time restore** — snapshots every `BACKUP_SNAPSHOT_MIN` (default 15) min are integrity-checked before upload, kept with retention (all for 6 h, hourly for 2 days, daily for 35 days, monthly for ~13 months) and verified daily. `npm run restore:list`; `npm run restore:at -- 2026-12-08T10:00:00Z --target data/restored.db`.
- **Data rights** — `GET /api/me/export` downloads everything stored about the signed-in account; admins can anonymise an account with `POST /api/admin/system/users/:id/erase`.
- **Postgres path** — all SQL goes through `src/db.js`; this layer (migrations, encryption, audit, backups) is storage-agnostic so the engine can be swapped later without redoing the features.

## WhatsApp & admissions growth

- **WhatsApp Center** (Admin → PLUS): attendance alerts, fee reminders, broadcasts, message log. Only people who opted in (My Space → WhatsApp alerts) are messaged; `STOP`/`START` replies are honoured. Phone numbers and message bodies are encrypted at rest.
- **Two modes** — *Link mode* (default, free, no setup): messages are prepared as `wa.me` links staff tap to send. *Cloud mode*: set `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET` (Meta WhatsApp Cloud API; the test number is free). Webhook URL: `https://<your-app>/api/whatsapp/webhook`, subscribe to `messages`. Optional `WHATSAPP_TEMPLATE_NAME` for messages outside the 24-hour window, `WHATSAPP_DEFAULT_COUNTRY_CODE` (default `91`).
- **Parent bot** — a registered number can text `ATTENDANCE`, `FEES` or `MARKS` and gets its own linked child's data; unknown numbers get no reply. Webhook requests must carry a valid `X-Hub-Signature-256`.
- **Admissions & Leads** (Admin → PLUS) + public page `/enquiry.html`: enquiries become tracked leads (new → contacted → visit → applied → admitted), with follow-up dates, notes, funnel stats and one-tap WhatsApp. Duplicate phones merge into one lead; a hidden honeypot field and rate limit (`ENQUIRY_MAX_PER_HOUR`) stop spam.
- **Referrals** — every signed-in user has a referral link in My Space; leads that arrive through it are credited to the student (top referrers shown in Leads). Set `PUBLIC_BASE_URL` so links are absolute, and optional `WHATSAPP_COLLEGE_NUMBER` for a "chat with admissions" link after submitting.

### WhatsApp verification and automation
- **Number verification:** in Cloud API mode, turning alerts on sends a 6-digit code to the number over WhatsApp. Alerts only start after the person enters it (`POST /api/whatsapp/me/verify`). Codes expire in 10 minutes, allow 5 attempts, and are limited to 3 per hour. Unverified numbers are never messaged.
- **Automation (admin → WhatsApp Center):** weekly attendance alerts, fee reminders, and auto-broadcast of new announcements. Recipients are de-duplicated inside the repeat window. These run only in Cloud API mode; in link mode nothing is sent automatically.
