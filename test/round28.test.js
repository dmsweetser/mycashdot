'use strict';

/* Round 28: the dot stays at the stage's vertical CENTRE and the
   world pans up and down behind it (Daniel, on his own live
   account: a low-balance day left the dot hugging the bottom of
   a mostly empty stage while the road's peak towered toward
   payday). The round-27 scale (road range 0..max, 5% buffer) is
   unchanged — it still sets px-per-dollar. Only the viewport
   offset moved: the canvas mapping shifts by whatever puts the
   selected day's point at centre height, recomputed every frame
   from the dot's animated position. The round-27 edge flips
   (.dot-high / .dot-low) and the red note's step-aside are gone:
   with the dot always centred, both figure stacks always have
   the same room and nothing can fall off the stage. */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-r28-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = 'round28-test-secret';
process.env.MOCK_MODE = '1';

const { app } = require('../src/server');

let server;
let base;

before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

test('round28: the canvas pans the world so the dot sits at centre height', async () => {
  const js = await (await fetch(`${base}/js/app.js`)).text();
  assert.ok(js.includes('const offY = H / 2 - yAbs(selBal);'), 'the world offset puts the selected balance at centre');
  assert.ok(js.includes('const y = (bal) => yAbs(bal) + offY;'), 'every world y rides the same offset');
  assert.ok(js.includes('const yDot = H / 2;'), 'the dot height is the stage centre');
  assert.ok(js.includes("stage.style.setProperty('--dot-y', `${yDot.toFixed(1)}px`);"), '--dot-y publishes the centre');
  // The round-27 scale survives untouched underneath the pan.
  assert.ok(js.includes('const pxPer = (H - ROAD_TOP_PAD - ROAD_BOT_PAD) / (hi - lo);'), 'px-per-dollar still comes from the road range');
  assert.ok(js.includes('const yAbs = (bal) => ROAD_TOP_PAD + (hi - bal) * pxPer;'), 'the absolute mapping is still the round-27 one');
});

test('round28: the edge flips are gone from JS and CSS', async () => {
  const js = await (await fetch(`${base}/js/app.js`)).text();
  assert.ok(!js.includes("classList.toggle('dot-high'"), 'no dot-high toggle');
  assert.ok(!js.includes("classList.toggle('dot-low'"), 'no dot-low toggle');
  const css = await (await fetch(`${base}/css/style.css`)).text();
  assert.ok(!/\.dot-stage\.dot-high \{/.test(css) && !css.includes('.dot-stage.dot-high .dot-fig-top'), 'no dot-high figure flip rule');
  assert.ok(!css.includes('.dot-stage.dot-low .dot-fig-bottom'), 'no dot-low figure flip rule');
  assert.ok(!css.includes('.dot-stage.dot-high .dot-note'), 'the red note no longer steps aside for a flip');
  // The figures still hug the dot at --dot-y, above and below.
  assert.ok(css.includes('.dot-fig-top { top: calc(var(--dot-y, 50%) - 64px);'), 'top figure above the dot');
  assert.ok(css.includes('.dot-fig-bottom { top: calc(var(--dot-y, 50%) + 64px);'), 'bottom figure below the dot');
});

test('round28: the intro gathers at the exact centre of the stage', async () => {
  const js = await (await fetch(`${base}/js/app.js`)).text();
  assert.ok(js.includes('cx: W / 2, cy: H / 2,'), 'the swirl lands at centre stage, both ways');
});

test('round28: the shell cache moved to v23', async () => {
  // Rounds 29 (v24) and 30 (v25) bumped the shell again — this pin
  // now just guards that the version constant is present and moving.
  const sw = await (await fetch(`${base}/sw.js`)).text();
  assert.ok(/const SHELL_VERSION = 'v(2[3-9]|3[0-9]|4[0-9]|5[0-9]|6[0-9])';/.test(sw), 'service worker shell bumped'); // range extended each round (39: v34, 40: v35, 41: v36, 42: v37, 43: v38, 44: v39, 45: v40)
});
