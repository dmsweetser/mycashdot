'use strict';

/* Round 39 — push alerts follow the badge (Daniel, Dec 17, 2026:
   "I still see pop-up notifications in the pwa on mobile for
   things that are due tomorrow. Seems like that hasn't cleaned
   up"). Round 36 narrowed the in-app "!" badge to due-today;
   round 39 removes the round-23 advance 'window' push ("Coming
   up: you pay …") entirely, so a phone pop-up fires ONCE, on the
   due day, if the bill is still unpaid — the same rule as the
   badge. No advance sends, no overdue repeats. The daily
   low-cash reminder (round 33) is a different feature and must
   keep working untouched; the last test pins that. Mock mode:
   sends land in the mock outbox, which is what these tests read. */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const webpush = require('web-push');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mycashdot-r39-'));
process.env.DATA_DIR = tmp;
process.env.MOCK_MODE = '1';
process.env.GUEST_RATE_LIMIT_PER_HOUR = '1000';
const KEYS = webpush.generateVAPIDKeys();
process.env.VAPID_PUBLIC_KEY = KEYS.publicKey;
process.env.VAPID_PRIVATE_KEY = KEYS.privateKey;
delete process.env.EDITION;

const { app } = require('../src/server');
const { getDb } = require('../src/db');
const push = require('../src/push');
const engine = require('../src/engine');

let base;
let server;

before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { if (server) server.close(); });

async function req(method, p, { cookie, csrf, body } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (cookie) headers.Cookie = cookie;
  if (csrf) headers['X-CSRF-Token'] = csrf;
  const res = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const json = await res.json().catch(() => null);
  return { status: res.status, json, headers: res.headers };
}

async function signIn(email) {
  const login = await req('POST', '/api/auth/mock-login', { body: { email } });
  assert.ok(login.status === 200 || login.status === 201, `mock-login: ${login.status}`);
  const cookie = login.headers.getSetCookie().find((c) => c.startsWith('mc_session=')).split(';')[0];
  return { cookie, csrf: login.json.csrfToken, email };
}

const plusDays = (n) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

