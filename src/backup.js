// Free, code-light persistence for hosts with an ephemeral disk (Render free tier).
//
// The app keeps using SQLite exactly as before. This module:
//   1. on boot, if the database file is missing (fresh deploy / spin-down /
//      new instance), restores the newest snapshot from S3-compatible storage;
//   2. every BACKUP_INTERVAL_MIN minutes (default 5) uploads a consistent
//      snapshot (VACUUM INTO -> gzip) when the data changed;
//   3. uploads a final snapshot when the platform sends SIGTERM (redeploy or
//      idle spin-down), so at most a few minutes of changes can ever be lost.
//
// Works with any S3-compatible bucket: Cloudflare R2, Backblaze B2, Supabase
// Storage, AWS S3, MinIO ...  It is fully disabled (a no-op) unless the
// BACKUP_S3_* variables below are set.
//
//   BACKUP_S3_BUCKET            bucket name                         (required)
//   BACKUP_S3_ACCESS_KEY_ID     access key                          (required)
//   BACKUP_S3_SECRET_ACCESS_KEY secret key                          (required)
//   BACKUP_S3_ENDPOINT          e.g. https://<account>.r2.cloudflarestorage.com
//   BACKUP_S3_REGION            default "auto"
//   BACKUP_PREFIX               key prefix, default "eduai"
//   BACKUP_INTERVAL_MIN         default 5

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'latin1');

function getConfig(env = process.env) {
  const bucket = (env.BACKUP_S3_BUCKET || '').trim();
  const accessKeyId = (env.BACKUP_S3_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = (env.BACKUP_S3_SECRET_ACCESS_KEY || '').trim();
  return {
    enabled: Boolean(bucket && accessKeyId && secretAccessKey),
    bucket,
    accessKeyId,
    secretAccessKey,
    endpoint: (env.BACKUP_S3_ENDPOINT || '').trim() || undefined,
    region: (env.BACKUP_S3_REGION || 'auto').trim(),
    prefix: (env.BACKUP_PREFIX || 'eduai').trim().replace(/^\/+|\/+$/g, ''),
    intervalMin: Math.max(1, Number(env.BACKUP_INTERVAL_MIN || 5)),
    snapshotMin: Math.max(1, Number(env.BACKUP_SNAPSHOT_MIN || 15)), // point-in-time restore resolution
  };
}

function dbPath() {
  return process.env.DB_PATH || path.join(__dirname, '..', 'data', 'eduai.db');
}

// Minimal storage interface: put(key, Buffer) / get(key) -> Buffer | null.
function createS3Storage(cfg) {
  const { S3Client, PutObjectCommand, GetObjectCommand, ListObjectsV2Command, DeleteObjectCommand } = require('@aws-sdk/client-s3');
  const client = new S3Client({
    region: cfg.region,
    endpoint: cfg.endpoint,
    forcePathStyle: true,
    // Newer SDKs add CRC32 trailers that Backblaze B2 / some R2 setups reject.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
  });
  return {
    async put(key, body) {
      await client.send(new PutObjectCommand({ Bucket: cfg.bucket, Key: key, Body: body, ContentType: 'application/gzip' }));
    },
    async get(key) {
      try {
        const res = await client.send(new GetObjectCommand({ Bucket: cfg.bucket, Key: key }));
        return Buffer.from(await res.Body.transformToByteArray());
      } catch (e) {
        if (e.name === 'NoSuchKey' || e.$metadata?.httpStatusCode === 404) return null;
        throw e;
      }
    },
    async list(prefix) {
      const out = [];
      let token;
      do {
        const res = await client.send(new ListObjectsV2Command({ Bucket: cfg.bucket, Prefix: prefix, ContinuationToken: token }));
        for (const o of res.Contents || []) out.push({ key: o.Key, size: o.Size, lastModified: o.LastModified });
        token = res.IsTruncated ? res.NextContinuationToken : undefined;
      } while (token);
      return out;
    },
    async del(key) {
      await client.send(new DeleteObjectCommand({ Bucket: cfg.bucket, Key: key }));
    },
  };
}

const state = {
  enabled: false,
  restore: 'not-run', // restored | no-remote | not-needed | failed | not-run
  lastSuccessAt: null,
  lastError: null,
  lastBytes: 0,
  lastSha: null,
  lastDailyKey: null,
  uploadsPaused: false,
  running: false,
  lastSnapshotAt: 0,
  lastVerifiedAt: null,
  lastVerifyOk: null,
  lastVerifyDetail: null,
};

// ------------------------------------------------------------------ snapshot

function snapshotGzip(db) {
  const tmp = path.join(os.tmpdir(), `eduai-snap-${process.pid}-${Date.now()}.db`);
  try {
    db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    return zlib.gzipSync(fs.readFileSync(tmp), { level: 6 });
  } finally {
    for (const f of [tmp, `${tmp}-wal`, `${tmp}-shm`]) fs.rmSync(f, { force: true });
  }
}


// -------------------------------------------------- inspection / retention

// Opens a raw SQLite image read-only, runs PRAGMA integrity_check and counts rows per table.
function inspectSnapshot(raw) {
  const { DatabaseSync } = require('node:sqlite');
  const tmp = path.join(os.tmpdir(), `eduai-inspect-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
  fs.writeFileSync(tmp, raw);
  let conn;
  try {
    conn = new DatabaseSync(tmp, { readOnly: true });
    const integrity = conn.prepare('PRAGMA integrity_check').all().map((r) => Object.values(r)[0]).join(',');
    const tables = {};
    for (const { name } of conn.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) {
      tables[name] = conn.prepare(`SELECT COUNT(*) c FROM "${name.replace(/"/g, '""')}"`).get().c;
    }
    const schemaVersion = Object.values(conn.prepare('PRAGMA user_version').get())[0];
    return { ok: integrity === 'ok', integrity, tables, schemaVersion };
  } finally {
    try { conn && conn.close(); } catch { /* ignore */ }
    for (const f of [tmp, `${tmp}-wal`, `${tmp}-shm`]) fs.rmSync(f, { force: true });
  }
}

