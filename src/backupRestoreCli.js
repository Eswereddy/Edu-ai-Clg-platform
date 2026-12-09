// Child-process entry used by backup.restoreOnBootSync(), and an operator tool.
//
//   (no args)                       boot restore: print one JSON line {"status": ...}
//   --list                          list point-in-time restore points
//   --at <ISO> --target <file>      write the newest snapshot at/before <ISO> to <file> (stop the app first
//                                   and copy it over data/eduai.db to roll the live database back)
require('dotenv').config();
const { getConfig, createS3Storage, restoreIfNeeded, listRestorePoints, restoreAt } = require('./backup');

const arg = (n) => { const i = process.argv.indexOf(n); return i > -1 ? process.argv[i + 1] : null; };

(async () => {
  const cfg = getConfig();
  if (!cfg.enabled) return console.log(JSON.stringify({ status: 'not-run' }));
  const storage = createS3Storage(cfg);
  if (process.argv.includes('--list')) return console.table(await listRestorePoints({ storage, cfg }));
  if (arg('--at')) {
    const target = arg('--target');
    if (!target) throw new Error('--target <file> is required with --at');
    return console.log(JSON.stringify(await restoreAt({ storage, cfg, at: arg('--at'), target })));
  }
  const status = await restoreIfNeeded({ storage, cfg });
  console.log(JSON.stringify({ status }));
})().catch((e) => {
  console.error('[backup] restore error:', e.message);
  process.exit(1);
});
