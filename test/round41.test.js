'use strict';

/* Round 41 — the mobile size pass (Daniel, Dec 18, 2026: "make
   the whole MyCashDot app a little smaller on mobile — it is
   slightly too big and needs more room to breathe"). Mobile
   only (<=700px): the furniture scales down ~8-10% — dot
   84->76px, stage amounts a notch down, slimmer header, verse
   a half-pixel smaller with its round-29 growth re-based,
   panels/cards/drawer padding trimmed — while reading text,
   44px targets and the round-39 mobile fixes stay put. These
   pins read the round-41 block at the foot of style.css:
     - every round-41 rule lives inside ONE @media
       (max-width: 700px) block (nothing leaks to desktop);
     - the dot is 76px and the badge scaled along (25px,
       pulled in by the dot's shrink factor);
     - the verse growth base is 12.5px with its line-height
       re-locked (20.7px) — and the older 13px base is gone
       from the <=700px rules;
     - the round-39 A1 cap is untouched BY ROUND 41 (round 63
       later replaced its guessed constant with a derived cap —
       see round63.test.js);
     - the shell bumped to v40 (standing every-patch rule). */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'style.css'), 'utf8');
const sw = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');

/* The round-41 block: from its banner comment to the end of file. */
const r41 = css.slice(css.indexOf('Round 41: the mobile size pass'));

test('round41: the size pass is one mobile-only block', () => {
  assert.ok(r41.length > 0, 'round-41 banner present');
  assert.ok(r41.includes('@media (max-width: 700px)'), 'rules live inside the <=700px media query');
  // No round-41 sizing rule may appear outside the media query:
  // the block after the banner contains exactly one @media and
  // the file ends inside it.
  assert.equal((r41.match(/@media/g) || []).length, 1, 'exactly one media query in the round-41 block');
});

test('round41: the dot is 76px on mobile and the badge scaled along', () => {
  assert.ok(r41.includes('.big-dot { width: 76px; height: 76px; margin-left: -38px; margin-top: -38px; }'), 'dot 84 -> 76px');
  assert.ok(r41.includes('width: 25px; height: 25px; font-size: 16px;'), 'badge 27 -> 25px');
  assert.ok(r41.includes('margin-left: 23px; margin-top: -60px;'), 'badge pulled in by the shrink factor');
});

test('round41: figures, header and verse all a notch smaller', () => {
  assert.ok(r41.includes('.dot-fig-amount { font-size: 1.42rem; }'), 'current-cash amount 1.55 -> 1.42rem');
  assert.ok(r41.includes('.dot-fig-bottom .dot-fig-amount { font-size: 1.15rem; }'), 'next-low amount 1.25 -> 1.15rem');
  assert.ok(r41.includes('.appbar-inner { padding: 6px 10px; }'), 'header row slimmer');
  assert.ok(r41.includes('.logo { font-size: 1.15rem; }'), 'wordmark a notch down');
  assert.ok(r41.includes('font-size: calc(12.5px * var(--verse-scale, 1)); line-height: calc(20.7px * var(--verse-scale, 1));'), 'verse re-based at 12.5px; line-height scales with the growth since round 62');
});

test('round41: panels, cards and drawer padding trimmed; targets intact', () => {
  assert.ok(r41.includes('.panel { padding: 15px 16px; margin-bottom: 14px; }'), 'panels trimmed');
  assert.ok(r41.includes('.dot-panel-card { padding: 10px 14px; }'), 'dot panel card trimmed');
  assert.ok(r41.includes('.edit-card { padding: 7px 10px 6px; }'), 'bill cards trimmed');
  assert.ok(r41.includes('#drawer { width: 248px; padding: 15px 12px; }'), 'drawer slimmer');
  // The drawer rows keep the 10px of vertical padding that makes
  // them 44px targets — only the sideways px went.
  assert.ok(r41.includes('.drawer-item, .drawer-guest { padding: 10px 11px; }'), 'drawer rows keep their target height');
  assert.ok(r41.includes('#menuBtn') === false, 'the 44px menu button rule is not touched');
});

test('round41: the round-39 mobile fixes survive', () => {
  assert.ok(css.includes('max-height: calc(100dvh - var(--appbar-h, 56px) - 34px);'), 'A1 bills cap untouched by round 41 (round 63 derived it from the measured app-bar height)');
  assert.ok(css.includes('body:not(.home-view) header.appbar'), 'frosted header untouched');
  assert.ok(css.includes('.dot-stage.has-pay-prompt .dot-date { opacity: 0; }'), 'A3 prompt/date treatment untouched');
});

test('round41: the shell bumped to v40', () => {
  assert.ok(sw.includes("const SHELL_VERSION = 'v67';"), 'SHELL_VERSION bumped v35 -> v36 (round 41) -> v37 (round 42) -> v38 (round 43) -> v39 (round 44) -> v40 (round 45) -> v41 (round 46) -> v42 (round 47) -> v43 (round 48) -> v44 (round 49) -> v45 (round 50) -> v46 (round 51) -> v47 (round 53) -> v48 (round 54) -> v49 (round 55) -> v50 (round 56) -> v51 (round 57) -> v52 (round 58) -> v53 (round 59) -> v54 (round 60) -> v55 (round 61) -> v56 (round 62) -> v57 (round 63) -> v58 (round 64) -> v59 (round 65) -> v60 (round 66) -> v61 (round 68) -> v62 (round 68) -> v63 (round 69) -> v64 (round 70) -> v65 (round 71) -> v66 (round 72) -> v67 (round 73)');
});
