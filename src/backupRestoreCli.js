// Child-process entry used by backup.restoreOnBootSync(). Prints exactly one JSON
// line on stdout, e.g. {"status":"restored"}; everything else goes to stderr.
require('dotenv').config();
const { getConfig, createS3Storage, restoreIfNeeded } = require('./backup');

(async () => {
  const cfg = getConfig();
  if (!cfg.enabled) return console.log(JSON.stringify({ status: 'not-run' }));
  const status = await restoreIfNeeded({ storage: createS3Storage(cfg), cfg });
  console.log(JSON.stringify({ status }));
})().catch((e) => {
  console.error('[backup] restore error:', e.message);
  process.exit(1);
});
