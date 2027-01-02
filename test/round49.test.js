'use strict';

/* Round 49 (Daniel, Dec 18, 2026): "Can all paid be
   collapsable, and default to collapsed?" The round-48
   "All paid ✓" state of Needs paying becomes COLLAPSIBLE
   and starts COLLAPSED: only the heading row shows — now
   carrying the paid count, "All paid ✓ (3)" — with a
   chevron at its edge; the heading itself is the toggle
   (a real button, a 44px target, aria-expanded kept
   honest). Tapping it unfolds the tucked paid rows (the
   Paid ✓ undo works from there exactly as before);
   tapping again folds them away. Collapsed is the default
   whenever the all-paid state is freshly entered — the
   flip into it, a panel reopen, a change of standing
   day — while a manual unfolding persists across rebuilds
   that keep the state. "Needs paying" is NOT collapsible:
   its heading button sits disabled, a plain heading.
   Pins:
     - the heading is a real button, disabled outside the
       all-paid state, with the collapse wiring attached;
     - buildNeedsPaying carries the collapse state: fresh
       entries reset it, the collapsed class and the
       aria-expanded attribute ride the same fact, and the
       heading gains the paid count;
     - the toggle flips class + aria without a rebuild and
       refuses outside the all-paid state;
     - the resets live where the fresh entries happen (the
       standing-day key in refreshDotPanel, closeDotPanel);
     - the CSS carries the look: button chrome stripped,
       44px toggle row with a turning chevron in the
       all-paid state, hint + list folded away when
       collapsed;
     - the shell is at v47 (bumped per the standing rule).
   The behavioural fixtures (collapsed default, tap to
   expand + undo, tap to re-collapse, reopen resets,
   mixed state has no toggle) are pinned in
   ~/workspace/mycash-e2e/round49-e2e.js. */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-round49-test-'));
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
process.env.CODE_HASH_SECRET = ['round49', 'test', 'secret'].join('-');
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

/* ---------------- the heading is a real toggle button ---------------- */

test('round49: the Needs paying heading is a button, disabled outside the all-paid state', async () => {
  const html = await served('/app');
  assert.ok(html.includes('<button type="button" class="dp-title dp-needs-toggle" id="dpNeedsTitle" disabled>Needs paying</button>'),
    'the heading is a real button that starts disabled — a plain heading until the all-paid state arms it');
  const js = await served('/js/app.js');
  assert.ok(js.includes("$('dpNeedsTitle').addEventListener('click', toggleNeedsAllPaid);"),
    'the heading button is wired to the collapse toggle');
});

/* ---------------- the collapse state in buildNeedsPaying ---------------- */

test('round49: buildNeedsPaying renders the all-paid state collapsed unless manually unfolded', async () => {
  const js = await served('/js/app.js');
  const needs = block(js, 'function buildNeedsPaying(', '/* Round 49: the all-paid heading is the collapse toggle.');
  assert.ok(needs.includes('if (!allPaid || !dpNeedsWasAllPaid) dpNeedsExpanded = false;'),
    'a fresh entry into the all-paid state — or any build outside it — resets to collapsed');
  assert.ok(needs.includes('dpNeedsWasAllPaid = allPaid;'), 'the previous state is remembered so staying all-paid keeps a manual unfolding');
  assert.ok(needs.includes("block.classList.toggle('collapsed', allPaid && !dpNeedsExpanded);"),
    'the collapsed class rides the state');
  assert.ok(needs.includes("allPaid ? `All paid ✓ (${shown})` : 'Needs paying'"),
    'the collapsed heading carries the paid count (round 59: the count of the rows standing in the today-only All paid list)');
  assert.ok(needs.includes('needsTitle.disabled = !allPaid;'),
    'the toggle is armed only in the all-paid state — "Needs paying" is not collapsible');
  assert.ok(needs.includes("needsTitle.setAttribute('aria-expanded', String(dpNeedsExpanded))"),
    'aria-expanded is written in the all-paid state');
  assert.ok(needs.includes("needsTitle.removeAttribute('aria-expanded')"),
    'aria-expanded comes off outside it');
});

