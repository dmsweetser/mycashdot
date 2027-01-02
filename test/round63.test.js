'use strict';
/* Round 63 (Daniel, Dec 24, 2026): "Right now mobile when you
   look at your bills and stuff you have hardly any real estate
   to be able to see the actual list. Can you fix that?"
   Measured at 390x844 before the fix (round63-measure.js):
   the Bills panel was capped at 100dvh - 124px = 720px and
   the card list inside it got 183.5px — less than one ~524px
   bill card; One-time entries got 313.9px against a ~323px
   card, so no whole card was visible in either list. The
   space went to a guessed cap constant (46px of viewport
   unused below the panel), the back button and title stacked
   on separate rows, and default 16px paragraph margins
   around the Add buttons. The verse bar was measured at 0px
   in these views — it lives in the Home frame only.
   The fix, phones only:
     - the cap is derived from the app bar's measured height
       (--appbar-h, which app.js already maintains for the
       Home frame) plus main's real padding, and the panel
       gives back its bottom margin and lifts 10px into
       main's top padding: 720 -> 754px at 390x844;
     - the back button and the title share one row via a
       .view-head wrapper (display:contents on wide screens,
       so desktop layout is byte-for-byte the old stacking);
     - the Add rows lose their default paragraph margins.
   After: Bills list 183.5 -> 265.7px, entries list
   313.9 -> 396.1px (one full entry card visible, was none).
   Card content, fonts and 44px targets are untouched.
   These pins read the shipped files. */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'style.css'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.html'), 'utf8');
const sw = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');

/* The round-63 block sits just before the round-41 block
   (which stays last in the file, as its own pins require);
   every round-63 rule outranks or postdates the rules it
   supersedes, so the slice from its banner is its word. */
const r63 = css.slice(css.indexOf('Round 63: room for the lists'));

test('round63: the four management views wrap back button + title in .view-head', () => {
  for (const id of ['accountsPanel', 'viewBills', 'viewAdhoc', 'viewBuddies']) {
    const start = html.indexOf(`id="${id}"`);
    assert.ok(start >= 0, `${id} exists`);
    const seg = html.slice(start, start + 700);
    const headAt = seg.indexOf('<div class="view-head">');
    const backAt = seg.indexOf('class="view-back"');
    const titleAt = seg.indexOf('<h2>');
    assert.ok(headAt >= 0 && backAt > headAt && titleAt > backAt,
      `${id}: .view-head wraps the back button, then the title`);
  }
  assert.ok(html.includes('<p class="add-row"><button class="btn" id="addBillBtn"'),
    'the Bills Add button paragraph carries .add-row');
});

test('round63: the wrapper is invisible on wide screens and a row on phones', () => {
  assert.ok(r63.includes('.view-head { display: contents; }'),
    'base rule: display contents — desktop stacking is exactly as before');
  const mobile = r63.slice(r63.indexOf('@media (max-width: 700px)'));
  assert.ok(mobile.includes('.view-head {'), 'the phone block styles .view-head');
  assert.ok(mobile.includes('display: flex; align-items: center; gap: 12px;'),
    'on a phone the back button and title share one row');
  assert.ok(mobile.includes('#viewBills .view-head h2, #viewAdhoc .view-head h2 { margin: 0; }'),
    'the stacked title margins are gone inside the row');
});

test('round63: the list cap is derived from the measured app bar, not a guess', () => {
  const mobile = r63.slice(r63.indexOf('@media (max-width: 700px)'));
  assert.ok(mobile.includes('max-height: calc(100dvh - var(--appbar-h, 56px) - 34px);'),
    'cap = viewport - measured app bar - main padding - slack');
  assert.ok(mobile.includes('margin-top: -10px;'), 'the panel lifts into main\u2019s top padding');
  assert.ok(mobile.includes('margin-bottom: 0;'), 'the panel\u2019s dead bottom margin is given back');
  assert.ok(!css.includes('max-height: calc(100dvh - 124px);'), 'the round-39 guessed constant is gone as a live rule');
  assert.ok(css.includes('max-height: calc(100dvh - 168px);'),
    'the desktop cap (round 37) is unchanged');
});

test('round63: the Add rows keep their buttons, lose the default margins', () => {
  const mobile = r63.slice(r63.indexOf('@media (max-width: 700px)'));
  assert.ok(mobile.includes('#viewBills .add-row { margin: 6px 0 10px; }'), 'bills Add row trimmed');
  assert.ok(mobile.includes('#viewAdhoc .action-pair { margin: 6px 0 10px; }'), 'entries Add row trimmed');
  assert.ok(mobile.includes('#archivedWrap > p { margin: 0; }'), 'the Archived toggle row trimmed the same way');
});

test('round63: the shell bumped to v57', () => {
  assert.ok(sw.includes("const SHELL_VERSION = 'v67';"),
    'SHELL_VERSION bumped v56 -> v57 (round 63) -> v58 (round 64) -> v59 (round 65) -> v60 (round 66) -> v61 (round 68) -> v62 (round 68) -> v60 (round 66) -> v61 (round 68) -> v62 (round 68) -> v63 (round 69) -> v64 (round 70) -> v65 (round 71) -> v66 (round 72) -> v67 (round 73), per the standing every-patch rule');
});
