'use strict';

/* Round 48 (Daniel, Dec 18, 2026) — two changes to the dot panel.

   Part 1: Needs paying stops crying wolf. Paid bills stay in
   the list wearing "Paid ✓" (round 22 — the button is the
   undo), so the section still read "Needs paying" when
   everything in it was paid. Now, when the section is non-empty
   and EVERY row is paid, the heading flips to "All paid ✓" and
   the rows tuck into a quiet, compact state (the all-paid
   class) — still fully tappable, so the undo keeps working
   from the tuck. Mixed sections keep the old heading and live
   rows; an empty section still hides. Pins:
     - buildNeedsPaying tracks unpaid rows and flips the
       heading + class off that fact (so the flip rides the
       rebuild that marking paid already triggers — in place,
       no reload);
     - the heading element carries the id the flip writes to;
     - the CSS carries the tucked look: green heading, tighter,
       smaller, subdued rows.
   The behavioural fixtures (all-paid flip, undo from the tuck,
   mixed state, in-place flip on the last payment) are pinned
   in ~/workspace/mycash-e2e/round48-e2e.js.

   Part 2: click to see, then X to get out (Daniel: "make it
   so you X out of the dot view — have to click to see, then
   X to get out, rather than using hover"). Hover opens and
   closes the panel NOWHERE: the hover wiring and its hide
   timer are gone. A click/tap on the dot — any pointer type —
   opens it; a dot tap while it's open is a no-op; the X on
   the top card is the way out. Drags no longer close it
   either (it refreshes to the landing day on settle).
   (Round 57 amended ONE clause of this: a still TAP on the
   stage — a press that never became a pan — is now a third
   way out, the tap-away Daniel asked for. The drag half of
   the rule is untouched; the amended pin below says so.) Pins:
     - no hover machinery remains in the served app.js;
     - the dot's tap branch opens only, for every pointer type,
       and neither gesture block closes the panel anymore;
     - the X exists on the top card, is a real 44px button
       with an accessible label, and is wired to closeDotPanel;
     - Escape close (pre-existing) and the badge's guidance
       route through openDotPanel are untouched;
     - the shell is at v47 (bumped per the standing rule). */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-round48-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['round48', 'test', 'secret'].join('-');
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

/* ---------------- Part 1: the all-paid flip ---------------- */

test('round48: buildNeedsPaying flips the heading off the paid state of its rows', async () => {
  const js = await served('/js/app.js');
  const needs = block(js, 'function buildNeedsPaying(', '/* ------- changing one single bill day');
  assert.ok(needs.includes('anyUnpaid'), 'unpaid rows are tracked while the list is built');
  assert.ok(needs.includes('if (!item.paid) anyUnpaid = true;'), 'a row counts as waiting until it is paid');
  assert.ok(needs.includes('const allPaid = n > 0 && !anyUnpaid;'), 'all-paid means non-empty and nothing waiting');
  assert.ok(needs.includes("block.classList.toggle('all-paid', allPaid);"), 'the tuck class rides the same fact');
  assert.ok(needs.includes("$('dpNeedsTitle')"), 'the flip writes to the heading element');
  assert.ok(needs.includes("allPaid ? `All paid ✓ (${shown})` : 'Needs paying'"),
    'the heading text flips with the state (round 49 added the paid count; round 59 changed what the count counts — the rows standing in the today-only list, not the whole as-of-today set)');
});

test('round48: the Needs paying heading carries the id the flip writes to', async () => {
  const html = await served('/app');
  assert.ok(html.includes('id="dpNeedsTitle"'),
    'the heading is addressable by the id the flip writes to');
  assert.ok(html.includes('>Needs paying</button>'),
    'the heading starts as "Needs paying" (a button since round 49 — the all-paid collapse toggle — disabled outside that state)');
});

test('round48: the tucked look is in the CSS — green heading, compact subdued rows', async () => {
  const css = await served('/css/style.css');
  assert.ok(css.includes('#dpNeeds.all-paid .dp-title { color: #217a3c; }'),
    'the flipped heading wears the paid green');
  const tuck = block(css, '.dot-panel-bottom #dpNeeds.all-paid .n7-row {', '}');
  assert.ok(tuck.includes('padding: 3px 2px'), 'tucked rows are tighter than the live 6px rows');
  assert.ok(tuck.includes('font-size: 0.86rem'), 'tucked rows are a size smaller');
  assert.ok(tuck.includes('opacity: 0.62'), 'tucked rows are subdued — but present and tappable');
});

/* ---------------- Part 2: click in, X out ---------------- */

