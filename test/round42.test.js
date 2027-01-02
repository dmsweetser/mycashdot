'use strict';

/* Round 42 — "Needs paying" doesn't scroll (Daniel, Dec 18,
   2026). The dot panel's bottom card is a flex column capped at
   calc(50% - 80px) with overflow:hidden, and the only scroll
   region inside it was #dpBills (Coming up). #dpNeeds sat above
   it outside any scroller, so with many pay-it-myself bills due
   at once (Daniel has 13 self-paid bills) the Needs list was
   clipped at the card's edge: no touch or wheel gesture could
   reach the lower rows, and Coming up was squeezed out below
   them. Reproduced in round42-e2e.js with a 10-bill fixture at
   390/360/desktop: wheel gesture scrolled nothing
   (maxScrollTop=0), the last row's button sat outside the card
   and failed its hit test.
   The fix: Needs paying and Coming up now share ONE scroll
   region, .dp-scroll, inside the bottom card — the "+ Add
   one-time" pill stays pinned at the card's foot, overscroll is
   contained so the stage behind never moves, and the round-29
   badge guidance (scrollIntoView + focus on a row's Mark as
   paid) works through the same region.
   These pins:
     - app.html wraps #dpNeeds/#dpComingTitle/#dpBills in
       .dp-scroll, inside #dotPanelBottom, pill outside it;
     - .dp-scroll is the card's one scroller (flex child with
       min-height 0, overflow-y auto, overscroll contained,
       momentum touch scrolling);
     - #dpBills no longer carries its own overflow-y: auto;
     - the shell bumped to v40 (standing every-patch rule). */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.html'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'style.css'), 'utf8');
const sw = fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8');

test('round42: Needs paying and Coming up share one .dp-scroll region', () => {
  const card = html.indexOf('id="dotPanelBottom"');
  const wrap = html.indexOf('class="dp-scroll"', card);
  const needs = html.indexOf('id="dpNeeds"', card);
  const coming = html.indexOf('id="dpComingTitle"', card);
  const bills = html.indexOf('id="dpBills"', card);
  const pill = html.indexOf('id="optAdd"', card);
  assert.ok(card > -1 && wrap > card, '.dp-scroll opens inside the bottom card');
  assert.ok(needs > wrap && coming > needs && bills > coming, 'Needs, Coming up title and list all live inside .dp-scroll');
  assert.ok(pill > bills, 'the "+ Add one-time" pill stays outside the scroller, pinned at the foot');
});

test('round42: .dp-scroll is a real, contained touch scroller', () => {
  const rule = css.match(/\.dot-panel-bottom \.dp-scroll \{([^}]*)\}/);
  assert.ok(rule, '.dp-scroll rule present');
  assert.ok(rule[1].includes('overflow-y: auto'), 'it scrolls vertically');
  assert.ok(rule[1].includes('min-height: 0'), 'flex child may shrink below content (the cap can bite)');
  assert.ok(rule[1].includes('flex: 1 1 auto'), 'it takes the card space left by the pinned pill');
  assert.ok(rule[1].includes('overscroll-behavior: contain'), 'scrolling it never drags the stage behind');
  assert.ok(rule[1].includes('-webkit-overflow-scrolling: touch'), 'momentum touch scrolling');
});

test('round42: #dpBills no longer pretends to be the scroller', () => {
  assert.ok(!css.includes('.dot-panel-bottom #dpBills { overflow-y: auto'), 'the old Coming-up-only scroll rule is gone');
});

test('round42: shell bumped to v40', () => {
  assert.ok(sw.includes("const SHELL_VERSION = 'v67';"), 'SHELL_VERSION bumped v36 -> v37 (round 42) -> v38 (round 43) -> v39 (round 44) -> v40 (round 45) -> v41 (round 46) -> v42 (round 47) -> v43 (round 48) -> v44 (round 49) -> v45 (round 50) -> v46 (round 51) -> v47 (round 53) -> v48 (round 54) -> v49 (round 55) -> v50 (round 56) -> v51 (round 57) -> v52 (round 58) -> v53 (round 59) -> v54 (round 60) -> v55 (round 61) -> v56 (round 62) -> v57 (round 63) -> v58 (round 64) -> v59 (round 65) -> v60 (round 66) -> v61 (round 68) -> v62 (round 68) -> v63 (round 69) -> v64 (round 70) -> v65 (round 71) -> v66 (round 72) -> v67 (round 73)');
});