const stampOf = (d = new Date()) => d.toISOString().replace(/[:.]/g, '-');
const dateOfStamp = (stamp) => new Date(stamp.replace(/^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d+Z)$/, '$1:$2:$3.$4'));

// Keep every snapshot of the last 6h, then 1/hour for 2 days, 1/day for 35 days, 1/month for ~13 months.
function selectForDeletion(stamps, now = new Date()) {
  const keep = new Set();
  const seen = new Set();
  const sorted = [...stamps].sort().reverse(); // newest first
  for (const st of sorted) {
    const age = now - dateOfStamp(st);
    const iso = dateOfStamp(st).toISOString();
    let bucket = null;
    if (age <= 6 * 3600e3) bucket = `all:${st}`;
    else if (age <= 48 * 3600e3) bucket = `h:${iso.slice(0, 13)}`;
    else if (age <= 35 * 86400e3) bucket = `d:${iso.slice(0, 10)}`;
    else if (age <= 400 * 86400e3) bucket = `m:${iso.slice(0, 7)}`;
    if (bucket && !seen.has(bucket)) { seen.add(bucket); keep.add(st); }
  }
  return sorted.filter((st) => !keep.has(st));
}

async function listRestorePoints({ storage, cfg }) {
  if (!storage.list) return [];
  const objs = await storage.list(`${cfg.prefix}/snapshots/`);
  const stamps = objs.map((o) => o.key.match(/snapshots\/(.+)\.db\.gz$/)?.[1]).filter(Boolean);
  const out = [];
  for (const st of stamps.sort().reverse()) {
    const raw = await storage.get(`${cfg.prefix}/snapshots/${st}.json`);
    let m = null;
    try { m = raw ? JSON.parse(raw.toString()) : null; } catch { /* manifest unreadable */ }
    out.push({ stamp: st, at: dateOfStamp(st).toISOString(), ...(m ? { bytes: m.bytes, schemaVersion: m.schemaVersion, integrity: m.integrity, tables: m.tables } : {}) });
  }
  return out;
}

async function pruneSnapshots({ storage, cfg, now = new Date() }) {
  if (!storage.list || !storage.del) return 0;
  const objs = await storage.list(`${cfg.prefix}/snapshots/`);
  const stamps = [...new Set(objs.map((o) => o.key.match(/snapshots\/(.+)\.(?:db\.gz|json)$/)?.[1]).filter(Boolean))];
  let n = 0;
  for (const st of selectForDeletion(stamps, now)) {
    await storage.del(`${cfg.prefix}/snapshots/${st}.db.gz`);
    await storage.del(`${cfg.prefix}/snapshots/${st}.json`);
    n++;
  }
  return n;
}

function logRun(db, kind, ok, detail) {
  try { db.prepare('INSERT INTO backup_runs (kind, ok, detail) VALUES (?,?,?)').run(kind, ok ? 1 : 0, String(detail).slice(0, 500)); } catch { /* table may not exist yet */ }
}