async function addSelfPaid(sess, name, amount, anchor) {
  const res = await req('POST', '/api/bills', {
    cookie: sess.cookie, csrf: sess.csrf,
    body: { name, amount, kind: 'bill', frequency: 'once', anchor_date: anchor, pay_self: true },
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json.bill;
}

function outboxFor(email) {
  return getDb().prepare('SELECT * FROM mock_outbox WHERE email = ? ORDER BY id').all(email);
}

test('a bill entering the 7-day window sends NOTHING in advance', async () => {
  const today = engine.todayISO();
  const a = await signIn('round39-window@example.com');
  await addSelfPaid(a, 'Due Tomorrow', 60, plusDays(1));
  await addSelfPaid(a, 'Due In Six', 70, plusDays(6));
  const r = await push.runPushAlertCheck({ today });
  assert.equal(r.sent, 0, 'no advance sends at all');
  assert.equal(outboxFor(a.email).length, 0, 'the outbox stays empty');
  const kinds = getDb().prepare('SELECT DISTINCT kind FROM push_sends').all().map((x) => x.kind);
  assert.ok(!kinds.includes('window'), "no 'window' sends are recorded anymore");
});

test('the due day still sends exactly once', async () => {
  const today = engine.todayISO();
  const a = await signIn('round39-due@example.com');
  await addSelfPaid(a, 'Water Bill', 42, today);
  const first = await push.runPushAlertCheck({ today });
  assert.equal(first.sent, 1);
  assert.ok(outboxFor(a.email).some((r) => r.code.includes('Today: you pay Water Bill — $42')));
  const again = await push.runPushAlertCheck({ today });
  assert.equal(again.sent, 0, 'dedupe: a second pass the same day sends nothing');
  // A pass the day after: this bill is now overdue and must NOT
  // repeat. (The pass is global — other owners' bills coming due
  // that day are their own business; what we pin is this user's
  // outbox staying at the one due-day alert.)
  await push.runPushAlertCheck({ today: plusDays(1) });
  const mine = outboxFor(a.email).filter((r) => r.code.includes('Water Bill'));
  assert.equal(mine.length, 1, 'overdue stays quiet: still exactly one alert');
});

test('marked paid before the due day: nothing is ever sent', async () => {
  const today = engine.todayISO();
  const a = await signIn('round39-paid@example.com');
  const bill = await addSelfPaid(a, 'Electric', 132, plusDays(2));
  await push.runPushAlertCheck({ today });
  await req('PUT', `/api/bills/${bill.id}/paid`, { cookie: a.cookie, csrf: a.csrf, body: { date: plusDays(2) } });
  const onDay = await push.runPushAlertCheck({ today: plusDays(2) });
  assert.equal(onDay.sent, 0);
  assert.equal(outboxFor(a.email).length, 0, 'no advance send, no due-day send');
});

test('the daily low-cash reminder is a different feature — untouched', async () => {
  const today = engine.todayISO();
  const a = await signIn('round39-lowcash@example.com');
  await req('PUT', '/api/settings', { cookie: a.cookie, csrf: a.csrf, body: { manualStartBalance: 53.18, manualStartDate: today } });
  // The check is global (every owner, every pass) — what we pin
  // is THIS user: the reminder arrives, with its own wording.
  await push.runLowCashCheck({ today });
  const mine = outboxFor(a.email).filter((x) => x.code.includes('Low cash:'));
  assert.equal(mine.length, 1, 'the low-cash reminder still fires');
  await push.runLowCashCheck({ today });
  const after = outboxFor(a.email).filter((x) => x.code.includes('Low cash:'));
  assert.equal(after.length, 1, 'still deduped to once a day');
  const me = getDb().prepare('SELECT id FROM users WHERE email = ?').get(a.email);
  assert.equal(getDb().prepare('SELECT COUNT(*) AS n FROM low_alert_sends WHERE user_id = ?').get(me.id).n, 1);
});

/* ------------------------- Part C: no-transform -------------------------
   The HTML documents, the manifest, and the worker script carry
   Cache-Control: no-transform (the RFC 9111 opt-out for transforming
   intermediaries — Daniel's Edge "show original content" layer),
   each keeping its own caching directives alongside it. The heavy
   static assets deliberately do NOT: Caddy honors the directive by
   refusing to compress, and their compression is load-bearing. */

async function rawHeaders(p) {
  const res = await fetch(base + p);
  return res.headers.get('cache-control') || '';
}

test('no-transform rides on the documents — and NOT on the heavy assets (Part C)', async () => {
  const shell = await rawHeaders('/app');
  assert.ok(shell.includes('no-transform'), `/app: ${shell}`);
  const sw = await rawHeaders('/sw.js');
  assert.ok(sw.includes('no-cache'), `the worker still refuses HTTP caching: ${sw}`);
  assert.ok(sw.includes('no-transform'), `/sw.js: ${sw}`);
  const manifest = await rawHeaders('/manifest.webmanifest');
  assert.ok(manifest.includes('no-transform'), `/manifest.webmanifest: ${manifest}`);
  /* The heavy assets must NOT carry it: Caddy honors no-transform
     by refusing to compress the response, and the voice stack's
     compression is proven and load-bearing (the runtime wasm is
     ~22MB raw, ~5.4MB gzipped). The document-level opt-out is
     the control point. */
  const js = await rawHeaders('/js/app.js');
  assert.ok(!js.includes('no-transform'), `/js/app.js must stay compressible: ${js}`);
  assert.ok(js.includes('max-age=0'), `the static mount's own directive is intact: ${js}`);
  const model = await rawHeaders('/models/moonshine-tiny-ONNX/onnx/encoder_model_quantized.onnx');
  assert.ok(!model.includes('no-transform'), `model file must stay compressible: ${model}`);
});

test('round 39 pins: shell (v34 at round 39; pin moved forward each round since), and the mobile-pass rules are in the CSS', async () => {
  const fs2 = require('node:fs');
  const path2 = require('node:path');
  const sw = fs2.readFileSync(path2.join(__dirname, '..', 'public', 'sw.js'), 'utf8');
  assert.ok(sw.includes("const SHELL_VERSION = 'v67';"), 'shell bumped v33 -> v34 (round 39) -> v35 (round 40) -> v36 (round 41) -> v37 (round 42) -> v38 (round 43) -> v39 (round 44) -> v40 (round 45) -> v41 (round 46) -> v42 (round 47) -> v43 (round 48) -> v44 (round 49) -> v45 (round 50) -> v46 (round 51) -> v47 (round 53) -> v48 (round 54) -> v49 (round 55) -> v50 (round 56) -> v51 (round 57) -> v52 (round 58) -> v53 (round 59) -> v54 (round 60) -> v55 (round 61) -> v56 (round 62) -> v57 (round 63) -> v58 (round 64) -> v59 (round 65) -> v60 (round 66) -> v61 (round 68) -> v62 (round 68) -> v63 (round 69) -> v64 (round 70) -> v65 (round 71) -> v66 (round 72) -> v67 (round 73)');
  const css = fs2.readFileSync(path2.join(__dirname, '..', 'public', 'css', 'style.css'), 'utf8');
  assert.ok(css.includes('body:not(.home-view) header.appbar'), 'A2: the reading-view header carries a backdrop');
  assert.ok(css.includes('.dot-stage.has-pay-prompt .dot-date'), 'A3: the date steps aside while the pay prompt is up (phone)');
  assert.ok(css.includes('.dot-stage.hint-live:has(.dot-note:not(.hidden)) .dot-hint'), 'A4: the hint moves when it and the red note are both live');
  assert.ok(css.includes('#buddyForm > div:first-child'), 'A5: the buddy email gets its own row on a phone');
  assert.ok(css.includes('calc(100dvh - var(--appbar-h, 56px) - 34px)'), 'A1: the list views cap is sized for a phone (round 63 replaced the guessed 124px constant with a cap derived from the measured app-bar height — the A1 intent, a phone-sized cap, is unchanged)');
});
