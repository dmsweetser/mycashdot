'use strict';

/* Round 43 — cheeks off, an expression audit, and a slightly
   more hand-drawn face (Daniel, Dec 18, 2026: the cheeks are
   what made the dot feel "too doll-like"; "make it a little
   more 'comic sans'").
     1. The blush/cheek ellipses are gone from the in-app face
        (they were shared elements, so they showed in every
        mood), from the .face-blush CSS rule, and from the PWA
        icon source — the tab favicons were already cheek-free
        by design (round 18) and are pinned that way here. The
        installed-icon PNGs were regenerated from the updated
        source.
     2. The expression audit (files/expression-audit-2026-12-18.md
        in the goal folder) found one defect: grabbing the dot
        mid-glide cancelled the glide but left its face on, and
        the drag's deferred recompute never corrected it — a
        glide face could ride through a whole drag. Both
        pointerdown handlers now reset the slope and refresh the
        face at the grab.
     3. The linework softened a little: two-segment, gently
        uneven mouth/brow paths with rounded joins, eyes as
        slightly irregular ellipses instead of exact circles,
        the wow "o" as a soft oval. The favicon smile and the
        icon face carry the same softened smile.
     4. The shell bumped to v40 (standing every-patch rule). */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const pub = path.join(__dirname, '..', 'public');
const html = fs.readFileSync(path.join(pub, 'app.html'), 'utf8');
const css = fs.readFileSync(path.join(pub, 'css', 'style.css'), 'utf8');
const js = fs.readFileSync(path.join(pub, 'js', 'app.js'), 'utf8');
const sw = fs.readFileSync(path.join(pub, 'sw.js'), 'utf8');
const iconSvg = fs.readFileSync(path.join(pub, 'icons', 'icon.svg'), 'utf8');
const FAVICONS = ['favicon.svg', 'favicon-glasses-round.svg', 'favicon-glasses-square.svg',
  'favicon-glasses-sun.svg', 'favicon-glasses-star.svg', 'favicon-glasses-heart.svg',
  'favicon-glasses-aviator.svg', 'favicon-glasses-readers.svg'];

test('round43: no cheeks anywhere on the in-app face', () => {
  assert.ok(!html.includes('face-blush'), 'the blush ellipses are out of app.html');
  assert.ok(!css.includes('.face-blush'), 'the .face-blush rule is out of the stylesheet');
  assert.ok(!/f2a49a/i.test(html), 'the blush pink is gone from app.html');
  assert.ok(!/f2a49a/i.test(css), 'the blush pink is gone from the stylesheet');
});

test('round43: all 8 favicon SVGs are cheek-free and keep the bold face', () => {
  for (const f of FAVICONS) {
    const svg = fs.readFileSync(path.join(pub, f), 'utf8');
    assert.ok(!/f2a49a/i.test(svg), `${f} carries no blush pink`);
    assert.ok(svg.includes('cx="35" cy="44" r="8"') && svg.includes('cx="65" cy="44" r="8"'),
      `${f} still carries the bold favicon eyes`);
  }
});

test('round43: the PWA icon source lost its cheeks and the PNGs are real icons', () => {
  assert.ok(!/f2a49a/i.test(iconSvg), 'icons/icon.svg carries no blush pink');
  for (const [f, size] of [['icon-192.png', 192], ['icon-512.png', 512],
    ['icon-maskable-512.png', 512], ['apple-touch-icon.png', 180]]) {
    const buf = fs.readFileSync(path.join(pub, 'icons', f));
    assert.equal(buf.subarray(1, 4).toString('latin1'), 'PNG', `${f} is a PNG`);
    assert.equal(buf.readUInt32BE(16), size, `${f} is ${size}px wide`);
    assert.equal(buf.readUInt32BE(20), size, `${f} is ${size}px tall`);
  }
});

test('round43: the face linework is hand-softened, not crisp vector', () => {
  const brow = css.match(/\.face-brow \{([^}]*)\}/);
  const mouth = css.match(/\.face-mouth \{([^}]*)\}/);
  assert.ok(brow && brow[1].includes('stroke-linejoin: round'), 'brows join round');
  assert.ok(mouth && mouth[1].includes('stroke-linejoin: round'), 'mouths join round');
  assert.ok(!html.includes('<circle class="face-eye"'), 'no exact-circle eyes remain on the face');
  assert.ok(html.includes('d="M37.5 61.8 Q44.5 69.8 50.8 70.2 Q57.5 69.6 62.5 62.2"'),
    'the content smile is the two-segment hand-drawn curve');
  assert.ok(html.includes('<ellipse class="face-mouth" cx="50" cy="67" rx="4.5" ry="4.7"/>'),
    'the wow "o" is a soft oval, not a perfect circle');
});

test('round43: the favicon smile and the icon face carry the same softening', () => {
  const soft = 'd="M32.8 59.8 Q43.5 72.8 50.6 73.4 Q58 72.6 67.2 60.2"';
  for (const f of FAVICONS) {
    const svg = fs.readFileSync(path.join(pub, f), 'utf8');
    assert.ok(svg.includes(soft), `${f} carries the softened smile`);
  }
  assert.ok(iconSvg.includes('d="M37.5 61.8 Q44.5 69.8 50.8 70.2 Q57.5 69.6 62.5 62.2"'),
    'the icon face carries the in-app softened smile');
});

test('round43: grabbing the dot mid-glide resets the face at the grab (audit fix)', () => {
  const hits = js.split('dotGlide = false; dotGlideSlope = 0; updateDotExpr();').length - 1;
  assert.equal(hits, 2, 'both pointerdown glide-cancels reset slope + face');
});

test('round43: shell bumped to v40', () => {
  assert.ok(sw.includes("const SHELL_VERSION = 'v67';"), 'SHELL_VERSION bumped v37 -> v38 (round 43) -> v39 (round 44) -> v40 (round 45) -> v41 (round 46) -> v42 (round 47) -> v43 (round 48) -> v44 (round 49) -> v45 (round 50) -> v46 (round 51) -> v47 (round 53) -> v48 (round 54) -> v49 (round 55) -> v50 (round 56) -> v51 (round 57) -> v52 (round 58) -> v53 (round 59) -> v54 (round 60) -> v55 (round 61) -> v56 (round 62) -> v57 (round 63) -> v58 (round 64) -> v59 (round 65) -> v60 (round 66) -> v61 (round 68) -> v62 (round 68) -> v63 (round 69) -> v64 (round 70) -> v65 (round 71) -> v66 (round 72) -> v67 (round 73)');
});
