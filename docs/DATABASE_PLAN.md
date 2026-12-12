# Database durability and Postgres plan

## Where we are (measured)
- Engine: SQLite via Node's built-in `node:sqlite`, one file, one server process.
- The code talks to the database **synchronously**: ~1,036 `.prepare(...)` calls in 134 files, 123 `db.exec` calls,
  ~300 SQLite-specific SQL fragments (`datetime('now')`, `IFNULL`, `INSERT OR REPLACE`, `PRAGMA`, `rowid`).
- On Render's free tier the disk is wiped on every deploy, restart and idle spin-down. The app restores from the
  Backblaze snapshot on boot. Snapshots run about every 5 minutes (only when data changed) and once at shutdown,
  so **the worst case is losing the last few minutes of writes** if the server dies abruptly.

## The honest risk
For a pilot with one department this is acceptable *if* backups are verified (Admin → Activity Log & Backups) and
people know a crash can lose up to ~5 minutes. For a whole college (fees, marks, attendance) it is not.

## Recommended path (cheapest first)
### Step 0 — remove the wipe risk (no code change, do this first)
Move the Render service to a paid instance with a **persistent disk** mounted at the folder `DB_PATH` points to.
The database then survives deploys and restarts and the restore-from-backup path becomes a disaster-recovery
fallback instead of the normal path. Keep the Backblaze backups on. Cost is a few dollars a month.
Also stops the free-tier cold start (the first request after idle currently takes ~30–60 s).

### Step 1 — only if you outgrow one server
Postgres (Render Postgres, Neon or Supabase). It adds: multiple app servers, point-in-time recovery, proper
concurrent writes. It is a **multi-week refactor**, not a switch:
1. Introduce a small async data layer (`query/get/run/transaction`) and a SQL dialect helper
   (`now()`, upsert, `LIKE`/`ILIKE`, boolean/integer handling). Run SQLite and Postgres behind the same interface.
2. Convert modules in batches (auth → academics/records → fees → the rest), each batch merged only when the full
   test-suite passes on **both** engines in CI.
3. Write a one-off data copy script (SQLite → Postgres), rehearse it on staging with a copy of production data,
   compare row counts and checksums per table.
4. Cutover in a maintenance window; keep the SQLite file read-only for rollback for 2 weeks.

### Do not
- Switch engines "quickly". With ~1,000 synchronous call sites a rushed change breaks things silently.
- Run two app servers against the SQLite file.

## Decision needed from the owner
Approve Step 0 (paid instance + persistent disk). Postgres (Step 1) only when real usage justifies it.