async function runBackup({ db, storage, cfg, force = false }) {
  if (state.running) return { skipped: 'already-running' };
  if (state.uploadsPaused && !force) return { skipped: 'paused' };
  state.running = true;
  try {
    const gz = snapshotGzip(db);
    // Hash the *uncompressed* content so unchanged data is never re-uploaded.
    const raw = zlib.gunzipSync(gz);
    const sha = crypto.createHash('sha256').update(raw).digest('hex');
    if (sha === state.lastSha && !force) return { skipped: 'unchanged' };

    // Never overwrite a good remote backup with a damaged snapshot.
    const info = inspectSnapshot(raw);
    if (!info.ok) throw new Error(`snapshot failed integrity check: ${info.integrity}`);

    await storage.put(`${cfg.prefix}/latest.db.gz`, gz);
    if (storage.list && Date.now() - state.lastSnapshotAt >= (cfg.snapshotMin || 15) * 60 * 1000) {
      const stamp = stampOf();
      await storage.put(`${cfg.prefix}/snapshots/${stamp}.db.gz`, gz);
      await storage.put(`${cfg.prefix}/snapshots/${stamp}.json`, Buffer.from(JSON.stringify({ at: new Date().toISOString(), sha, bytes: raw.length, schemaVersion: info.schemaVersion, integrity: info.integrity, tables: info.tables })));
      state.lastSnapshotAt = Date.now();
      pruneSnapshots({ storage, cfg }).catch((e) => console.error('[backup] prune failed:', e.message));
    }
    const day = new Date().toISOString().slice(0, 10);
    const dailyKey = `${cfg.prefix}/daily/${day}.db.gz`;
    await storage.put(dailyKey, gz); // newest snapshot of each day is kept as a rollback point
    state.lastDailyKey = dailyKey;
    state.lastSha = sha;
    state.lastBytes = gz.length;
    state.lastSuccessAt = new Date().toISOString();
    state.lastError = null;
    logRun(db, 'snapshot', true, `${gz.length} bytes, schema v${info.schemaVersion}`);
    return { ok: true, bytes: gz.length };
  } catch (e) {
    state.lastError = `${new Date().toISOString()} ${e.message}`;
    console.error('[backup] failed:', e.message);
    logRun(db, 'snapshot', false, e.message);
    return { ok: false, error: e.message };
  } finally {
    state.running = false;
  }
}

// ------------------------------------------------------------------- restore

async function restoreIfNeeded({ storage, cfg, target = dbPath() }) {
  if (fs.existsSync(target) && fs.statSync(target).size > 0) return 'not-needed';
  const gz = await storage.get(`${cfg.prefix}/latest.db.gz`);
  if (!gz) return 'no-remote';
  const raw = zlib.gunzipSync(gz);
  if (raw.length < SQLITE_MAGIC.length || !raw.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC)) {
    throw new Error('latest backup is not a valid SQLite file');
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  for (const f of [`${target}-wal`, `${target}-shm`]) fs.rmSync(f, { force: true });
  const tmp = `${target}.restore-${process.pid}`;
  fs.writeFileSync(tmp, raw);
  fs.renameSync(tmp, target);
  return 'restored';
}

// Called at the very top of server.js, BEFORE db.js opens the database file.
// The restore runs in a child process so this stays synchronous (no top-level
// await in CommonJS) and the main process never holds a half-restored file.
function restoreOnBootSync() {
  const cfg = getConfig();
  state.enabled = cfg.enabled;
  if (!cfg.enabled) return state.restore;
  try {
    const out = execFileSync(process.execPath, [path.join(__dirname, 'backupRestoreCli.js')], {
      env: process.env,
      timeout: 90 * 1000,
      stdio: ['ignore', 'pipe', 'inherit'],
    }).toString();
    const line = out.trim().split('\n').pop();
    state.restore = JSON.parse(line).status;
  } catch (e) {
    state.restore = 'failed';
    console.error('[backup] restore failed:', e.message);
  }
  console.log(`[backup] enabled — boot restore status: ${state.restore}`);
  // If the remote has data we could not fetch, do NOT upload a fresh empty DB over it.
  if (state.restore === 'failed') {
    state.uploadsPaused = true;
    console.error('[backup] uploads paused for this run to protect the existing remote backup');
  }
  return state.restore;
}


// --------------------------------------------- verification / point-in-time

