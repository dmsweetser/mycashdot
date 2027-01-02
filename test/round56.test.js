'use strict';

/* Round 56 (Daniel, Dec 18, 2026): "can you have the verse
   hide on mobile when you tap on the dot, and then give
   more real estate to the list in the bills?"
   On a phone (≤700px) the verse bar hides completely while
   the dot panel is open. The Home frame is a flex column —
   stage flexes, verse bar is flex:none — so display:none on
   the bar hands its whole height (~144px at 390×844) to the
   stage, and the panel, sized off the stage, grows its
   .dp-scroll region with it. The state is a class, not
   inline style: app.js puts panel-open on #homeFrame in
   openDotPanel and takes it off in closeDotPanel — the one
   close the X, Escape and leaving Home all funnel through,
   so the verse returns on every path, its round-29
   distance growth untouched (that rides the blockquote).
   Both functions refit the canvas with drawDotCanvas(),
   the same draw the window-resize path uses, so the road
   redraws at the stage's new size with the dot centred —
   never stretched. Desktop (>700px) is untouched: the
   hiding rule lives only inside the phone media block.
   Pins:
     - the frame carries id="homeFrame";
     - open adds the class to the frame (and still to the
       stage) and refits the canvas after the toggle;
     - close removes it and refits; the round-55 section
       resets still ride in closeDotPanel, and Escape still
       funnels into closeDotPanel;
     - the CSS hides the verse off .home-frame.panel-open
       exactly once, inside a max-width:700px block — no
       verse-hiding anywhere else, so desktop can't hide it;
     - the shell is at v50 (bumped per the standing rule).
   The behavioural fixtures (verse gone + stage/scroll
   geometry grown on a phone, verse back on X and on
   Escape, verse present with the panel open on a desktop)
   are pinned in ~/workspace/mycash-e2e/round56-e2e.js. */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-round56-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['round56', 'test', 'secret'].join('-');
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

function block(src, from, to) {
  const a = src.indexOf(from);
  assert.ok(a >= 0, `${from} exists`);
  const b = src.indexOf(to, a);
  assert.ok(b > a, `${to} follows ${from}`);
  return src.slice(a, b);
}

/* ---------------- the frame carries the state ---------------- */

test('round56: the home frame has the id the toggle rides on', async () => {
  const html = await served('/app');
  assert.ok(html.includes('<div class="home-frame" id="homeFrame">'),
    'the frame is #homeFrame — the panel-open state has a home above both the stage and the verse bar');
});

/* ---------------- open / close ---------------- */

test('round56: opening the panel puts panel-open on the frame and refits the canvas', async () => {
  const js = await served('/js/app.js');
  const open = block(js, 'function openDotPanel(', 'function closeDotPanel(');
  assert.ok(open.includes("$('dotStage').classList.add('panel-open');"),
    'the stage keeps its own panel-open class, as before');
  const frameAt = open.indexOf("$('homeFrame').classList.add('panel-open');");
  assert.ok(frameAt >= 0, 'the frame gains panel-open when the panel opens');
  const drawAt = open.indexOf('drawDotCanvas();', frameAt);
  assert.ok(drawAt > frameAt, 'the canvas refits AFTER the class lands — the draw reads the stage at its new size');
});

test('round56: closing the panel takes panel-open off the frame and refits the canvas', async () => {
  const js = await served('/js/app.js');
  const close = block(js, 'function closeDotPanel(', 'function dotOptAdd(');
  assert.ok(close.includes("$('homeFrame').classList.remove('panel-open');"),
    'closeDotPanel — the one close — removes the frame class, so the verse returns on every path');
  assert.ok(close.includes('drawDotCanvas();'),
    'the canvas refits to the restored stage height on close too');
  assert.ok(close.includes('dpDayExpanded = true;') && close.includes('dpComingExpanded = true;'),
    'the round-55 section resets still ride in closeDotPanel, undisturbed');
  assert.ok(js.includes("if (e.key === 'Escape') closeDotPanel();"),
    'Escape still funnels into closeDotPanel — its verse return comes free with the class removal');
  assert.ok(js.includes("$('dotPanelClose').addEventListener('click', closeDotPanel);"),
    'the X still funnels into closeDotPanel too');
});

/* ---------------- the CSS: phone-only hiding ---------------- */

test('round56: the verse hides off the frame class, inside the phone block only', async () => {
  const css = await served('/css/style.css');
  const rule = '.home-frame.panel-open .verse-bar { display: none; }';
  const at = css.indexOf(rule);
  assert.ok(at >= 0, 'the hiding rule exists, keyed off the frame state class');
  assert.equal(css.indexOf(rule, at + 1), -1, 'the rule appears exactly once — no second copy can leak onto desktop');
  const mediaAt = css.lastIndexOf('@media', at);
  assert.ok(mediaAt >= 0 && css.slice(mediaAt, at).startsWith('@media (max-width: 700px)'),
    'the rule sits inside a max-width:700px block — over 700px nothing hides the verse');
  const base = block(css, '.verse-block.verse-bar {', '}');
  assert.ok(!base.includes('display: none'), 'the base verse-bar rule never hides the bar');
});

/* ---------------- the shell ---------------- */

test('round56: the shell bumped to v50', async () => {
  const sw = await served('/sw.js');
  assert.ok(sw.includes("const SHELL_VERSION = 'v67';"), 'SHELL_VERSION bumped v49 -> v50 (round 56) -> v51 (round 57) -> v52 (round 58) -> v53 (round 59) -> v54 (round 60) -> v55 (round 61) -> v56 (round 62) -> v57 (round 63) -> v58 (round 64) -> v59 (round 65) -> v60 (round 66) -> v61 (round 68) -> v62 (round 68) -> v63 (round 69) -> v64 (round 70) -> v65 (round 71) -> v66 (round 72) -> v67 (round 73)');
});
