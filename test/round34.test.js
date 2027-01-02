'use strict';

/* Round 34: the bill on/off state is gone (Daniel, Dec 17, 2026:
   "Can we get rid of counting this one? It's weird — it's either
   there or not."). A bill that exists counts in the road; the way
   to stop one is to delete it. These pins guard:
     - the migration drops the bills.active column from a pre-34
       database and keeps every bill (a formerly-off bill included);
     - the bills API neither stores nor returns an `active` field —
       a stale client still sending active: 0 gets a bill that
       COUNTS in the projection;
     - the Excel export has no "On" column and no ="Yes" gate in
       its Daily Flow formulas, and its frequency Key moved to
       column I;
     - the shell carries no trace of the switch (PWA version pin
       moved to round35's test when the shell bumped to v30). */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-r34-test-'));
process.env.DATA_DIR = dataDir;
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['r34', 'test', 'secret'].join('-');
process.env.MOCK_MODE = '1';

// A pre-round-34 database: the bills table still has the `active`
// column, and one bill is switched OFF. Created before the app (and
// its boot migration) ever sees the file.
{
  const Database = require('better-sqlite3');
  const legacy = new Database(path.join(dataDir, 'mycash.db'));
  legacy.exec(`CREATE TABLE bills (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    amount REAL NOT NULL,
    kind TEXT NOT NULL DEFAULT 'bill',
    frequency TEXT NOT NULL DEFAULT 'monthly',
    anchor_date TEXT NOT NULL,
    end_date TEXT,
    category TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    payday_timing INTEGER NOT NULL DEFAULT 0,
    pay_self INTEGER NOT NULL DEFAULT 0
  );`);
  legacy
    .prepare("INSERT INTO bills (user_id, name, amount, frequency, anchor_date, active) VALUES (1, 'Paused Rent', 1200, 'monthly', '2026-01-01', 0)")
    .run();
  legacy.close();
}

const ExcelJS = require('exceljs');
const { app } = require('../src/server');
const { getDb } = require('../src/db');
const { buildExportWorkbook } = require('../src/export');
const engine = require('../src/engine');

let server;
let base;

before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function served(p) { return (await fetch(`${base}${p}`)).text(); }

test('round34: the migration drops bills.active and keeps the formerly-off bill', () => {
  const db = getDb();
  const cols = db.pragma('table_info(bills)').map((c) => c.name);
  assert.ok(!cols.includes('active'), 'the column is gone');
  const row = db.prepare("SELECT name, amount FROM bills WHERE name = 'Paused Rent'").get();
  assert.ok(row, 'the bill itself survived');
  assert.equal(row.amount, 1200);
  // And it counts now: the engine gives it its full series.
  const occ = engine.generateOccurrences(
    { name: row.name, amount: row.amount, kind: 'bill', frequency: 'monthly', anchor_date: '2026-01-01', end_date: null },
    '2026-01-01', '2026-03-31'
  );
  assert.deepEqual(occ, ['2026-01-01', '2026-02-01', '2026-03-01']);
});

test('round34: the API drops the flag — a stale active: 0 still counts', async () => {
  const login = await fetch(`${base}/api/auth/mock-login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'r34-noflag@example.com' }),
  });
  assert.equal(login.status, 201);
  const cookie = (login.headers.getSetCookie ? login.headers.getSetCookie() : []).find((c) => c.startsWith('mc_session=')).split(';')[0];
  const { csrfToken } = await login.json();
  const H = { 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrfToken };
  const today = engine.todayISO();

  const settings = await fetch(`${base}/api/settings`, {
    method: 'PUT', headers: H,
    body: JSON.stringify({ manualStartBalance: 1000, manualStartDate: today }),
  });
  assert.equal(settings.status, 200);

  // An old cached shell would still send active: 0 for a paused bill.
  const created = await (await fetch(`${base}/api/bills`, {
    method: 'POST', headers: H,
    body: JSON.stringify({
      name: 'One-off bill', amount: 50, kind: 'bill', frequency: 'once',
      anchor_date: today, active: 0,
    }),
  })).json();
  assert.ok(created.bill, 'the bill is created');
  assert.ok(!('active' in created.bill), 'the response carries no active field');

  const proj = await (await fetch(`${base}/api/projection`, { headers: H })).json();
  const todayRow = proj.rows.find((r) => r.date === today);
  assert.ok(todayRow, 'today is on the road');
  assert.ok(todayRow.due.some((d) => d.name === 'One-off bill'), 'the bill is due today — it counts');
  assert.equal(todayRow.balance, 950, 'and the money moved');
});

test('round34: the export has no On column and no ="Yes" gate', async () => {
  const today = engine.todayISO();
  const buffer = await buildExportWorkbook({
    bills: [{
      id: 1, name: 'Rent', amount: 1200, kind: 'bill', frequency: 'monthly',
      anchor_date: today, end_date: null, category: null,
      active: 0, // a stale row shape: formerly off — it must still count
      payday_timing: 0, pay_self: 0,
    }],
    adhoc: [],
    overrides: [],
    start: { source: 'manual', startingBalance: 2000, startDate: today },
  });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  const bills = wb.getWorksheet('Bills');
  const headers = [];
  bills.getRow(1).eachCell((c) => headers.push(c.value));
  assert.ok(!headers.includes('On'), 'no On column on the Bills tab');
  assert.equal(bills.getCell('I1').value, 'Key', 'the frequency key sits in column I now');
  assert.equal(bills.getCell('I2').value, 'monthly');
  const flow = wb.getWorksheet('Daily Flow');
  const b2 = flow.getCell('B2').value;
  assert.ok(b2 && typeof b2 === 'object', 'money-in is a formula');
  assert.ok(!b2.formula.includes('"Yes"'), 'no on/off gate in the formula');
  assert.ok(b2.formula.includes('Bills!$I$'), 'the formula reads the key from column I');
});

test('round34: no trace of the switch in the shell', async () => {
  const js = await served('/js/app.js');
  assert.ok(!js.includes('Counting this one'), 'label gone');
  assert.ok(!js.includes('ec-onoff'), 'control gone');
  assert.ok(!js.includes('classList.add(\'paused\')'), 'paused look never applied');
  const css = await served('/css/style.css');
  assert.ok(!css.includes('.paused'), 'paused styles gone');
  assert.ok(!css.includes('.ec-onoff'), 'switch styles gone');
  const sw = await served('/sw.js');
  assert.ok(sw.includes("SHELL_VERSION = 'v67'"), 'shell bumped v28 -> v29 (round 34) -> v30 (round 35) -> v31 (round 36) -> v32 (round 37) -> v33 (round 38) -> v34 (round 39) -> v35 (round 40) -> v36 (round 41) -> v37 (round 42) -> v38 (round 43) -> v39 (round 44) -> v40 (round 45) -> v41 (round 46) -> v42 (round 47) -> v43 (round 48) -> v44 (round 49) -> v45 (round 50) -> v46 (round 51) -> v47 (round 53) -> v48 (round 54) -> v49 (round 55) -> v50 (round 56) -> v51 (round 57) -> v52 (round 58) -> v53 (round 59) -> v54 (round 60) -> v55 (round 61) -> v56 (round 62) -> v57 (round 63) -> v58 (round 64) -> v59 (round 65) -> v60 (round 66) -> v61 (round 68) -> v62 (round 68) -> v63 (round 69) -> v64 (round 70) -> v65 (round 71) -> v66 (round 72) -> v67 (round 73)');
});
