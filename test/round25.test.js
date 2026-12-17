'use strict';

/* Round 25: the windowed road, back-to-Home buttons, dropdown
   breathing room, the Add panels, and zebra cards.
   The windowed projection is tested against the unwindowed one on
   the same account: same balances to the cent on every shipped
   day, `lowAfter` equal to the whole-road scan (including days
   beyond the window's edge), and the summary unchanged. The shell
   checks hold the served HTML/CSS/JS to the new shape. */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-r25-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['r25', 'test', 'secret'].join('-');
process.env.MOCK_MODE = '1';
process.env.GUEST_RATE_LIMIT_PER_HOUR = '100';

const { app } = require('../src/server');
const engine = require('../src/engine');

let server;
let base;
let cookie;

before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
  const res = await fetch(`${base}/api/auth/guest`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(res.status, 201);
  const found = (res.headers.getSetCookie ? res.headers.getSetCookie() : []).find((c) => c.startsWith('mc_session='));
  assert.ok(found, 'guest session cookie');
  cookie = found.split(';')[0];
});
after(() => server.close());

async function projection(qs) {
  const res = await fetch(`${base}/api/projection?${qs}`, { headers: { Cookie: cookie } });
  assert.equal(res.status, 200);
  return res.json();
}

test('round25: the windowed road ships only its slice, with exact balances', async () => {
  const today = engine.todayISO();
  const from = engine.addMonthsClamped(today, -3, Number(today.slice(8, 10)));
  const to = engine.addMonthsClamped(today, 1, Number(today.slice(8, 10)));
  const full = await projection('days=370');
  const win = await projection(`days=370&from=${from}&to=${to}`);

  assert.ok(win.window, 'window echo present');
  assert.equal(win.window.from, win.rows[0].date);
  assert.equal(win.window.to, win.rows[win.rows.length - 1].date);
  assert.ok(win.rows.every((r) => r.date >= from && r.date <= to), 'every shipped row is inside the window');
  assert.ok(win.rows.length < full.rows.length / 2, `window (${win.rows.length}) is much smaller than the full road (${full.rows.length})`);
  assert.equal(win.horizon.startDate, full.rows[0].date, 'horizon starts where the road starts');
  assert.equal(win.horizon.endDate, full.rows[full.rows.length - 1].date, 'horizon ends where the road ends');

  const fullByDate = new Map(full.rows.map((r) => [r.date, r]));
  for (const r of win.rows) {
    assert.equal(r.balance, fullByDate.get(r.date).balance, `balance on ${r.date} matches the full road to the cent`);
  }
  // The summary is the full-range one, identical in both modes.
  assert.deepEqual(win.summary.lowPoint, full.summary.lowPoint);
  assert.equal(win.summary.balanceToday, full.summary.balanceToday);
});

test('round25: lowAfter is the whole-road next low, even past the window edge', async () => {
  const today = engine.todayISO();
  const from = engine.addMonthsClamped(today, -3, Number(today.slice(8, 10)));
  const to = engine.addMonthsClamped(today, 1, Number(today.slice(8, 10)));
  const full = await projection('days=370');
  const win = await projection(`days=370&from=${from}&to=${to}`);
  const fullByDate = new Map(full.rows.map((r) => [r.date, r]));

  const expectedLowAfter = (date) => {
    let best = null;
    for (const r of full.rows) {
      if (r.date <= date) continue;
      if (!best || r.balance < best.amount) best = { amount: r.balance, date: r.date };
    }
    return best;
  };
  // A day inside the window, and the window's very last day — whose
  // next low lives beyond the shipped slice.
  for (const probe of [today, win.rows[win.rows.length - 1].date]) {
    const row = win.rows.find((r) => r.date === probe);
    assert.ok(row, `probe day ${probe} is shipped`);
    assert.deepEqual(row.lowAfter, expectedLowAfter(probe), `lowAfter on ${probe}`);
  }
  // Sanity: the last window day's low really is outside the window
  // for this dataset (otherwise the test proves nothing).
  const last = win.rows[win.rows.length - 1];
  assert.ok(last.lowAfter && last.lowAfter.date > to, 'the next low past the edge is beyond the window');
  assert.ok(fullByDate.has(last.lowAfter.date));
});

test('round25: a narrow window still walks from the true start (balances unchanged)', async () => {
  const today = engine.todayISO();
  const from = engine.addDays(today, -10);
  const to = engine.addDays(today, 10);
  const full = await projection('days=370');
  const win = await projection(`days=370&from=${from}&to=${to}`);
  const fullByDate = new Map(full.rows.map((r) => [r.date, r]));
  assert.ok(win.rows.length <= 21);
  for (const r of win.rows) {
    assert.equal(r.balance, fullByDate.get(r.date).balance, `balance on ${r.date}`);
    assert.ok('lowAfter' in r, 'lowAfter rides along');
  }
});

test('round25: the shell carries back buttons, Add panels, and the windowed client', async () => {
  const html = await (await fetch(`${base}/app.html`)).text();
  const backs = (html.match(/class="btn secondary small back-home"/g) || []).length;
  assert.ok(backs >= 9, `every view and both Add panels carry a ← Home button (found ${backs})`);
  assert.ok(html.includes('id="viewAddBill"'), 'Add-a-bill panel exists');
  assert.ok(html.includes('id="viewAddAdhoc"'), 'Add-a-one-time panel exists');
  assert.ok(html.includes('id="addBillBtn"'), 'the bills list opens the panel');
  assert.ok(html.includes('id="addAdhocBtn"'), 'the one-time list opens the panel');
  const iPanel = html.indexOf('id="viewAddBill"');
  const iForm = html.indexOf('id="billForm"');
  const iBills = html.indexOf('id="viewBills"');
  assert.ok(iPanel > iBills && iForm > iPanel, 'the bill form lives inside the Add panel, not the list');
  const iPanelA = html.indexOf('id="viewAddAdhoc"');
  const iFormA = html.indexOf('id="adhocForm"');
  assert.ok(iFormA > iPanelA, 'the one-time form lives inside its Add panel');

  const js = await (await fetch(`${base}/js/app.js`)).text();
  assert.ok(js.includes('function extendWindow'), 'client grows the window');
  assert.ok(js.includes('&from=${from}&to=${to}'), 'client asks for a window');
  assert.ok(js.includes('lowAfter'), 'client reads the server next-low stamp');
  assert.ok(!js.includes("api('/api/projection?days=370')"), 'the old whole-road fetch is gone');

  const css = await (await fetch(`${base}/css/style.css`)).text();
  assert.ok(/select \{[^}]*padding-right: (28|38)px/.test(css), 'dropdowns keep their words clear of the arrow (28px in round 25; 38px since round 27 drew the arrow itself)');
  assert.ok(css.includes('.card-list .edit-card:nth-child(even)'), 'zebra shading on the cards');
});
