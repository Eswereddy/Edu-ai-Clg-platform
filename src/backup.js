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
  };
}

function dbPath() {
  return process.env.DB_PATH || path.join(__dirname, '..', 'data', 'eduai.db');
}

// Minimal storage interface: put(key, Buffer) / get(key) -> Buffer | null.
function createS3Storage(cfg) {
  const { S3Client, PutObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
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

async function runBackup({ db, storage, cfg, force = false }) {
  if (state.running) return { skipped: 'already-running' };
  if (state.uploadsPaused && !force) return { skipped: 'paused' };
  state.running = true;
  try {
    const gz = snapshotGzip(db);
    // Hash the *uncompressed* content so unchanged data is never re-uploaded.
    const sha = crypto.createHash('sha256').update(zlib.gunzipSync(gz)).digest('hex');
    if (sha === state.lastSha && !force) return { skipped: 'unchanged' };

    await storage.put(`${cfg.prefix}/latest.db.gz`, gz);
    const day = new Date().toISOString().slice(0, 10);
    const dailyKey = `${cfg.prefix}/daily/${day}.db.gz`;
    await storage.put(dailyKey, gz); // newest snapshot of each day is kept as a rollback point
    state.lastDailyKey = dailyKey;
    state.lastSha = sha;
    state.lastBytes = gz.length;
    state.lastSuccessAt = new Date().toISOString();
    state.lastError = null;
    return { ok: true, bytes: gz.length };
  } catch (e) {
    state.lastError = `${new Date().toISOString()} ${e.message}`;
    console.error('[backup] failed:', e.message);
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

  handle = { storage, cfg, runNow: () => runBackup({ db, storage, cfg, force: true }) };
  return handle;
}

let handle = null;
async function runNow() {
  if (!handle) return { ok: false, error: 'Backups are not enabled (BACKUP_S3_* not set)' };
  return handle.runNow();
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
  };
}

module.exports = { runNow, getConfig, createS3Storage, runBackup, restoreIfNeeded, restoreOnBootSync, startBackups, status, snapshotGzip, state };
