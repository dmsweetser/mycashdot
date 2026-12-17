'use strict';

/* Round 24: the Bills & income and One-time entries views are
   always-editable cards. The server surface these tests can hold:
   the served shell carries the card containers (and none of the old
   table bodies), and the served app.js builds cards with inline
   auto-save instead of Edit buttons for these views. The behavior
   itself (typing → debounced save → projection moves) is covered
   by the round-24 browser E2E. */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-r24-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['r24', 'test', 'secret'].join('-');
delete process.env.MOCK_MODE;

const { app } = require('../src/server');

let server;
let base;

before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

test('round24: the shell has card lists, not table bodies, for bills and one-time entries', async () => {
  const res = await fetch(`${base}/app.html`);
  const html = await res.text();
  assert.ok(html.includes('id="billsList"'), 'bills card list container is served');
  assert.ok(html.includes('id="adhocList"'), 'one-time card list container is served');
  assert.ok(!html.includes('id="billsBody"'), 'the old bills table body is gone');
  assert.ok(!html.includes('id="adhocBody"'), 'the old one-time table body is gone');
  assert.ok(!html.includes('id="billCancel"'), 'the form has no edit mode to cancel out of');
});

test('round24: app.js renders editable cards with auto-save, and no Edit buttons in these views', async () => {
  const res = await fetch(`${base}/js/app.js`);
  const js = await res.text();
  assert.ok(js.includes('function buildBillCard'), 'bill cards are built');
  assert.ok(js.includes('function buildAdhocCard'), 'one-time cards are built');
  assert.ok(js.includes('function wireCardAutoSave'), 'cards share the auto-save wiring');
  assert.ok(!js.includes('function fillBillForm'), 'the fill-the-form edit flow is gone');
  assert.ok(!js.includes('function renderBills') || !/edit\.textContent = 'Edit'/.test(js),
    'no Edit button is created for the lists');
});