test('round48: the X sits on the top card — a real button, 44px, labelled', async () => {
  const html = await served('/app');
  const top = block(html, 'id="dotPanelTop"', 'id="dotPanelBottom"');
  assert.ok(top.includes('id="dotPanelClose"'), 'the close button lives on the panel\'s top card');
  assert.ok(top.includes('aria-label="Close"'), 'the × carries an accessible label');
  const css = await served('/css/style.css');
  const x = block(css, '.dp-close {', '}');
  assert.ok(x.includes('width: 44px; height: 44px'), 'the X is a full 44px touch target');
  assert.ok(css.includes('.dot-panel-card.dot-panel-top { padding-right: 60px; }'),
    'the top card keeps its amounts clear of the X');
});

test('round48: no hover machinery remains anywhere in the app', async () => {
  const js = await served('/js/app.js');
  assert.ok(!js.includes('initDotHover'), 'the hover wiring is gone');
  assert.ok(!js.includes('schedulePanelHide'), 'the hover hide timer is gone');
  assert.ok(!js.includes('panelHideTimer'), 'no hide timer state remains');
  assert.ok(!js.includes('pointerenter'), 'nothing opens or closes on pointerenter');
  assert.ok(!js.includes('pointerleave'), 'nothing opens or closes on pointerleave');
});

test('round48: a dot tap opens the panel — any pointer type — and never closes it', async () => {
  const js = await served('/js/app.js');
  const dot = block(js, 'function initDotGestures(', 'function initDotDrag(');
  assert.ok(dot.includes('tapMs < 500'), 'the tap window survives');
  assert.ok(dot.includes('if (!dotPanelOpen) openDotPanel();'),
    'a tap opens a closed panel and is a no-op on an open one — the X is the way out');
  assert.ok(!dot.includes("gType !== 'mouse'"), 'the mouse is no longer excluded from the tap');
  assert.ok(!dot.includes('closeDotPanel'), 'dragging the dot no longer closes the panel either');
});

test('round48+57: a stage DRAG never closes the panel; a still TAP is the tap-away (round 57)', async () => {
  const js = await served('/js/app.js');
  const stage = block(js, 'function initDotDrag(', '/* ------------------------------- bills');
  // Round 48's rule survives for drags: the pan branch itself
  // must never close the panel.
  const move = block(stage, "stage.addEventListener('pointermove'", 'const end =');
  assert.ok(!move.includes('closeDotPanel'),
    'a pan under the open panel leaves the panel up (round 48 holds for drags)');
  // Round 57 (Daniel: "let me click away from the dot to close
  // out the dot menu") deliberately amends the still-press half
  // of the round-48 rule: a press that never became a pan is a
  // tap-away and closes the panel on release — gated on the pan
  // flag and on the panel being open, through closeDotPanel.
  assert.ok(stage.includes('const wasTap = !drag.panning;'),
    'the tap is judged off the pan flag — travel past the slop makes it a drag');
  assert.ok(stage.includes('if (!cancelled && wasTap && dotPanelOpen) closeDotPanel();'),
    'a still, uncancelled release over the stage closes the open panel — and nothing else does');
});

test('round48: the X is wired to close, and the older close/open paths survive', async () => {
  const js = await served('/js/app.js');
  assert.ok(js.includes("$('dotPanelClose').addEventListener('click', closeDotPanel);"),
    'the X closes the panel');
  assert.ok(js.includes("if (e.key === 'Escape') closeDotPanel();"),
    'Escape close (pre-existing) is kept');
  assert.ok(js.includes("$('dotWowBadge').addEventListener('click', guideToNeedsPaying)"),
    'the badge still guides');
  const guide = block(js, 'function guideToNeedsPaying(', "$('dotWowBadge')");
  assert.ok(guide.includes('openDotPanel()'), 'the badge guidance still opens the panel when it needs to');
  assert.ok(js.includes('if (dotPanelOpen) refreshDotPanel();'),
    'an open panel still refreshes to the day a drag lands on');
});

test('round48: the shell bumped to v47', async () => {
  const sw = await served('/sw.js');
  assert.ok(sw.includes("const SHELL_VERSION = 'v67';"), 'SHELL_VERSION bumped v42 -> v43 (round 48) -> v44 (round 49) -> v45 (round 50) -> v46 (round 51) -> v47 (round 53) -> v48 (round 54) -> v49 (round 55) -> v50 (round 56) -> v51 (round 57) -> v52 (round 58) -> v53 (round 59) -> v54 (round 60) -> v55 (round 61) -> v56 (round 62) -> v57 (round 63) -> v58 (round 64) -> v59 (round 65) -> v60 (round 66) -> v61 (round 68) -> v62 (round 68) -> v63 (round 69) -> v64 (round 70) -> v65 (round 71) -> v66 (round 72) -> v67 (round 73)');
});
