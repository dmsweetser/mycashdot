'use strict';

/* Round 60 (Daniel, Dec 22, 2026) — four asks:
     1. The Android splash showed a TEAL field around the dot.
        No teal exists anywhere in the shell or its history;
        the one real defect was the icon's field color: the
        icons sat the dot on #eaf2fd while the app opens on
        #f6f8fb, so the splash showed a visibly bluer box
        around the dot. The icon field is now EXACTLY the app
        background, so the splash, the icon, and the app's
        first screen are one seamless color. (A phone whose
        install predates the fix can keep its install-time
        splash snapshot until the browser refreshes it or the
        app is reinstalled — that part is the phone's, not the
        server's; these pins guard the server's side.)
     2. The verse growth is more aggressive: full effect
        (+22%, weight 700) at 50 days ahead instead of +11%
        at 80 — pinned in round29's test, updated there.
     3. A maintainer's guide lives in the repo
        (docs/OPERATIONS.md, linked from the README) with NO
        sensitive details — the no-IP / no-personal-email
        pins below stand guard over that condition.
     4. A comment pass over the critical functions (comments
        only; the rest of the suite is the proof). */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-round60-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['round60', 'test', 'secret'].join('-');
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
const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

test('round60: the shell bumped to v54', async () => {
  const sw = await served('/sw.js');
  assert.ok(sw.includes("const SHELL_VERSION = 'v67';"),
    'SHELL_VERSION bumped v53 -> v54 (round 60) -> v55 (round 61) -> v56 (round 62) -> v57 (round 63) -> v58 (round 64) -> v59 (round 65) -> v60 (round 66) -> v61 (round 68) -> v62 (round 68) -> v63 (round 69) -> v64 (round 70) -> v65 (round 71) -> v66 (round 72) -> v67 (round 73)');
});

test('round60: the icon field is exactly the app background', () => {
  const svg = read('public/icons/icon.svg');
  assert.ok(svg.includes('fill="#f6f8fb"'),
    'the icon field fill is the app background #f6f8fb — no visible box around the dot');
  assert.ok(!svg.includes('#eaf2fd'),
    'the old, bluer field color is gone from the icon source');
});

test('round60: the manifest colors are the app background', async () => {
  const manifest = JSON.parse(await served('/manifest.webmanifest'));
  assert.equal(manifest.background_color, '#f6f8fb', 'splash background = app background');
  assert.equal(manifest.theme_color, '#f6f8fb', 'theme color = app background');
});

test('round60: the operations guide exists, is linked, and carries nothing sensitive', () => {
  const ops = read('docs/OPERATIONS.md');
  const readme = read('README.md');
  assert.ok(readme.includes('docs/OPERATIONS.md'), 'the README links the maintainer guide');
  assert.ok(!/\b(\d{1,3}\.){3}\d{1,3}\b/.test(ops),
    'no IP addresses in the operations guide');
  assert.ok(!/[A-Za-z0-9._%+-]+@(gmail|yahoo|outlook|hotmail)\./i.test(ops),
    'no personal email addresses in the operations guide');
  assert.ok(!/(sk-[A-Za-z0-9]|re_[A-Za-z0-9]{8}|whsec_|BEGIN [A-Z ]*PRIVATE KEY)/.test(ops),
    'no key-shaped strings in the operations guide');
});
