'use strict';

/* GoatCounter wiring, server side: /api/config carries the site code
   only when GOATCOUNTER_CODE is set (and slug-shaped), and the
   Content-Security-Policy lets the count script and its beacon
   through. With no code the feature is fully inert. The env var is
   read live (src/analytics.js), so both states are exercised here. */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-gc-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['gc', 'test', 'secret'].join('-');
delete process.env.MOCK_MODE;
delete process.env.GOATCOUNTER_CODE;

const { app } = require('../src/server');
const { goatcounterCode } = require('../src/analytics');

let server;
let base;

before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

test('analytics: no code configured — config reports null and stays inert', async () => {
  assert.equal(goatcounterCode(), '');
  const res = await fetch(`${base}/api/config`);
  const cfg = await res.json();
  assert.equal(cfg.goatcounterCode, null);
});

test('analytics: a configured code is reported; junk is treated as unset', async () => {
  process.env.GOATCOUNTER_CODE = 'mycashdot';
  try {
    assert.equal(goatcounterCode(), 'mycashdot');
    const res = await fetch(`${base}/api/config`);
    const cfg = await res.json();
    assert.equal(cfg.goatcounterCode, 'mycashdot');
  } finally {
    delete process.env.GOATCOUNTER_CODE;
  }
  process.env.GOATCOUNTER_CODE = 'not a slug!"><script>';
  try {
    assert.equal(goatcounterCode(), '', 'a code that would break the URL or the page is refused');
  } finally {
    delete process.env.GOATCOUNTER_CODE;
  }
});

test('analytics: CSP allows the count script and its beacon', async () => {
  const res = await fetch(`${base}/app.html`);
  const csp = res.headers.get('content-security-policy') || '';
  assert.match(csp, /script-src[^;]*https:\/\/gc\.zgo\.at/, 'count.js may load');
  assert.match(csp, /connect-src[^;]*https:\/\/\*\.goatcounter\.com/, 'the beacon may be sent');
});
