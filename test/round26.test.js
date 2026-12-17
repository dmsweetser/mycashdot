'use strict';

/* Round 26: more air in both dropdowns and days.
   - The road's spacing grows from 40 to 60 stage px per day
     (Daniel: "Increase the distance between days more please").
     The roll stays rolling-without-slipping because it reads the
     same PX_PER_DAY constant — the shell check pins the value so
     a stray edit can't quietly change the road's scale.
   - Selects gain a right margin (Daniel: "Add some margin after
     the dropdown arrow too please") on top of round 25's inner
     padding, so a dropdown never sits flush against what follows. */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-r26-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['r26', 'test', 'secret'].join('-');
process.env.MOCK_MODE = '1';

const { app } = require('../src/server');

let server;
let base;

before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

test('round26: the road runs at 60 px per day, and the roll reads the same constant', async () => {
  const js = await (await fetch(`${base}/js/app.js`)).text();
  // Round 27 took the spacing to 120 at Daniel's ask (he first
  // asked x4, then halved it to x2); the
  // pin moved with it. The roll still reads the same constant.
  assert.ok(js.includes('const PX_PER_DAY = 120;'), 'day spacing is 120 px/day (60 in round 26, doubled in round 27)');
  assert.ok(!js.includes('const PX_PER_DAY = 40;'), 'the old 40 px/day spacing is gone');
  assert.ok(js.includes('(pos - dotRollZero) * PX_PER_DAY * 180'), 'rollFor still derives from PX_PER_DAY');
});

test('round26: selects keep room inside the box and gain room after it', async () => {
  const css = await (await fetch(`${base}/css/style.css`)).text();
  assert.ok(/select \{[^}]*padding-right: (28|38)px/.test(css), 'inner padding kept (28px in round 26; 38px since round 27)');
  assert.ok(/select \{[^}]*margin-right: 10px/.test(css), 'margin after the dropdown box');
});
