'use strict';

/* Round 27: Daniel's six live-use fixes.
   - The graph's vertical bounds are the road's own: 0 at the
     bottom, the highest balance at the top (dotScale reads the
     whole loaded road, and the canvas maps absolutely, publishing
     the dot's height as --dot-y).
   - The "!" badge is a button that guides: it opens the panel on
     Needs paying, where the next step is written out.
   - Day spacing: 60 -> 120 px/day (Daniel first asked x4,
     then halved the jump to x2).
   - The cash label names the day you're on: "Current cash" today,
     "Available Cash" on a future day, "Cash that day" in the past.
   - Coming up follows the dot into the future, title and all.
   - Dropdowns draw their own arrow, inset from the border. */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-r27-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = 'round27-test-secret';
process.env.MOCK_MODE = '1';

const { app } = require('../src/server');

let server;
let base;

before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

test('round27: days run at 120 px per day', async () => {
  const js = await (await fetch(`${base}/js/app.js`)).text();
  assert.ok(js.includes('const PX_PER_DAY = 120;'), 'day spacing doubled to 120 px/day');
  assert.ok(!js.includes('const PX_PER_DAY = 60;'), 'the round-26 spacing is gone');
});

test('round27: the graph is bounded by 0 and the road max, and the dot rides at --dot-y', async () => {
  const js = await (await fetch(`${base}/js/app.js`)).text();
  assert.ok(js.includes("stage.style.setProperty('--dot-y'"), 'canvas publishes the dot height');
  assert.ok(js.includes('const pad = (hi - lo) * 0.05;'), 'a 5% buffer pads both ends of the scale (not flush)');
  assert.ok(js.includes('return { lo: lo - pad, hi: hi + pad,'), 'the padded bounds are what get used');
  const css = await (await fetch(`${base}/css/style.css`)).text();
  assert.ok(css.includes('top: var(--dot-y, 50%)'), 'the dot anchors to --dot-y');
  // Round 28 superseded the ride-and-flip arrangement this test
  // originally pinned: the dot is pinned to centre now, so the
  // .dot-high / .dot-low figure flips are gone (round28.test.js
  // pins the new model).
});

test('round27: the "!" badge is a button that guides to Needs paying', async () => {
  const html = await (await fetch(`${base}/app`)).text();
  assert.ok(/<button[^>]*id="dotWowBadge"/.test(html), 'the badge is a real button');
  assert.ok(html.includes('id="dpNeedsHint"'), 'the next step is written in the Needs paying list');
  assert.ok(html.includes('Mark as paid'), 'the hint names the action');
  const js = await (await fetch(`${base}/js/app.js`)).text();
  assert.ok(js.includes('function guideToNeedsPaying('), 'the guidance handler exists');
  assert.ok(js.includes("$('dotWowBadge').addEventListener('click', guideToNeedsPaying)"), 'the badge tap guides');
});

test('round27: the cash label names the day, and Coming up follows the dot', async () => {
  const html = await (await fetch(`${base}/app`)).text();
  assert.ok(html.includes('id="figCurrentLabel"'), 'the cash label is addressable');
  assert.ok(html.includes('id="dpComingTitle"'), 'the Coming up title is addressable');
  const js = await (await fetch(`${base}/js/app.js`)).text();
  assert.ok(js.includes("'Available Cash'"), 'future days read Available Cash');
  assert.ok(js.includes("'Cash that day'"), 'past days get their own words');
  // Round 54 superseded the two Coming up pins below: the
  // standing day moved into its own "On this day" section, so
  // Coming up now starts strictly AFTER the standing day and
  // titles itself "Coming up after <day>" (round54.test.js
  // pins the new arrangement in full).
  assert.ok(js.includes('`Coming up after ${shortDay(projRows[dotIdx].date)}`'), 'Coming up titles itself from the standing day');
  assert.ok(js.includes('const from = dotIdx + 1;'), 'Coming up starts after the day you stand on');
});

test('round27: dropdowns draw their own arrow, inset from the border', async () => {
  const css = await (await fetch(`${base}/css/style.css`)).text();
  assert.ok(/select \{[^}]*appearance: none/.test(css), 'the native arrow is replaced');
  assert.ok(/select \{[^}]*background-position: right 12px center/.test(css), 'the drawn arrow sits 12px inside the border');
  assert.ok(/select \{[^}]*padding-right: 38px/.test(css), 'text keeps 38px of room');
  assert.ok(/select \{[^}]*margin-right: 10px/.test(css), 'round-26 room after the box kept');
});

test('round27: the shell cache moved (v20 fixes, v21 favicon, v22 refinements)', async () => {
  const sw = await (await fetch(`${base}/sw.js`)).text();
  assert.ok(/const SHELL_VERSION = 'v(2[2-9]|3[0-9]|4[0-9]|5[0-9]|6[0-9])';/.test(sw), 'service worker shell bumped past v22');
});

test('round27: the tab icon wears the user\'s glasses', async () => {
  // One pre-drawn favicon per glasses style, each carrying its
  // style's colour, on the bold favicon face.
  const marks = {
    round: '#3d4657', square: '#3d4657', sun: '#2e3644',
    star: '#f6b73c', heart: '#f28bb4', aviator: '#3d4657', readers: '#3d4657',
  };
  for (const [style, mark] of Object.entries(marks)) {
    const res = await fetch(`${base}/favicon-glasses-${style}.svg`);
    assert.equal(res.status, 200, `${style} favicon is served`);
    const svg = await res.text();
    assert.ok(svg.includes(mark), `${style} favicon carries its style colour`);
    assert.ok(svg.includes('viewBox="0 0 100 100"'), `${style} favicon is the tab art`);
  }
  const html = await (await fetch(`${base}/app`)).text();
  assert.ok(html.includes('id="faviconSvg"'), 'the SVG icon link is addressable');
  const js = await (await fetch(`${base}/js/app.js`)).text();
  assert.ok(js.includes('function setFaviconForGlasses('), 'the swap function exists');
  assert.ok(js.includes('favicon-glasses-${glassesStyle}.svg'), 'the swap builds the per-style URL');
  const apply = js.slice(js.indexOf('function applyGlasses()'), js.indexOf('const FAVICON_GLASSES'));
  assert.ok(apply.includes('setFaviconForGlasses()'), 'applyGlasses swaps the tab icon too');
});
