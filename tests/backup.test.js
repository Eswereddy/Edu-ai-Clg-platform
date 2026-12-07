// Backup/restore: snapshot -> object storage -> restore on a "fresh disk".
// Uses (a) an in-memory storage for logic and (b) a tiny local S3-compatible
// HTTP server to exercise the real AWS SDK adapter and the boot-time restore
// child process end to end.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');
const { execFile } = require('node:child_process');
const execFileAsync = require('node:util').promisify(execFile);

const backup = require('../src/backup');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eduai-backup-'));
test.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

function memoryStorage() {
  const objects = new Map();
  return {
    objects,
    async put(k, b) { objects.set(k, Buffer.from(b)); },
    async get(k) { return objects.get(k) || null; },
  };
}
function makeDb(file) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, v TEXT);');
  return db;
}
const cfg = { prefix: 'eduai', enabled: true };

test('snapshot is uploaded, unchanged data is skipped, changes are re-uploaded', async () => {
  const db = makeDb(path.join(tmpDir, 'a.db'));
  db.prepare('INSERT INTO t (v) VALUES (?)').run('hello');
  const storage = memoryStorage();
  Object.assign(backup.state, { lastSha: null, uploadsPaused: false });

  assert.equal((await backup.runBackup({ db, storage, cfg })).ok, true);
  assert.ok(storage.objects.has('eduai/latest.db.gz'));
  assert.ok([...storage.objects.keys()].some((k) => k.startsWith('eduai/daily/')));
  assert.equal((await backup.runBackup({ db, storage, cfg })).skipped, 'unchanged');
  db.prepare('INSERT INTO t (v) VALUES (?)').run('world');
  assert.equal((await backup.runBackup({ db, storage, cfg })).ok, true);
  db.close();
});

test('a fresh disk is restored with all data; an existing DB is never overwritten', async () => {
  const src = makeDb(path.join(tmpDir, 'src.db'));
  src.prepare('INSERT INTO t (v) VALUES (?)').run('keep-me');
  const storage = memoryStorage();
  Object.assign(backup.state, { lastSha: null, uploadsPaused: false });
  await backup.runBackup({ db: src, storage, cfg });
  src.close();

  const target = path.join(tmpDir, 'fresh', 'eduai.db');
  assert.equal(await backup.restoreIfNeeded({ storage, cfg, target }), 'restored');
  const restored = new DatabaseSync(target);
  assert.equal(restored.prepare('SELECT v FROM t').get().v, 'keep-me');
  restored.close();
  assert.equal(await backup.restoreIfNeeded({ storage, cfg, target }), 'not-needed');
  assert.equal(await backup.restoreIfNeeded({ storage: memoryStorage(), cfg, target: path.join(tmpDir, 'none.db') }), 'no-remote');
});

test('a corrupt backup is rejected instead of replacing the database', async () => {
  const storage = memoryStorage();
  storage.objects.set('eduai/latest.db.gz', zlib.gzipSync(Buffer.from('definitely not sqlite')));
  const target = path.join(tmpDir, 'corrupt', 'eduai.db');
  await assert.rejects(backup.restoreIfNeeded({ storage, cfg, target }), /not a valid SQLite/);
  assert.equal(fs.existsSync(target), false);
});

test('real S3 adapter + boot-time restore child process against a local S3-compatible server', async () => {
  const store = new Map();
  const server = http.createServer((req, res) => {
    const key = decodeURIComponent(req.url.split('?')[0]);
    if (req.method === 'PUT') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => { store.set(key, Buffer.concat(chunks)); res.writeHead(200, { ETag: '"x"' }); res.end(); });
    } else if (req.method === 'GET' && store.has(key)) {
      res.writeHead(200, { 'Content-Length': store.get(key).length }); res.end(store.get(key));
    } else {
      res.writeHead(404, { 'Content-Type': 'application/xml' });
      res.end('<?xml version="1.0"?><Error><Code>NoSuchKey</Code><Message>nope</Message></Error>');
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const env = {
    BACKUP_S3_BUCKET: 'bkt', BACKUP_S3_ACCESS_KEY_ID: 'k', BACKUP_S3_SECRET_ACCESS_KEY: 's',
    BACKUP_S3_ENDPOINT: `http://127.0.0.1:${server.address().port}`, BACKUP_PREFIX: 'eduai',
  };
  try {
    const c = backup.getConfig(env);
    assert.equal(c.enabled, true);
    const storage = backup.createS3Storage(c);

    const src = makeDb(path.join(tmpDir, 'real.db'));
    src.prepare('INSERT INTO t (v) VALUES (?)').run('through-s3');
    Object.assign(backup.state, { lastSha: null, uploadsPaused: false });
    assert.equal((await backup.runBackup({ db: src, storage, cfg: c })).ok, true);
    src.close();
    assert.ok(store.has('/bkt/eduai/latest.db.gz'));

    // Simulate a brand-new instance: no DB file; the child process restores it.
    const target = path.join(tmpDir, 'boot', 'eduai.db');
    // Async on purpose: the mock S3 server lives in this process, so a blocking exec would deadlock.
    const { stdout } = await execFileAsync(process.execPath, [path.join(__dirname, '..', 'src', 'backupRestoreCli.js')], {
      env: { ...process.env, ...env, DB_PATH: target },
    });
    const out = stdout.trim().split('\n').pop();
    assert.equal(JSON.parse(out).status, 'restored');
    const db = new DatabaseSync(target);
    assert.equal(db.prepare('SELECT v FROM t').get().v, 'through-s3');
    db.close();
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test('backups are a no-op when BACKUP_S3_* is not configured', () => {
  assert.equal(backup.getConfig({}).enabled, false);
  assert.equal(backup.startBackups({ db: null }), null);
});
