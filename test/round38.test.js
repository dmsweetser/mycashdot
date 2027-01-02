'use strict';

/* Round 38: minimal day labels on the road (Daniel: "label the
   days in the timeline somehow / minimalistic, so you know what
   day number at least"). Pins:
     - the labels are canvas-drawn inside drawDotCanvas (they ride
       the world in both axes — no DOM overlay);
     - the text is the day-of-month, with the 1st of a month
       carrying its month ("Jan 1");
     - placement clears the day's below-line marker stack and
       steps aside for the dot itself;
     - the style stays quiet: 11px, muted slate, today's number
       a touch stronger;
     - the shell is at v33 (bumped per the standing rule). */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-round38-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['round38', 'test', 'hash', 'secret'].join('-');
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

test('round38: day numbers are drawn with the road, in the canvas pass', async () => {
  const js = await served('/js/app.js');
  const draw = js.slice(js.indexOf('function drawDotCanvas()'), js.indexOf('/* ------- the paint-drop entrance'));
  assert.ok(draw.includes('Day numbers (round 38'), 'the label pass lives in drawDotCanvas');
  assert.ok(draw.includes('ctx.fillText(label, lx, yy)'), 'labels are canvas text at the day point');
  assert.ok(draw.includes("date.slice(8, 10)"), 'the label reads the day-of-month off the row date');
  assert.ok(draw.includes('dom === 1 ? `${MONTHS[Number(date.slice(5, 7)) - 1]} 1` : String(dom)'), 'the 1st of a month carries its month');
});

test('round38: placement clears the marker stack and the dot', async () => {
  const js = await served('/js/app.js');
  const draw = js.slice(js.indexOf('function drawDotCanvas()'), js.indexOf('/* ------- the paint-drop entrance'));
  assert.ok(draw.includes('11 + (below - 1) * 8 + 15'), 'labels sit under the day\'s bill-marker stack');
  assert.ok(draw.includes('Math.abs(lx - cx) < dotR + 16'), 'labels step aside for the dot itself');
  assert.ok(draw.includes("ctx.font = `${strong ? '600 ' : ''}11px"), 'small type; today\'s number a touch stronger');
  assert.ok(draw.includes("strong ? 'rgba(71, 85, 105, 0.92)' : 'rgba(100, 116, 139, 0.78)'"), 'muted slate, no boxes or badges');
});

test('round38: the shell is at v33', async () => {
  const sw = await served('/sw.js');
  assert.ok(sw.includes("const SHELL_VERSION = 'v67';"), 'SHELL_VERSION bumped v32 -> v33 (round 38) -> v34 (round 39) -> v35 (round 40) -> v36 (round 41) -> v37 (round 42) -> v38 (round 43) -> v39 (round 44) -> v40 (round 45) -> v41 (round 46) -> v42 (round 47) -> v43 (round 48) -> v44 (round 49) -> v45 (round 50) -> v46 (round 51) -> v47 (round 53) -> v48 (round 54) -> v49 (round 55) -> v50 (round 56) -> v51 (round 57) -> v52 (round 58) -> v53 (round 59) -> v54 (round 60) -> v55 (round 61) -> v56 (round 62) -> v57 (round 63) -> v58 (round 64) -> v59 (round 65) -> v60 (round 66) -> v61 (round 68) -> v62 (round 68) -> v63 (round 69) -> v64 (round 70) -> v65 (round 71) -> v66 (round 72) -> v67 (round 73)');
});
