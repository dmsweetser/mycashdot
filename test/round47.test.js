'use strict';

/* Round 47: clicking the timeline no longer moves the dot
   (Daniel, Dec 18, 2026: "make it so clicking on the timeline
   doesn't move, but only intuitively swiping / dragging does").
   Round 15's click-to-move — a still press on the stage glided
   the dot to the day under the click — is revoked. Pins:
     - the stage drag's release handler has no click branch: no
       click-offset target is computed, and a still press settles
       on the day the dot never left;
     - the drag itself is untouched: past the slop threshold the
       press pans at PX_PER_DAY and the release settles on the
       nearest reached day;
     - presses on panel cards and controls still never start a
       pan (their own jobs are preserved);
     - the dot's own gestures are untouched: dragging the dot
       still pans the world, and a touch tap on the dot still
       toggles the panel;
     - arrow keys still move the dot (deliberate input, kept —
       Daniel only revoked the click);
     - the drag hint copy stays truthful: it teaches dragging
       and nowhere promises click-to-move;
     - the shell is at v47 (bumped per the standing rule).
   The behavioural cases (desktop click no-move, phone tap
   no-move, drag moves and settles, dot tap opens the panel,
   arrow key moves) are pinned in
   ~/workspace/mycash-e2e/round47-e2e.js. */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-round47-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['round47', 'test', 'secret'].join('-');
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

function block(js, from, to) {
  const a = js.indexOf(from);
  assert.ok(a >= 0, `${from} exists`);
  const b = js.indexOf(to, a);
  assert.ok(b > a, `${to} follows ${from}`);
  return js.slice(a, b);
}

test('round47: the stage release has no click branch', async () => {
  const js = await served('/js/app.js');
  const stage = block(js, 'function initDotDrag(', '/* ------------------------------- bills');
  assert.ok(!stage.includes('clickable'), 'the click flag is gone from the stage drag');
  assert.ok(!stage.includes('rect.width / 2'), 'no click-offset target is computed from the stage center');
  assert.ok(!stage.includes('glide there'), 'the click glide call is gone');
  assert.ok(stage.includes('dotGo(Math.round(dotPos))'), 'the release settles on the standing day');
});

test('round47: the drag itself is untouched', async () => {
  const js = await served('/js/app.js');
  const stage = block(js, 'function initDotDrag(', '/* ------------------------------- bills');
  assert.ok(stage.includes('drag.panning = true'), 'past the slop the press still becomes a pan');
  assert.ok(stage.includes('drag.pos - main / PX_PER_DAY'), 'the pan still tracks at PX_PER_DAY');
  assert.ok(stage.includes('armSettleTimer()'), 'the deferred recompute still arms while panning');
});

test('round47: panel cards and controls still never start a pan', async () => {
  const js = await served('/js/app.js');
  const stage = block(js, 'function initDotDrag(', '/* ------------------------------- bills');
  assert.ok(stage.includes("e.target.closest('.dot-panel-card')"), 'panel taps stay taps');
  assert.ok(stage.includes("e.target.closest('button, a, input, select, textarea')"), 'control presses stay the control\'s business');
});

test('round47: the dot\'s own gestures are untouched', async () => {
  const js = await served('/js/app.js');
  const dot = block(js, 'function initDotGestures(', 'function initDotDrag(');
  assert.ok(dot.includes('g.startPos + rawDx / PX_PER_DAY'), 'dragging the dot still pans the world 1:1');
  assert.ok(dot.includes('tapMs < 500'), 'a touch tap on the dot still toggles the panel');
  assert.ok(dot.includes('openDotPanel()'), 'the tap still opens the panel');
});

test('round47: arrow keys still move the dot', async () => {
  const js = await served('/js/app.js');
  assert.ok(js.includes("e.key === 'ArrowLeft' || e.key === 'ArrowRight'"), 'the arrow-key handler survives');
});

test('round47: the drag hint teaches dragging, never clicking', async () => {
  const html = await served('/app');
  const hint = html.match(/id="dotHint"[^>]*>([^<]*)</);
  assert.ok(hint, 'the drag hint exists');
  assert.ok(/drag/i.test(hint[1]), 'the hint teaches the drag');
  assert.ok(!/click/i.test(hint[1]), 'the hint never promises click-to-move');
  const js = await served('/js/app.js');
  assert.ok(!js.includes('click on the stage sends'), 'the old click-to-move description is gone from the code');
});

test('round47: the shell bumped to v47', async () => {
  const sw = await served('/sw.js');
  assert.ok(sw.includes("const SHELL_VERSION = 'v67';"), 'SHELL_VERSION bumped v41 -> v42 (round 47) -> v43 (round 48) -> v44 (round 49) -> v45 (round 50) -> v46 (round 51) -> v47 (round 53) -> v48 (round 54) -> v49 (round 55) -> v50 (round 56) -> v51 (round 57) -> v52 (round 58) -> v53 (round 59) -> v54 (round 60) -> v55 (round 61) -> v56 (round 62) -> v57 (round 63) -> v58 (round 64) -> v59 (round 65) -> v60 (round 66) -> v61 (round 68) -> v62 (round 68) -> v63 (round 69) -> v64 (round 70) -> v65 (round 71) -> v66 (round 72) -> v67 (round 73)');
});
