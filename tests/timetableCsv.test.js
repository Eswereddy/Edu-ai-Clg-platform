const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

process.env.DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'eduai-tt-')), 'tt.db');
const timetable = require('../src/timetable');
const csv = require('../src/timetableCsv');
const { db } = require('../src/db');

test('timetable CSV export works with grouped-by-day data and neutralises formulas', () => {
  db.prepare("INSERT INTO users (id, name, email, password_hash, role) VALUES ('f1', 'Fac One', 'f1@t.t', 'x', 'faculty')").run();
  timetable.createSlot({ classSection: 'CSE-A', dayOfWeek: 1, periodNo: 1, startTime: '09:00', endTime: '10:00', subject: '=HYPERLINK("x")', facultyId: 'f1', room: 'R1' });
  const out = csv.sectionCsv('CSE-A');
  const lines = out.split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^day,period,startTime/);
  assert.ok(lines[1].includes("'=HYPERLINK"), 'formula must be prefixed with a quote');
  assert.ok(csv.facultyCsv('f1').includes('CSE-A'));
  assert.equal(csv.sectionCsv('NOPE'), '');
});