test('round49: the toggle flips class + aria in place and refuses outside the all-paid state', async () => {
  const js = await served('/js/app.js');
  const tgl = block(js, 'function toggleNeedsAllPaid(', '/* ------- changing one single bill day');
  assert.ok(tgl.includes("if (!block.classList.contains('all-paid')) return;"),
    'the toggle answers only in the all-paid state');
  assert.ok(tgl.includes('dpNeedsExpanded = !dpNeedsExpanded;'), 'the flip is state, not a rebuild');
  assert.ok(tgl.includes("block.classList.toggle('collapsed', !dpNeedsExpanded);"), 'the class follows the flip');
  assert.ok(tgl.includes("$('dpNeedsTitle').setAttribute('aria-expanded', String(dpNeedsExpanded));"),
    'aria-expanded follows the flip');
});

test('round49: fresh entries reset the unfolding — standing day and panel close', async () => {
  const js = await served('/js/app.js');
  const refresh = block(js, 'function refreshDotPanel(', 'function openDotPanel(');
  assert.ok(refresh.includes('if (dayKey !== dpNeedsDayKey) { dpNeedsDayKey = dayKey; dpNeedsExpanded = false; }'),
    'a change of standing day returns the section to collapsed');
  const close = block(js, 'function closeDotPanel(', 'function dotOptAdd(');
  assert.ok(close.includes('dpNeedsExpanded = false;'),
    'closing the panel resets it — a reopen finds it collapsed');
});

/* ---------------- the CSS ---------------- */

test('round49: the CSS — stripped button chrome, 44px toggle row, turning chevron, folded content', async () => {
  const css = await served('/css/style.css');
  const reset = block(css, '.dp-needs-toggle {', '}');
  assert.ok(reset.includes('background: none; border: none; padding: 0;'),
    'the UA button chrome is stripped so the heading renders as the title it replaces');
  const tgl = block(css, '#dpNeeds.all-paid .dp-needs-toggle {', '}');
  assert.ok(tgl.includes('min-height: 44px'), 'the toggle row is a full 44px touch target');
  assert.ok(tgl.includes('cursor: pointer'), 'the armed toggle shows it is tappable');
  assert.ok(css.includes("#dpNeeds.all-paid .dp-needs-toggle::after {"), 'the chevron rides the toggle row');
  assert.ok(css.includes("content: '▾';"), 'the chevron points down when collapsed');
  assert.ok(css.includes('#dpNeeds.all-paid:not(.collapsed) .dp-needs-toggle::after { transform: rotate(180deg); }'),
    'the chevron turns over when unfolded');
  assert.ok(css.includes('#dpNeeds.collapsed .dp-needs-hint,'), 'collapsed folds the hint away');
  assert.ok(css.includes('#dpNeeds.collapsed #dpNeedsList { display: none; }'),
    'collapsed folds the rows away — only the heading row shows');
});

test('round49: the shell bumped to v47', async () => {
  const sw = await served('/sw.js');
  assert.ok(sw.includes("const SHELL_VERSION = 'v67';"), 'SHELL_VERSION bumped v43 -> v44 (round 49) -> v45 (round 50) -> v46 (round 51) -> v47 (round 53) -> v48 (round 54) -> v49 (round 55) -> v50 (round 56) -> v51 (round 57) -> v52 (round 58) -> v53 (round 59) -> v54 (round 60) -> v55 (round 61) -> v56 (round 62) -> v57 (round 63) -> v58 (round 64) -> v59 (round 65) -> v60 (round 66) -> v61 (round 68) -> v62 (round 68) -> v63 (round 69) -> v64 (round 70) -> v65 (round 71) -> v66 (round 72) -> v67 (round 73)');
});
