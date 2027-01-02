'use strict';

/* Round 37: the two long lists get compressed cards and their own
   scroll region (Daniel: "make the bills view a little more
   compressed vertically, maybe with a scroll / overflow").
   Pins:
     - both list views are bounded flex columns (viewport minus
       the app-bar/main chrome), with the card list as the
       scroller — header chrome stays outside it;
     - overscroll is contained (no chain into a page scroll);
     - the compression is whitespace only: card padding, row
       margins, list gap, in-card label margin — and the global
       input/select sizing is NOT touched (control heights and
       text sizes are not the diet);
     - the shell is at v32 (bumped per the standing rule). */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-round37-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['round37', 'test', 'hash', 'secret'].join('-');
process.env.MOCK_MODE = '1';
process.env.GUEST_RATE_LIMIT_PER_HOUR = '100';

const { app } = require('../src/server');

let server;
let base;
before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function served(p) { return (await fetch(`${base}${p}`)).text(); }

test('round37: both list views are bounded, with the list as the scroller', async () => {
  const css = await served('/css/style.css');
  assert.ok(css.includes('#viewBills, #viewAdhoc {'), 'both list views share the bounded rule');
  assert.ok(css.includes('max-height: calc(100dvh - 168px);'), 'the panel is capped at the viewport minus chrome');
  assert.ok(css.includes('#viewBills .card-list, #viewAdhoc .card-list {'), 'the card lists are the scroll regions');
  assert.ok(css.includes('overflow-y: auto;'), 'the lists scroll vertically');
  assert.ok(css.includes('overscroll-behavior: contain;'), 'scroll chaining is contained');
  assert.ok(css.includes('min-height: 0;'), 'the flex child can actually shrink');
});

test('round37: compression is whitespace only', async () => {
  const css = await served('/css/style.css');
  assert.ok(css.includes('padding: 8px 12px 7px;'), 'card padding tightened');
  assert.ok(!css.includes('padding: 12px 14px 10px;'), 'the old card padding is gone');
  assert.ok(css.includes('.ec-row + .ec-row { margin-top: 6px; }'), 'row spacing tightened');
  assert.ok(css.includes('.card-list { display: flex; flex-direction: column; gap: 8px; }'), 'list gap tightened');
  assert.ok(css.includes('.edit-card label { margin-bottom: 2px; }'), 'in-card labels sit closer');
  // The diet must not reach the controls themselves:
  assert.ok(css.includes('input, select {\n  width: 100%; padding: 9px 10px;'), 'global input/select sizing untouched');
  assert.ok(css.includes('label { display: block; font-size: 0.82rem; color: var(--muted); margin-bottom: 4px; font-weight: 600; }'), 'global label sizing untouched');
});

test('round37: the shell bumped to v32 (pin moved forward by round 38)', async () => {
  const sw = await served('/sw.js');
  assert.ok(sw.includes("const SHELL_VERSION = 'v67';"), 'SHELL_VERSION bumped v31 -> v32 (round 37) -> v33 (round 38) -> v34 (round 39) -> v35 (round 40) -> v36 (round 41) -> v37 (round 42) -> v38 (round 43) -> v39 (round 44) -> v40 (round 45) -> v41 (round 46) -> v42 (round 47) -> v43 (round 48) -> v44 (round 49) -> v45 (round 50) -> v46 (round 51) -> v47 (round 53) -> v48 (round 54) -> v49 (round 55) -> v50 (round 56) -> v51 (round 57) -> v52 (round 58) -> v53 (round 59) -> v54 (round 60) -> v55 (round 61) -> v56 (round 62) -> v57 (round 63) -> v58 (round 64) -> v59 (round 65) -> v60 (round 66) -> v61 (round 68) -> v62 (round 68) -> v63 (round 69) -> v64 (round 70) -> v65 (round 71) -> v66 (round 72) -> v67 (round 73)');
});