// Downloads the newest remote backup and proves it is restorable: valid SQLite image,
// PRAGMA integrity_check, and a table inventory we can compare with the live database.
async function verifyLatest({ storage, cfg, db }) {
  try {
    const gz = await storage.get(`${cfg.prefix}/latest.db.gz`);
    if (!gz) throw new Error('no remote backup found');
    const raw = zlib.gunzipSync(gz);
    if (!raw.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC)) throw new Error('remote backup is not a SQLite file');
    const info = inspectSnapshot(raw);
    if (!info.ok) throw new Error(`integrity_check: ${info.integrity}`);
    const rows = Object.values(info.tables).reduce((a, b) => a + b, 0);
    const detail = `restorable — ${Object.keys(info.tables).length} tables, ${rows} rows, schema v${info.schemaVersion}`;
    Object.assign(state, { lastVerifiedAt: new Date().toISOString(), lastVerifyOk: true, lastVerifyDetail: detail });
    if (db) logRun(db, 'verify', true, detail);
    return { ok: true, detail, tables: info.tables, schemaVersion: info.schemaVersion };
  } catch (e) {
    Object.assign(state, { lastVerifiedAt: new Date().toISOString(), lastVerifyOk: false, lastVerifyDetail: e.message });
    if (db) logRun(db, 'verify', false, e.message);
    return { ok: false, error: e.message };
  }
}

// Point-in-time restore: newest snapshot taken at or before `at`, written to `target` (never the live DB
// unless the caller passes it explicitly while the app is stopped).
async function restoreAt({ storage, cfg, at, target }) {
  const when = new Date(at);
  if (Number.isNaN(when.getTime())) throw new Error('at must be an ISO date-time');
  const points = (await listRestorePoints({ storage, cfg })).filter((p) => new Date(p.at) <= when);
  if (!points.length) throw new Error('no restore point at or before that time');
  const chosen = points[0];
  const gz = await storage.get(`${cfg.prefix}/snapshots/${chosen.stamp}.db.gz`);
  if (!gz) throw new Error(`snapshot ${chosen.stamp} is missing`);
  const raw = zlib.gunzipSync(gz);
  const info = inspectSnapshot(raw);
  if (!info.ok) throw new Error(`snapshot ${chosen.stamp} failed integrity check`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, raw);
  return { restoredFrom: chosen.at, stamp: chosen.stamp, target, tables: Object.keys(info.tables).length };
}

// ------------------------------------------------------------------ lifecycle

function startBackups({ db }) {
  const cfg = getConfig();
  if (!cfg.enabled) {
    console.log('[backup] disabled (set BACKUP_S3_* variables to persist data across redeploys)');
    return null;
  }
  state.enabled = true;
  const storage = createS3Storage(cfg);
  const tick = () => runBackup({ db, storage, cfg });
  const first = setTimeout(tick, 45 * 1000); // let the app settle, then take the first snapshot
  const timer = setInterval(tick, cfg.intervalMin * 60 * 1000);
  first.unref();
  timer.unref();
  const vFirst = setTimeout(() => verifyLatest({ storage, cfg, db }), 10 * 60 * 1000);
  const vTimer = setInterval(() => verifyLatest({ storage, cfg, db }), 24 * 3600 * 1000);
  vFirst.unref();
  vTimer.unref();

  let shuttingDown = false;
  const onSignal = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[backup] ${signal}: taking final snapshot`);
    await Promise.race([runBackup({ db, storage, cfg }), new Promise((r) => setTimeout(r, 10000))]);
    process.exit(0);
  };
  process.once('SIGTERM', () => onSignal('SIGTERM'));
  process.once('SIGINT', () => onSignal('SIGINT'));

  handle = { storage, cfg, db, runNow: () => runBackup({ db, storage, cfg, force: true }) };
  return handle;
}

let handle = null;
async function runNow() {
  if (!handle) return { ok: false, error: 'Backups are not enabled (BACKUP_S3_* not set)' };
  return handle.runNow();
}

async function verifyNow() {
  if (!handle) return { ok: false, error: 'Backups are not enabled (BACKUP_S3_* not set)' };
  return verifyLatest({ storage: handle.storage, cfg: handle.cfg, db: handle.db });
}

async function restorePoints() {
  if (!handle) return [];
  return listRestorePoints({ storage: handle.storage, cfg: handle.cfg });
}

function status() {
  const cfg = getConfig();
  return {
    enabled: cfg.enabled,
    intervalMin: cfg.intervalMin,
    restore: state.restore,
    uploadsPaused: state.uploadsPaused,
    lastSuccessAt: state.lastSuccessAt,
    lastBytes: state.lastBytes,
    lastDailyKey: state.lastDailyKey,
    lastError: state.lastError,
    snapshotEveryMin: cfg.snapshotMin,
    lastVerifiedAt: state.lastVerifiedAt,
    lastVerifyOk: state.lastVerifyOk,
    lastVerifyDetail: state.lastVerifyDetail,
  };
}

module.exports = { verifyNow, restorePoints, verifyLatest, restoreAt, listRestorePoints, pruneSnapshots, selectForDeletion, inspectSnapshot, runNow, getConfig, createS3Storage, runBackup, restoreIfNeeded, restoreOnBootSync, startBackups, status, snapshotGzip, state };
