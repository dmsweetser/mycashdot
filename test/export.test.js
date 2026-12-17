'use strict';

/* One-click Excel export: the workbook exists, is shaped like Our
   Budget (Summary / Bills / One-time entries / Daily Flow), its
   Daily Flow money cells are formulas (not typed values), and the
   sharing rules hold — owner and edit buddies may download, read
   buddies and guests are refused. (That the formulas CALCULATE
   correctly is verified against LibreOffice in the round-16 E2E;
   here we pin the file's structure and the authorization.) */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-export-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['export', 'test', 'secret'].join('-');
process.env.GUEST_RATE_LIMIT_PER_HOUR = '100';
delete process.env.MOCK_MODE;

const ExcelJS = require('exceljs');
const { app } = require('../src/server');
const mailer = require('../src/mailer');

let server;
let base;

before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function req(method, p, { body, cookie, csrf, household } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (cookie) headers.Cookie = cookie;
  if (csrf) headers['X-CSRF-Token'] = csrf;
  if (household) headers['X-Household'] = String(household);
  const res = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json, headers: res.headers };
}

async function signIn(email) {
  let captured = null;
  mailer.setTransport(async (message) => { captured = message; return { delivered: true }; });
  try {
    await req('POST', '/api/auth/request-code', { body: { email } });
    const r = await req('POST', '/api/auth/verify-code', { body: { email, code: captured.code } });
    const cookie = r.headers.getSetCookie().find((c) => c.startsWith('mc_session=')).split(';')[0];
    return { cookie, csrf: r.json.csrfToken };
  } finally {
    mailer.setTransport(null);
  }
}

const iso = (d) => d.toISOString().slice(0, 10);
const plusDays = (n) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return iso(d); };

async function download(cookie, household) {
  const headers = { Cookie: cookie };
  if (household) headers['X-Household'] = String(household);
  const res = await fetch(`${base}/api/export.xlsx`, { headers });
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, headers: res.headers, buf };
}

test('api: export downloads a working-sheet workbook for the owner', async () => {
  const a = await signIn('exporter@example.com');
  await req('PUT', '/api/settings', { cookie: a.cookie, csrf: a.csrf, body: { manualStartBalance: 1000, manualStartDate: plusDays(-10) } });
  await req('POST', '/api/bills', {
    cookie: a.cookie, csrf: a.csrf,
    body: { name: 'Paycheck', amount: 1850, kind: 'income', frequency: 'biweekly', anchor_date: plusDays(-6) },
  });
  const rent = await req('POST', '/api/bills', {
    cookie: a.cookie, csrf: a.csrf,
    body: { name: 'Rent', amount: 1450, kind: 'bill', frequency: 'monthly', anchor_date: plusDays(-2) },
  });
  await req('POST', '/api/adhoc', {
    cookie: a.cookie, csrf: a.csrf,
    body: { date: plusDays(1), description: 'Concert tickets', amount: -85 },
  });
  // A just-this-once change, so the changes tab and its adjustment exist.
  const engine = require('../src/engine');
  const nextRent = engine.generateOccurrences(rent.json.bill, plusDays(1), plusDays(60))[0];
  assert.ok(nextRent, 'rent occurs again within 60 days');
  const ovr = await req('PUT', `/api/bills/${rent.json.bill.id}/override`, {
    cookie: a.cookie, csrf: a.csrf, body: { date: nextRent, amount: 1500 },
  });
  assert.equal(ovr.status, 200);

  const dl = await download(a.cookie);
  assert.equal(dl.status, 200);
  assert.match(dl.headers.get('content-type'), /spreadsheetml/);
  assert.ok(dl.buf.length > 5000, 'a real workbook, not an error page');

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(dl.buf);
  assert.deepEqual(wb.worksheets.map((w) => w.name), ['Summary', 'Bills', 'One-time entries', 'One-time changes', 'Daily Flow']);

  const bills = wb.getWorksheet('Bills');
  assert.equal(bills.getCell('B2').value, 'Paycheck');
  assert.equal(bills.getCell('C2').value, 'In');
  assert.equal(bills.getCell('I2').value, 'biweekly');
  assert.equal(bills.getCell('B3').value, 'Rent');

  const changes = wb.getWorksheet('One-time changes');
  assert.equal(changes.getCell('B2').value, 'Rent');
  assert.equal(changes.getCell('D2').value, 1500);
  assert.match(String(changes.getCell('F2').value && changes.getCell('F2').value.formula), /INDEX\(Bills!/);

  const flow = wb.getWorksheet('Daily Flow');
  const b2 = flow.getCell('B2').value;
  const e2 = flow.getCell('E2').value;
  assert.ok(b2 && typeof b2 === 'object' && b2.formula.includes('SUMPRODUCT'), 'money-in is a formula');
  assert.ok(e2 && typeof e2 === 'object' && e2.formula.includes('Summary!'), 'balance runs from the Summary');
  const dCell = flow.getCell('D2').value;
  assert.ok(dCell && typeof dCell === 'object' && dCell.formula.includes('SUMIF'), 'one-time column is a SUMIF');
  // Window: from the account's start (10 days back — younger than
  // the two-year cap, so the sheet starts where the money does)
  // through two years ahead: 741 day rows + the header.
  assert.equal(flow.rowCount, 742);
});

test('api: export refuses read buddies and guests, allows edit buddies', async () => {
  const owner = await signIn('shareowner@example.com');
  const meRes = await req('GET', '/api/me', { cookie: owner.cookie });
  const ownerId = meRes.json.user.id;
  await req('POST', '/api/buddies', { cookie: owner.cookie, csrf: owner.csrf, body: { email: 'looker@example.com', role: 'read' } });
  await req('POST', '/api/buddies', { cookie: owner.cookie, csrf: owner.csrf, body: { email: 'helper@example.com', role: 'edit' } });

  const looker = await signIn('looker@example.com');
  const readDl = await download(looker.cookie, ownerId);
  assert.equal(readDl.status, 403, 'a read buddy may look, not download');

  const helper = await signIn('helper@example.com');
  const editDl = await download(helper.cookie, ownerId);
  assert.equal(editDl.status, 200, 'an edit buddy may download');

  const g = await fetch(`${base}/api/auth/guest`, { method: 'POST' });
  const gCookie = g.headers.getSetCookie().find((c) => c.startsWith('mc_session=')).split(';')[0];
  const guestDl = await download(gCookie);
  assert.equal(guestDl.status, 403, 'the demo may not download');
});
